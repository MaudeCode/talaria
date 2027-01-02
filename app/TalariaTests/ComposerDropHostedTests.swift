import UIKit
import UniformTypeIdentifiers
import XCTest
@testable import Talaria
import TalariaKit

/// Drops onto the composer from the app beside it (TAL-1461): text, links, images and files, delivered the way UIKit
/// delivers a drop session, to the drop interaction on the view under the drop point or its nearest ancestor.
@MainActor
final class ComposerDropHostedTests: XCTestCase {
    /// TAL-2955: a pasted file over the upload cap is refused by its name from its size, with the upload's own message.
    func testAPastedFileOverTheUploadCapIsRefusedByName() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        let url = directory.appendingPathComponent("big.bin")
        XCTAssertTrue(FileManager.default.createFile(atPath: url.path, contents: nil))
        let handle = try FileHandle(forWritingTo: url)
        try handle.truncate(atOffset: UInt64(PendingAttachment.maximumUploadBytes + 1))
        try handle.close()

        XCTAssertThrowsError(try ChatView.loadPastedFile(from: url)) { error in
            XCTAssertEqual(error.localizedDescription, PendingAttachment.uploadTooLargeMessage(filename: "big.bin"))
        }
    }

    func testSidebarChatDragsAreNotComposerAttachments() async throws {
        let window = try await hostFixtureChat(size: HostedSize.padLandscape)
        try await typeIntoComposer("Keep this draft", in: window)
        let provider = NSItemProvider()
        provider.suggestedName = "Fixture Session 01"
        provider.registerDataRepresentation(forTypeIdentifier: "dev.kil.talaria.sidebar-chat", visibility: .ownProcess) { completion in
            completion(Data("ui-fixture-session-1".utf8), nil)
            return nil
        }
        let operation = try await drop([provider], in: window, isLocal: true)
        XCTAssertFalse([.copy, .move].contains(operation), "A sidebar navigation drag must not be consumed as a composer attachment")
        XCTAssertEqual(composerDraftText(in: window), "Keep this draft")
    }

    func testDropsLandAsDraftTextAndAttachmentsOnTheDuoInnerDisplay() async throws {
        try await assertDropsLand(size: HostedSize.duoInnerLandscape)
    }

    func testAMixedDropHandlesEveryItemInOrder() async throws {
        let window = try await hostFixtureChat(size: HostedSize.duoInnerLandscape)
        try await typeIntoComposer("Mixed:", in: window)
        let file = try temporaryFile(named: "mixed-notes.txt")

        let operation = try await drop([
            textProvider(" first"),
            imageProvider(named: "mixed-photo.png"),
            urlProvider("https://example.com/mixed"),
            fileURLProvider(file)
        ], in: window)

        XCTAssertEqual(operation, .copy)
        let landed = await awaitCondition { self.composerDraftText(in: window) == "Mixed: firsthttps://example.com/mixed " }
        XCTAssertTrue(landed, "Draft was \(String(describing: composerDraftText(in: window)))")
        _ = try await requireElement(in: window, label: "Remove attachment mixed-photo.png", "The dropped image was not staged")
        _ = try await requireElement(in: window, label: "Remove attachment mixed-notes.txt", "The dropped file was not staged")
    }

    func testAReadOnlyComposerRefusesADrop() async throws {
        let window = try await hostFixtureChat([UITestFixtureURLProtocol.ownerChatServedArgument], size: HostedSize.duoInnerLandscape)
        _ = try await requireElement(in: window, label: "This gateway's chats are read-only here.")

        let operation = try await drop([textProvider("Refused text"), imageProvider(named: "refused.png")], in: window)

        // Neither operation lets the helper perform the drop, so nothing can reach the draft.
        XCTAssertFalse([.copy, .move].contains(operation), "A read-only composer accepted a drop: \(operation.rawValue)")
    }

    func testAnOwnerChatThatTakesNoAttachmentsRefusesAnAttachmentDropButTakesText() async throws {
        let window = try await hostFixtureChat([UITestFixtureURLProtocol.nativeNoticesArgument], size: HostedSize.duoInnerLandscape)
        try await typeIntoComposer("Owner:", in: window)

        let refused = try await drop([imageProvider(named: "owner-photo.png")], in: window)
        XCTAssertFalse([.copy, .move].contains(refused), "An owner chat that takes no attachments accepted an image drop")

        let mixed = try await drop([imageProvider(named: "owner-mixed.png"), textProvider(" kept")], in: window)
        XCTAssertEqual(mixed, .copy)
        let landed = await awaitCondition { self.composerDraftText(in: window) == "Owner: kept" }
        XCTAssertTrue(landed, "Draft was \(String(describing: composerDraftText(in: window)))")
        XCTAssertTrue(HostedAccessibility.elements(in: window, labelContaining: "owner-").isEmpty, "An attachment was staged")
    }

    /// Focusing the editor raises the keyboard, which lifts the composer whenever its frame arrives: on a slow runner,
    /// after a drop has aimed at the composer (TAL-1614). The drop still lands on the composer.
    func testADropLandsWhenTheKeyboardLiftsTheComposerAfterItsAim() async throws {
        HostedScene.usesSystemKeyboard = true
        defer { HostedScene.usesSystemKeyboard = false }
        let window = try await hostFixtureChat(size: HostedSize.padLandscape)
        let shown = try await awaitKeyboard(UIResponder.keyboardDidShowNotification) {
            try await self.typeIntoComposer("Hello", in: window)
        }
        try XCTSkipUnless(shown, "No software keyboard lifts the composer on this simulator")
        let editor = try XCTUnwrap(window.firstView(ofType: ComposerTextView.PastingTextView.self))
        let hidden = await awaitKeyboard(UIResponder.keyboardDidHideNotification) { _ = editor.resignFirstResponder() }
        XCTAssertTrue(hidden, "The keyboard did not hide")
        let lowered = editor.convert(editor.bounds, to: window)

        let operation = try await drop([textProvider(" world")], in: window, hovering: {
            _ = await self.awaitKeyboard(UIResponder.keyboardDidShowNotification) { _ = editor.becomeFirstResponder() }
            let lifted = await self.awaitCondition { editor.convert(editor.bounds, to: window).minY < lowered.minY }
            XCTAssertTrue(lifted, "The keyboard did not lift the composer")
        })

        XCTAssertEqual(operation, .copy)
        let landed = await awaitCondition { self.composerDraftText(in: window) == "Hello world" }
        XCTAssertTrue(landed, "Draft was \(String(describing: composerDraftText(in: window)))")
    }

    /// The chat holds its composer transparent until its first appearance completes, while its editor already takes
    /// typing, and SwiftUI targets no drop at a transparent view: on a slow runner the first drop came then and proposed
    /// .cancel (TAL-1662). Hiding the chat for a moment stands in for that fade; the drop waits for the composer to take it.
    func testADropWaitsForTheComposerToBecomeItsTarget() async throws {
        let window = try await hostFixtureChat(size: HostedSize.padLandscape)
        try await typeIntoComposer("Hello", in: window)
        let chat = try XCTUnwrap(window.rootViewController?.view)
        chat.alpha = 0
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { chat.alpha = 1 }

        let operation = try await drop([textProvider(" world")], in: window)

        XCTAssertEqual(operation, .copy)
        let landed = await awaitCondition { self.composerDraftText(in: window) == "Hello world" }
        XCTAssertTrue(landed, "Draft was \(String(describing: composerDraftText(in: window)))")
    }

    private func assertDropsLand(size: CGSize) async throws {
        let window = try await hostFixtureChat(size: size)
        try await typeIntoComposer("Hello world", in: window)
        let editor = try XCTUnwrap(window.firstView(ofType: ComposerTextView.PastingTextView.self))
        editor.selectedRange = NSRange(location: 6, length: 0)

        // Text lands at the caret.
        var operation = try await drop(
            [textProvider("dropped ")],
            in: window,
            hoverScreenshot: "composer-drop-hover-\(Int(size.width))x\(Int(size.height))"
        )
        XCTAssertEqual(operation, .copy)
        var landed = await awaitCondition { self.composerDraftText(in: window) == "Hello dropped world" }
        XCTAssertTrue(landed, "Text draft was \(String(describing: composerDraftText(in: window)))")

        // A link lands as its address and a space.
        editor.selectedRange = NSRange(location: (editor.text as NSString).length, length: 0)
        operation = try await drop([urlProvider("https://example.com/page")], in: window)
        XCTAssertEqual(operation, .copy)
        landed = await awaitCondition { self.composerDraftText(in: window) == "Hello dropped worldhttps://example.com/page " }
        XCTAssertTrue(landed, "Link draft was \(String(describing: composerDraftText(in: window)))")

        // An image is staged like a pasted one.
        operation = try await drop([imageProvider(named: "dropped-photo.png")], in: window)
        XCTAssertEqual(operation, .copy)
        let photo = try await requireElement(in: window, label: "Remove attachment dropped-photo.png", "The dropped image was not staged")
        let quietPhotoFrame = await awaitQuiet {
            window.convert(photo.accessibilityFrame, from: window.screen.coordinateSpace)
        }
        let settledPhotoFrame = try XCTUnwrap(quietPhotoFrame, "The staged attachment strip did not settle")
        XCTAssertGreaterThan(settledPhotoFrame.height, 0)

        // A file URL is staged like an imported file, dropped on the photo strip above the card.
        operation = try await drop(
            [fileURLProvider(try temporaryFile(named: "dropped-notes.txt"))],
            in: window,
            at: {
                let frame = window.convert(photo.accessibilityFrame, from: window.screen.coordinateSpace)
                return CGPoint(x: frame.midX, y: frame.midY)
            }
        )
        XCTAssertEqual(operation, .copy)
        _ = try await requireElement(in: window, label: "Remove attachment dropped-notes.txt", "The dropped file was not staged")

        // Files hands over the file itself rather than its URL, so text contents still make an attachment.
        operation = try await drop([try filesProvider(try temporaryFile(named: "dropped-report.txt"))], in: window)
        XCTAssertEqual(operation, .copy)
        let report = try await requireElement(in: window, label: "Remove attachment dropped-report.txt", "The file from Files was not staged")
        let quietReportFrame = await awaitQuiet {
            window.convert(report.accessibilityFrame, from: window.screen.coordinateSpace)
        }
        XCTAssertNotNil(quietReportFrame, "The staged attachment strip did not settle")

        XCTAssertEqual(composerDraftText(in: window), "Hello dropped worldhttps://example.com/page ", "An attachment drop changed the draft")
        attachHostedScreenshot(window, name: "composer-drops-\(Int(size.width))x\(Int(size.height))")
    }

    // MARK: - Drop session

    /// Delivers `providers` as one drop at `target`, or the composer's centre wherever it is when the destination asks,
    /// and returns the operation its destination proposed. `hoverScreenshot` names an image of the window while the drop
    /// hovers; `hovering` runs after the drop enters, before its destination proposes.
    private func drop(
        _ providers: [NSItemProvider],
        in window: UIWindow,
        at target: (() throws -> CGPoint)? = nil,
        isLocal: Bool = false,
        hoverScreenshot: String? = nil,
        hovering: (() async -> Void)? = nil
    ) async throws -> UIDropOperation {
        // Focusing the editor raises the keyboard, which lifts the composer whenever its frame arrives, on a slow
        // runner after this aim (TAL-1614), so a drop aims live when its destination asks.
        commitDisplay(of: window)
        let aim: () throws -> CGPoint = target ?? { try self.composerCentre(in: window) }
        // The chat holds its composer transparent until its first appearance completes, while its editor is already laid
        // out and takes typing; SwiftUI targets no drop at a transparent view, so a drop then proposes .cancel (TAL-1662).
        let ready = await awaitCondition { (try? aim()).map { self.proposal(for: providers, at: $0, in: window, isLocal: isLocal) != .cancel } ?? false }
        XCTAssertTrue(ready, "No drop destination answered at \(String(describing: try? aim()))")
        let start = try aim()
        let session = HostedDropSession(providers: providers, window: window, isLocal: isLocal) { (try? aim()) ?? start }
        guard let (interaction, delegate) = dropTarget(for: session, at: start, in: window) else { return .cancel }
        delegate.dropInteraction?(interaction, sessionDidEnter: session)
        settle()
        await hovering?()
        let operation = delegate.dropInteraction?(interaction, sessionDidUpdate: session).operation ?? .cancel
        settle()
        if let hoverScreenshot {
            commitDisplay(of: window)
            attachHostedScreenshot(window, name: hoverScreenshot)
        }
        if operation == .copy || operation == .move {
            delegate.dropInteraction?(interaction, performDrop: session)
        } else {
            delegate.dropInteraction?(interaction, sessionDidExit: session)
        }
        delegate.dropInteraction?(interaction, sessionDidEnd: session)
        settle()
        return operation
    }

    /// The operation a drop of `providers` at `point` would propose, entered and left without dropping.
    private func proposal(for providers: [NSItemProvider], at point: CGPoint, in window: UIWindow, isLocal: Bool = false) -> UIDropOperation {
        let session = HostedDropSession(providers: providers, window: window, isLocal: isLocal) { point }
        guard let (interaction, delegate) = dropTarget(for: session, at: point, in: window) else { return .cancel }
        delegate.dropInteraction?(interaction, sessionDidEnter: session)
        let operation = delegate.dropInteraction?(interaction, sessionDidUpdate: session).operation ?? .cancel
        delegate.dropInteraction?(interaction, sessionDidExit: session)
        delegate.dropInteraction?(interaction, sessionDidEnd: session)
        return operation
    }

    private func composerCentre(in window: UIWindow) throws -> CGPoint {
        let composer = try XCTUnwrap(
            composerFrame(in: window) ?? HostedAccessibility.element(in: window, label: "Composer options")?.accessibilityFrame,
            "The chat has no composer"
        )
        return CGPoint(x: composer.midX, y: composer.midY)
    }

    private func textProvider(_ text: String) -> NSItemProvider {
        NSItemProvider(object: text as NSString)
    }

    private func urlProvider(_ address: String) -> NSItemProvider {
        NSItemProvider(object: URL(string: address)! as NSURL)
    }

    private func imageProvider(named name: String) -> NSItemProvider {
        let image = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).image { context in
            UIColor.systemTeal.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 8, height: 8))
        }
        let provider = NSItemProvider(item: image.pngData()! as NSData, typeIdentifier: UTType.png.identifier)
        provider.suggestedName = name
        return provider
    }

    private func fileURLProvider(_ url: URL) -> NSItemProvider {
        NSItemProvider(item: url as NSURL, typeIdentifier: UTType.fileURL.identifier)
    }

    /// A file as Files hands it over: its contents under its name.
    private func filesProvider(_ url: URL) throws -> NSItemProvider {
        let provider = try XCTUnwrap(NSItemProvider(contentsOf: url))
        provider.suggestedName = url.lastPathComponent
        return provider
    }

    private func temporaryFile(named name: String) throws -> URL {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        let url = directory.appendingPathComponent(name)
        try Data("Fixture drop \(name)\n".utf8).write(to: url)
        return url
    }
}

/// An external drop session over a hosted window, at the window point `point` returns when asked: what UIKit hands a
/// drop interaction's delegate.
final class HostedDropSession: NSObject, UIDropSession, UIDragSession {
    /// A drag lifted from an App source carries the items its delegate supplied once it began.
    var items: [UIDragItem]
    private let point: @MainActor () -> CGPoint
    private weak var window: UIWindow?
    private let isLocal: Bool
    var localContext: Any?
    let progress = Progress(totalUnitCount: 1)

    init(providers: [NSItemProvider], window: UIWindow, isLocal: Bool = false, point: @escaping @MainActor () -> CGPoint) {
        items = providers.map(UIDragItem.init(itemProvider:))
        self.point = point
        self.window = window
        self.isLocal = isLocal
    }

    var localDragSession: UIDragSession? { isLocal ? self : nil }
    var progressIndicatorStyle: UIDropSessionProgressIndicatorStyle = .none
    var allowsMoveOperation: Bool { false }
    var isRestrictedToDraggingApplication: Bool { isLocal }

    func location(in view: UIView) -> CGPoint {
        view.convert(point(), from: window)
    }

    func hasItemsConforming(toTypeIdentifiers typeIdentifiers: [String]) -> Bool {
        items.contains { item in typeIdentifiers.contains { item.itemProvider.hasItemConformingToTypeIdentifier($0) } }
    }

    func canLoadObjects(ofClass aClass: NSItemProviderReading.Type) -> Bool {
        items.contains { $0.itemProvider.canLoadObject(ofClass: aClass) }
    }

    func loadObjects(ofClass aClass: NSItemProviderReading.Type, completion: @escaping ([NSItemProviderReading]) -> Void) -> Progress {
        let group = DispatchGroup()
        let objects = LockedTestValue<[NSItemProviderReading?]>(Array(repeating: nil, count: items.count))
        let completion = LockedTestValue(completion)
        for (index, item) in items.enumerated() where item.itemProvider.canLoadObject(ofClass: aClass) {
            group.enter()
            _ = item.itemProvider.loadObject(ofClass: aClass) { object, _ in
                objects.value[index] = object
                group.leave()
            }
        }
        group.notify(queue: .main) { completion.value(objects.value.compactMap { $0 }) }
        return progress
    }
}

@MainActor
extension XCTestCase {
    /// The drop interaction UIKit hands `session` at `point`: the first that takes it on the view under the point or its
    /// nearest ancestor.
    func dropTarget(
        for session: UIDropSession,
        at point: CGPoint,
        in window: UIWindow
    ) -> (UIDropInteraction, UIDropInteractionDelegate)? {
        var view = window.hitTest(point, with: nil)
        while let candidate = view {
            for case let interaction as UIDropInteraction in candidate.interactions {
                guard let delegate = interaction.delegate,
                      delegate.dropInteraction?(interaction, canHandle: session) ?? true else { continue }
                return (interaction, delegate)
            }
            view = candidate.superview
        }
        return nil
    }

    /// Begins `session` at its location the way UIKit does: the first drag source under it or its nearest ancestor,
    /// a collection's drag delegate or a view's drag interaction, supplies the items. Returns the call that ends it.
    func liftDrag(_ session: HostedDropSession, in window: UIWindow) -> ((UIDropOperation) -> Void)? {
        var view = window.hitTest(session.location(in: window), with: nil)
        while let candidate = view {
            if let collection = candidate as? UICollectionView, let delegate = collection.dragDelegate,
               let indexPath = collection.indexPathForItem(at: session.location(in: collection)) {
                let items = delegate.collectionView(collection, itemsForBeginning: session, at: indexPath)
                if !items.isEmpty {
                    session.items = items
                    delegate.collectionView?(collection, dragSessionWillBegin: session)
                    return { _ in delegate.collectionView?(collection, dragSessionDidEnd: session) }
                }
            }
            for case let interaction as UIDragInteraction in candidate.interactions {
                guard let delegate = interaction.delegate else { continue }
                let items = delegate.dragInteraction(interaction, itemsForBeginning: session)
                guard !items.isEmpty else { continue }
                session.items = items
                delegate.dragInteraction?(interaction, sessionWillBegin: session)
                return { delegate.dragInteraction?(interaction, session: session, didEndWith: $0) }
            }
            view = candidate.superview
        }
        return nil
    }
}
