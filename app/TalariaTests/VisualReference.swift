import CoreGraphics
import SwiftUI
import UIKit
import XCTest

/// Off-screen visual references for SwiftUI surfaces.
///
/// A test hands over a view plus a fixed size and appearance; the harness
/// renders it with `ImageRenderer` and compares the pixels against a PNG
/// checked into `TalariaTests/VisualReferences`. Mismatches fail the test and
/// attach the reference, the render, and a diff to the result bundle, so CI
/// reports what moved instead of quietly rewriting the reference.
///
/// See `docs/visual-references.md` for the intentional-update procedure.
enum VisualReference {
    /// `xcodebuild` does not forward host environment variables into the
    /// simulator test process, so `TALARIA_RECORD_VISUAL_REFERENCES=1
    /// scripts/test-ios` drops this marker beside the references for the length
    /// of the run instead. CI never sets the variable, the marker is ignored by
    /// Git, and a recording run always fails, so a rewritten reference can only
    /// reach `main` through a reviewed commit.
    static let recordMarkerName = ".record"

    /// Per-channel difference an individual pixel may drift before it counts as
    /// changed. Absorbs subpixel antialiasing between simulator runtime builds.
    static let channelTolerance = 12

    /// Fraction of the image allowed to exceed `channelTolerance`. A moved
    /// glyph, a shifted layout, or a recolored surface moves far more than this.
    static let changedPixelTolerance = 0.002

    static let referencesDirectory = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent()
        .appendingPathComponent("VisualReferences", isDirectory: true)

    @MainActor
    static func assertMatchesReference(
        _ content: some View,
        named name: String,
        size: CGSize,
        colorScheme: ColorScheme = .light,
        dynamicTypeSize: DynamicTypeSize = .large,
        background: Color = Color(.systemBackground),
        file: StaticString = #filePath,
        line: UInt = #line
    ) throws {
        let rendered = try render(
            content,
            named: name,
            size: size,
            colorScheme: colorScheme,
            dynamicTypeSize: dynamicTypeSize,
            background: background
        )
        let referenceURL = resolveReferenceURL(named: name)

        if isRecording {
            try record(rendered, to: referenceURL, name: name)
            XCTFail(
                """
                Recorded visual reference "\(name)". Re-run without \
                TALARIA_RECORD_VISUAL_REFERENCES and review the image diff before committing.
                """,
                file: file,
                line: line
            )
            return
        }

        guard let referenceData = try? Data(contentsOf: referenceURL),
              let reference = UIImage(data: referenceData)?.cgImage
        else {
            attach(rendered, name: "\(name).rendered")
            XCTFail(
                """
                No visual reference named "\(name)". Record it with \
                TALARIA_RECORD_VISUAL_REFERENCES=1 scripts/test-ios and commit \
                TalariaTests/VisualReferences/\(referenceURL.lastPathComponent).
                """,
                file: file,
                line: line
            )
            return
        }

        guard reference.width == rendered.width, reference.height == rendered.height else {
            attach(reference, name: "\(name).reference")
            attach(rendered, name: "\(name).rendered")
            XCTFail(
                """
                Visual reference "\(name)" changed size: expected \
                \(reference.width)x\(reference.height), rendered \
                \(rendered.width)x\(rendered.height).
                """,
                file: file,
                line: line
            )
            return
        }

        let comparison = try compare(reference: reference, rendered: rendered)
        guard comparison.changedFraction > changedPixelTolerance else { return }

        attach(reference, name: "\(name).reference")
        attach(rendered, name: "\(name).rendered")
        attach(comparison.diff, name: "\(name).diff")
        XCTFail(
            """
            Visual reference "\(name)" changed: \
            \(String(format: "%.3f%%", comparison.changedFraction * 100)) of pixels differ \
            (tolerance \(String(format: "%.3f%%", changedPixelTolerance * 100))). \
            Inspect the attached diff. If the change is intended, re-record with \
            TALARIA_RECORD_VISUAL_REFERENCES=1 scripts/test-ios.
            """,
            file: file,
            line: line
        )
    }

    // MARK: - Rendering

    /// Reads of one render, 0.5 s apart. 20 s covers the 12 to 17 s first GPU pipeline builds
    /// seen on hosted runners (TAL-1281).
    private static let settleReads = 41

    /// Reads of the fresh render made once the first one timed out. The pipeline exists by
    /// then, so the image draws within a second. Both renders together wait at most 25 s,
    /// inside CI's 30 s per-test budget.
    private static let freshRenderReads = 11

    @MainActor
    private static func render(
        _ content: some View,
        named name: String,
        size: CGSize,
        colorScheme: ColorScheme,
        dynamicTypeSize: DynamicTypeSize,
        background: Color
    ) throws -> CGImage {
        let framed = content
            .frame(width: size.width, height: size.height)
            .background(background)
            .environment(\.colorScheme, colorScheme)
            .environment(\.dynamicTypeSize, dynamicTypeSize)
            .environment(\.locale, Locale(identifier: "en_US"))

        // `ImageRenderer.cgImage` draws its pixels lazily on the GPU. On a cold simulator a
        // slow pipeline build outlasts the image provider's wait, and reads return a blank,
        // fully transparent image (TAL-675, TAL-1281). A renderer whose image timed out is
        // replaced once rather than re-read.
        for reads in [settleReads, freshRenderReads] {
            let renderer = ImageRenderer(content: framed)
            renderer.scale = 2
            renderer.isOpaque = true
            let lazyImage = try XCTUnwrap(renderer.cgImage, "ImageRenderer produced no image")
            if var settled = try settle(
                reads: reads,
                read: { try pixels(of: lazyImage) },
                wait: { RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.5)) }
            ) {
                return try image(from: &settled, width: lazyImage.width, height: lazyImage.height)
            }
        }
        throw VisualReferenceError.renderUnfinished(name: name)
    }

    /// Reads up to `reads` times, calling `wait` between reads, and returns the first read
    /// that equals the one before it and is not blank; nil when the reads run out. The
    /// renderer is opaque, so a finished image always has a pixel with nonzero alpha.
    static func settle(reads: Int, read: () throws -> [UInt8], wait: () -> Void) rethrows -> [UInt8]? {
        var previous: [UInt8]?
        for attempt in 0..<reads {
            if attempt > 0 { wait() }
            let current = try read()
            if current == previous, stride(from: 3, to: current.count, by: 4).contains(where: { current[$0] != 0 }) {
                return current
            }
            previous = current
        }
        return nil
    }

    /// Picks `<name>@ios<major>.<minor>.png` with the highest version at or below `runtimeVersion`
    /// when a system framework (such as Swift Charts on iOS 27.2) shifts subpixel rendering across OS
    /// runtimes, falling back to `<name>.png`.
    static func resolveReferenceFilename(
        named name: String,
        runtimeVersion: OperatingSystemVersion,
        existingFilenames: [String]
    ) -> String {
        let prefix = "\(name)@ios"
        let suffix = ".png"
        let current = (runtimeVersion.majorVersion, runtimeVersion.minorVersion)
        let best = existingFilenames
            .compactMap { filename -> ((Int, Int), String)? in
                guard filename.hasPrefix(prefix), filename.hasSuffix(suffix) else { return nil }
                let versionText = filename.dropFirst(prefix.count).dropLast(suffix.count)
                let rawParts = versionText.split(separator: ".", omittingEmptySubsequences: false)
                guard rawParts.count == 2,
                      let major = Int(rawParts[0]),
                      let minor = Int(rawParts[1]),
                      major >= 0, minor >= 0
                else { return nil }
                let version = (major, minor)
                guard version <= current else { return nil }
                return (version, filename)
            }
            .max { $0.0 < $1.0 }
        return best?.1 ?? "\(name).png"
    }

    private static func resolveReferenceURL(
        named name: String,
        runtimeVersion: OperatingSystemVersion = ProcessInfo.processInfo.operatingSystemVersion
    ) -> URL {
        let existing = (try? FileManager.default.contentsOfDirectory(atPath: referencesDirectory.path)) ?? []
        let filename = resolveReferenceFilename(
            named: name,
            runtimeVersion: runtimeVersion,
            existingFilenames: existing
        )
        return referencesDirectory.appendingPathComponent(filename)
    }

    private static var isRecording: Bool {
        FileManager.default.fileExists(
            atPath: referencesDirectory.appendingPathComponent(recordMarkerName).path
        )
    }

    @MainActor private static func record(_ image: CGImage, to url: URL, name: String) throws {
        try FileManager.default.createDirectory(
            at: referencesDirectory,
            withIntermediateDirectories: true
        )
        let data = try XCTUnwrap(UIImage(cgImage: image).pngData(), "PNG encoding failed")
        try data.write(to: url, options: .atomic)
        attach(image, name: "\(name).recorded")
    }

    // MARK: - Comparison

    private struct Comparison {
        let changedFraction: Double
        let diff: CGImage
    }

    private static func compare(reference: CGImage, rendered: CGImage) throws -> Comparison {
        let width = reference.width
        let height = reference.height
        let referencePixels = try pixels(of: reference)
        let renderedPixels = try pixels(of: rendered)

        var diffPixels = [UInt8](repeating: 0, count: width * height * 4)
        var changedCount = 0

        for index in stride(from: 0, to: referencePixels.count, by: 4) {
            let delta = (0..<3).reduce(0) { partial, channel in
                max(partial, abs(Int(referencePixels[index + channel]) - Int(renderedPixels[index + channel])))
            }
            let isChanged = delta > channelTolerance
            if isChanged { changedCount += 1 }

            // Changed pixels burn red; everything else fades to a grey plate so
            // the reviewer sees where in the layout the change landed.
            let luminance = UInt8(
                (Int(renderedPixels[index]) + Int(renderedPixels[index + 1]) + Int(renderedPixels[index + 2])) / 3
            )
            diffPixels[index] = isChanged ? 255 : luminance / 3 + 160
            diffPixels[index + 1] = isChanged ? 0 : luminance / 3 + 160
            diffPixels[index + 2] = isChanged ? 0 : luminance / 3 + 160
            diffPixels[index + 3] = 255
        }

        return Comparison(
            changedFraction: Double(changedCount) / Double(width * height),
            diff: try image(from: &diffPixels, width: width, height: height)
        )
    }

    private static func pixels(of image: CGImage) throws -> [UInt8] {
        let width = image.width
        let height = image.height
        var buffer = [UInt8](repeating: 0, count: width * height * 4)
        let drew = buffer.withUnsafeMutableBytes { raw -> Bool in
            guard let context = makeContext(raw.baseAddress, width: width, height: height) else {
                return false
            }
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        guard drew else { throw VisualReferenceError.bitmapContextUnavailable }
        return buffer
    }

    private static func image(from buffer: inout [UInt8], width: Int, height: Int) throws -> CGImage {
        let made = buffer.withUnsafeMutableBytes { raw -> CGImage? in
            makeContext(raw.baseAddress, width: width, height: height)?.makeImage()
        }
        guard let made else { throw VisualReferenceError.bitmapContextUnavailable }
        return made
    }

    private static func makeContext(
        _ data: UnsafeMutableRawPointer?,
        width: Int,
        height: Int
    ) -> CGContext? {
        CGContext(
            data: data,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        )
    }

    // MARK: - Reporting

    @MainActor private static func attach(_ image: CGImage, name: String) {
        XCTContext.runActivity(named: name) { activity in
            let attachment = XCTAttachment(image: UIImage(cgImage: image))
            attachment.name = name
            attachment.lifetime = .keepAlways
            activity.add(attachment)
        }
    }
}

enum VisualReferenceError: Error, CustomStringConvertible {
    case bitmapContextUnavailable
    case renderUnfinished(name: String)

    var description: String {
        switch self {
        case .bitmapContextUnavailable:
            "Could not create the bitmap context used to compare visual references."
        case let .renderUnfinished(name):
            """
            Visual reference "\(name)" never finished rendering: ImageRenderer returned no \
            stable opaque image within 20 seconds, nor from a fresh renderer after that.
            """
        }
    }
}

extension XCTestCase {
    /// Lays `view` out on screen in a window of its own, for tests that need a real draw pass or view lifecycle.
    /// The app's root is a live `UIHostingController` that keeps updating its own screens, and SwiftUI does not
    /// support a hosting view added under another hosting controller's view (TAL-690). The window is hidden at
    /// teardown.
    @MainActor
    @discardableResult
    func hostInOwnWindow(_ view: some View, size: CGSize) throws -> UIWindow {
        let window = try HostedScene.window(size: size)
        window.rootViewController = UIHostingController(rootView: view.frame(width: size.width))
        window.isHidden = false
        window.layoutIfNeeded()
        addTeardownBlock {
            MainActor.assumeIsolated { window.isHidden = true }
        }
        return window
    }
}

final class VisualReferenceSettleTests: XCTestCase {
    /// A slow GPU pipeline build leaves `ImageRenderer` returning a fully transparent image
    /// for several reads (TAL-1281). Equal blank reads must not count as the finished render.
    func testBlankReadsWaitForTheOpaqueRender() {
        let blank = [UInt8](repeating: 0, count: 8)
        let opaque: [UInt8] = [10, 20, 30, 255, 40, 50, 60, 255]
        var samples = [blank, blank, opaque, opaque]

        let settled = VisualReference.settle(reads: samples.count, read: { samples.removeFirst() }, wait: {})

        XCTAssertEqual(settled, opaque)
    }

    func testRuntimeVersionedReferenceLookupSelectsHighestMatchingRuntime() {
        let candidates = [
            "insights-daily-chart-light.png",
            "insights-daily-chart-light@ios27.3.png",
            "insights-daily-chart-light@ios27.foo.3.png",
            "insights-daily-chart-light@ios28.0.png",
        ]
        XCTAssertEqual(
            VisualReference.resolveReferenceFilename(
                named: "insights-daily-chart-light",
                runtimeVersion: OperatingSystemVersion(majorVersion: 27, minorVersion: 0, patchVersion: 0),
                existingFilenames: candidates
            ),
            "insights-daily-chart-light.png"
        )
        XCTAssertEqual(
            VisualReference.resolveReferenceFilename(
                named: "insights-daily-chart-light",
                runtimeVersion: OperatingSystemVersion(majorVersion: 27, minorVersion: 3, patchVersion: 0),
                existingFilenames: candidates
            ),
            "insights-daily-chart-light@ios27.3.png"
        )
        XCTAssertEqual(
            VisualReference.resolveReferenceFilename(
                named: "insights-daily-chart-light",
                runtimeVersion: OperatingSystemVersion(majorVersion: 27, minorVersion: 4, patchVersion: 0),
                existingFilenames: candidates
            ),
            "insights-daily-chart-light@ios27.3.png"
        )
        XCTAssertEqual(
            VisualReference.resolveReferenceFilename(
                named: "insights-daily-chart-light",
                runtimeVersion: OperatingSystemVersion(majorVersion: 28, minorVersion: 0, patchVersion: 0),
                existingFilenames: candidates
            ),
            "insights-daily-chart-light@ios28.0.png"
        )
    }
}
