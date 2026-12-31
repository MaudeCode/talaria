import SwiftUI
import UIKit
import TalariaKit

struct ChatScrollMetrics: Equatable {
    let distanceFromBottom: CGFloat
    let isUserInteracting: Bool
    /// A scroll with no gesture carried the reader away from the bottom since
    /// the last delivered report; see `ChatScrollPolicy.ScrollAwayTracker`.
    let movedAwayFromBottom: Bool
    /// A gesture-free offset change outside programmatic navigation and layout holds.
    let didScrollWithoutGesture: Bool
    let distanceFromTop: CGFloat
    /// Controlled reader motion still reports geometry without changing follow intent.
    var permitsFollowChanges = true

    @MainActor
    static func geometry(of scrollView: UIScrollView) -> ChatScrollPolicy.ScrollGeometry? {
        let inset = scrollView.adjustedContentInset
        let visibleHeight = scrollView.bounds.height - inset.top - inset.bottom
        guard visibleHeight > 0 else { return nil }
        return ChatScrollPolicy.ScrollGeometry(
            offsetY: scrollView.contentOffset.y + inset.top,
            contentHeight: scrollView.contentSize.height,
            visibleHeight: visibleHeight
        )
    }
}


/// Keeps the reader's exact vertical position through a layout change SwiftUI
/// would otherwise move them for. Two cases:
///
/// - **Prepend.** Older rows are inserted above the reader; the offset follows
///   the captured reader row down. `ScrollViewProxy.scrollTo(_:anchor:)` can only
///   align a row to a coarse anchor, which loses the gap formerly occupied by
///   the Load Older button and causes a visible hop.
/// - **Hold.** A disclosure toggle grows or shrinks the tapped row; the offset
///   follows only that row's top. SwiftUI can re-apply a default anchor on
///   that size change (seen at the exact top after a status-bar scroll); that
///   shows up as an offset change in the same run-loop turn as a size change
///   and is put back. Any other offset change is someone scrolling on purpose
///   (VoiceOver, a hardware keyboard, a follow scroll) and releases the hold.
///
/// Both cases anchor on a row's reported content-space top rather than on the
/// transcript's total height, so growth above the anchor (prepended rows still
/// measuring) moves the offset and growth below it (a disclosure expanding)
/// does not. That is what lets a toggle inside the prepend window pin the
/// tapped row without stranding the inserted rows' late measurement.
///
/// The controller snapshots the UIKit scroll geometry, then corrects during
/// the following layout passes for a bounded window. Corrections are
/// deliberately non-animated: they preserve an existing position rather than
/// navigating to a new one. Any user movement releases the hold.
@MainActor
final class ChatScrollPositionController {
    /// Geometry and its page generation travel together, including when only
    /// the viewport-relative frame changes during a lazy scroll.
    struct RowGeometry: Equatable {
        let revision: Int
        let contentMinY: CGFloat
        let frame: CGRect
    }

    private var rowGeometries: [String: RowGeometry] = [:]

    func recordRowGeometry(_ geometry: RowGeometry, for rowID: String) {
        guard rowGeometryRevision == nil || geometry.revision == rowGeometryRevision else { return }
        rowGeometries[rowID] = geometry
        recordRowMinY(geometry.contentMinY, for: rowID, contentRevision: geometry.revision)
        recordRowFrame(geometry.frame, for: rowID)
    }

    private enum Mode {
        /// Offset follows the anchor row, or the net content-height growth
        /// without one.
        case prepend
        /// Offset follows only the anchor row; SwiftUI-driven offset changes
        /// are reverted.
        case hold
    }

    private static let prependMeasurementWindow: TimeInterval = 1

    /// Restores an anchored row through the transcript's shared navigation owner.
    var onHoldAnchor: ((String, UnitPoint) -> Void)?
    var onPreservationEnded: (() -> Void)?
    var onNativeScrollLayoutComplete: ((Int) -> Void)?
    var isPreservingPosition: Bool { contentSizeObservation != nil }
    var isUserInteracting: Bool {
        scrollView.map { $0.isDragging || $0.isTracking || $0.isDecelerating } ?? false
    }
    private var isCoasting: Bool {
        scrollView.map { $0.isDecelerating && !$0.isTracking } ?? false
    }

    var preservationAnchorRowID: String? { isPreservingPosition ? anchor?.rowID : nil }
    var viewportTop: CGFloat? {
        scrollView.map { $0.contentOffset.y + $0.adjustedContentInset.top }
    }

    var realizedRowsNearViewport: Set<String> {
        guard let scrollView else { return [] }
        let top = scrollView.contentOffset.y + scrollView.adjustedContentInset.top
        let bottom = scrollView.contentOffset.y + scrollView.bounds.height - scrollView.adjustedContentInset.bottom
        let margin = max(0, bottom - top) * 3
        return Set(rowMinY.compactMap { id, minY in
            guard !inactiveRowIDs.contains(id), let height = rowFrames[id]?.height,
                  minY < bottom + margin, minY + height > top - margin else { return nil }
            return id
        })
    }

    /// Realizing an estimated row can change the prefix above the reader, just
    /// like inserting a page. Reuse the same measured-row preservation window.
    func preserveReaderForRealization(isFollowingLatest: Bool) -> Bool {
        guard pendingLayoutRevision == nil, pendingNativeScrollRevision == nil, let scrollView,
              let rowID = readingAnchorRowID,
              let minY = rowMinY[rowID], let height = rowFrames[rowID]?.height else { return false }
        let top = scrollView.contentOffset.y + scrollView.adjustedContentInset.top
        let bottom = scrollView.contentOffset.y + scrollView.bounds.height - scrollView.adjustedContentInset.bottom
        guard minY < bottom, minY + height > top else { return false }
        if isFollowingLatest, !scrollView.isDragging, !scrollView.isDecelerating,
           scrollView.contentSize.height - bottom <= 1 { return false }
        if isPreservingPosition {
            if mode == .prepend, hasRestoredMeasuredReader, rowID != anchor?.rowID {
                anchor = anchorSnapshot(rowID)
                baselineOffsetY = scrollView.contentOffset.y
                baselineContentHeight = scrollView.contentSize.height
                baselinePanTranslationY = scrollView.panGestureRecognizer.translation(in: scrollView).y
            }
            if mode == .prepend {
                schedulePreservationEnd(mode: .prepend, window: Self.prependMeasurementWindow)
            }
            return false
        }
        return capture(anchorRowID: rowID) && restoreAfterPrepend(whileInteracting: true)
    }

    private var pendingNativeScrollRevision: Int?
    private var pendingNativeScrollTarget: (id: String, anchor: UnitPoint, rowOffset: CGFloat?)?
    private var nativeScrollWaitsForArrival = true
    private var nativeScrollUpdateLink: UIUpdateLink?
    var isNavigating: Bool { pendingNativeScrollRevision != nil }
    func prepareNativeScroll(revision: Int, targetID: String? = nil, anchor: UnitPoint = .top, rowOffset: CGFloat? = nil,
                             waitsForArrival: Bool = true) {
        cancelPreservation()
        cancelNativeScroll()
        pendingNativeScrollRevision = revision
        pendingNativeScrollTarget = targetID.map { ($0, anchor, rowOffset) }
        nativeScrollWaitsForArrival = waitsForArrival
    }

    private func cancelNativeScroll() {
        pendingNativeScrollRevision = nil
        pendingNativeScrollTarget = nil
        nativeScrollUpdateLink?.isEnabled = false
        nativeScrollUpdateLink = nil
    }

    private var hasReachedNativeScrollTarget: Bool {
        guard let target = pendingNativeScrollTarget else { return true }
        guard let scrollView, let destination = measuredScrollOffsetY(for: target.id, anchor: target.anchor, rowOffset: target.rowOffset) else { return false }
        return !nativeScrollWaitsForArrival || abs(destination - scrollView.contentOffset.y) <= 2
    }

    /// Puts the unread rule's row top a quarter of the way down the viewport, so the rule sits in the top third with the
    /// reader's last seen rows above it (TAL-1484). A `UnitPoint` aligns the same point of row and viewport, which a tall
    /// row would push off the top, so this exact value names the placement instead; hold anchors always use `x` 0.5.
    static let unreadRuleAnchor = UnitPoint(x: 0, y: -0.25)

    /// Use the native scroll animation so each displayed step reports its offset.
    @discardableResult
    func scrollToMeasuredRow(_ id: String, anchor: UnitPoint, animated: Bool, rowOffset: CGFloat? = nil) -> Bool {
        guard let scrollView, let y = measuredScrollOffsetY(for: id, anchor: anchor, rowOffset: rowOffset) else { return false }
        scrollView.setContentOffset(CGPoint(x: scrollView.contentOffset.x, y: y),
                                    animated: animated && UIView.areAnimationsEnabled)
        return true
    }

    /// Movement and acknowledgement share the eager slot's measured destination.
    private func measuredScrollOffsetY(for id: String, anchor: UnitPoint, rowOffset: CGFloat? = nil) -> CGFloat? {
        guard let scrollView, !inactiveRowIDs.contains(id), let minY = rowMinY[id],
              let height = rowFrames[id]?.height else { return nil }
        let inset = scrollView.adjustedContentInset
        let viewportHeight = scrollView.bounds.height - inset.top - inset.bottom
        let target = rowOffset.map { minY - inset.top + $0 } ?? (anchor == Self.unreadRuleAnchor
            ? minY - inset.top + viewportHeight * anchor.y
            : minY + height * anchor.y - inset.top - viewportHeight * anchor.y)
        let minimum = -inset.top
        let maximum = max(minimum, scrollView.contentSize.height - scrollView.bounds.height + inset.bottom)
        let destination = min(maximum, max(minimum, target))
        return destination.isFinite ? destination : nil
    }

    func hasMeasuredRow(_ id: String) -> Bool {
        measuredScrollOffsetY(for: id, anchor: .top) != nil
    }

    func isRegionVisible(_ region: CGRect, inRow id: String, bottomOverlay: CGFloat) -> Bool {
        guard let scrollView, let rowTop = rowMinY[id], let viewportTop else { return false }
        let inset = scrollView.adjustedContentInset
        let viewportBottom = viewportTop + scrollView.bounds.height - inset.top - max(inset.bottom, bottomOverlay)
        return rowTop + region.minY >= viewportTop && rowTop + region.maxY <= viewportBottom
    }

    struct ReadingBookmark {
        let id: String
        let offset: CGFloat
        let atBottom: Bool
    }

    var readingBookmark: ReadingBookmark? {
        guard let id = readingAnchorRowID, let minY = rowMinY[id], let viewportTop,
              let scrollView, let geometry = ChatScrollMetrics.geometry(of: scrollView) else { return nil }
        return ReadingBookmark(id: id, offset: viewportTop - minY,
                               atBottom: ChatScrollPolicy.isAtBottom(distanceFromBottom: geometry.distanceFromBottom))
    }

    private func acknowledgeNativeScrollLayout(revision: Int) {
        guard pendingNativeScrollRevision == revision, nativeScrollUpdateLink == nil else { return }
        guard let scene = scrollView?.window?.windowScene else {
            guard hasReachedNativeScrollTarget else { return }
            pendingNativeScrollRevision = nil
            pendingNativeScrollTarget = nil
            onNativeScrollLayoutComplete?(revision)
            return
        }
        // Layout can complete before an animated command reaches its destination.
        let link = UIUpdateLink(windowScene: scene)
        link.addAction(to: .afterUpdateComplete) { [weak self] link, _ in
            guard let self, self.nativeScrollUpdateLink === link,
                  self.pendingNativeScrollRevision == revision else { return }
            guard self.hasReachedNativeScrollTarget else { return }
            link.isEnabled = false
            self.nativeScrollUpdateLink = nil
            self.pendingNativeScrollRevision = nil
            self.pendingNativeScrollTarget = nil
            self.onNativeScrollLayoutComplete?(revision)
        }
        nativeScrollUpdateLink = link
        link.requiresContinuousUpdates = true
        link.isEnabled = true
    }

    var isRealizingRows: Bool { !pendingRowRealizations.isEmpty || rowRealizationTask != nil }
    private var pendingRowRealizations: [String: (priority: Int, action: () -> Void)] = [:]
    private var rowRealizationTask: Task<Void, Never>?
    private var rowRealizationUpdateLink: UIUpdateLink?
    private var rowRealizationEpoch = 0
    private var nativeMotionRevision = 0
    private var rowRealizationMotionRevision = 0

    /// Spread offscreen rich-content construction across updates instead of
    /// admitting a whole viewport's Markdown in the page-commit frame.
    func enqueueRowRealization(id: String, priority: Int, action: @escaping () -> Void) {
        pendingRowRealizations[id] = (priority, action)
        guard rowRealizationTask == nil else { return }
        let epoch = rowRealizationEpoch
        let clock = clock
        rowRealizationMotionRevision = nativeMotionRevision
        rowRealizationTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                guard let self, self.rowRealizationEpoch == epoch,
                      !self.pendingRowRealizations.isEmpty else { break }
                if !self.startCoastingRowUpdates() { self.realizeNextRowIfAllowed() }
                try? await clock.sleep(for: .milliseconds(17))
            }
            if let self, self.rowRealizationEpoch == epoch {
                self.stopCoastingRowUpdates()
                self.rowRealizationTask = nil
            }
        }
    }

    /// New row state is admitted after the scrolling frame commits, so its
    /// layout cannot crowd out the native step that just advanced the reader.
    private func startCoastingRowUpdates() -> Bool {
        guard isCoasting, isPreservingPosition, let scene = scrollView?.window?.windowScene else {
            stopCoastingRowUpdates()
            return false
        }
        guard rowRealizationUpdateLink == nil else { return true }
        let link = UIUpdateLink(windowScene: scene)
        link.addAction(to: .afterUpdateComplete) { [weak self] link, _ in
            guard let self else { link.isEnabled = false; return }
            guard self.rowRealizationUpdateLink === link else { link.isEnabled = false; return }
            guard self.isCoasting, self.isPreservingPosition, !self.pendingRowRealizations.isEmpty else {
                self.stopCoastingRowUpdates()
                return
            }
            self.realizeNextRowIfAllowed()
        }
        rowRealizationUpdateLink = link
        link.requiresContinuousUpdates = true
        link.isEnabled = true
        return true
    }

    private func stopCoastingRowUpdates() {
        rowRealizationUpdateLink?.isEnabled = false
        rowRealizationUpdateLink = nil
    }

    private func realizeNextRowIfAllowed() {
        let yieldsToMomentum = isCoasting && isPreservingPosition
            && nativeMotionRevision == rowRealizationMotionRevision
        guard !yieldsToMomentum, pendingLayoutRevision == nil, pendingNativeScrollRevision == nil,
              let next = pendingRowRealizations.min(by: {
                  $0.value.priority == $1.value.priority ? $0.key < $1.key : $0.value.priority < $1.value.priority
              }) else { return }
        pendingRowRealizations[next.key] = nil
        next.value.action()
        rowRealizationMotionRevision = nativeMotionRevision
    }

    func cancelRowRealization(id: String) { pendingRowRealizations[id] = nil }

    private func cancelRowRealizations() {
        rowRealizationEpoch += 1
        rowRealizationTask?.cancel()
        rowRealizationTask = nil
        stopCoastingRowUpdates()
        pendingRowRealizations.removeAll()
    }

    private var rowFrames: [String: CGRect] = [:]
    private var heldRowViewportOffset: CGFloat?
    private var heldRowBaselineHeight: CGFloat?
    private var lastNativeHoldAnchor: UnitPoint?
    private var widthChangeAnchor: (fraction: CGFloat, lineOffset: CGFloat)?
    private var preservesEndForWidthChange = false

    /// Capture before the settled width changes, while row measurements still describe the old wrapping.
    func preserveForWidthChange(isFollowingLatest: Bool) {
        guard !isUserInteracting, !isNavigating, let scrollView else { return }
        let rowID = readingAnchorRowID
        let top = scrollView.contentOffset.y + scrollView.adjustedContentInset.top
        let minY = rowID.flatMap { rowMinY[$0] }
        let height = rowID.flatMap { rowFrames[$0]?.height }
        holdPosition(anchorRowID: isFollowingLatest ? nil : rowID)
        guard isPreservingPosition else { return }
        preservesEndForWidthChange = isFollowingLatest
        if !isFollowingLatest, let minY, let height, height > 0 {
            widthChangeAnchor = (min(1, max(0, (top - minY) / height)), max(0, minY - top))
        }
    }

    private var compensationScheduled = false
    private var compensationEpoch = 0
    private let clock: any Clock<Duration>
    /// Time on `clock` since this controller was made.
    private let elapsed: () -> Duration

    init(clock: any Clock<Duration> = ContinuousClock()) {
        self.clock = clock
        elapsed = Self.stopwatch(clock)
    }

    private static func stopwatch<C: Clock<Duration>>(_ clock: C) -> () -> Duration {
        let start = clock.now
        return { start.duration(to: clock.now) }
    }

    private weak var scrollView: UIScrollView?
    private var mode = Mode.prepend
    /// Set by `capture()`, cleared by anything that replaces the baseline, so
    /// a hold armed while the older-message request is in flight cannot be
    /// mistaken for the prepend capture when the request lands.
    private var hasPrependCapture = false
    private var hasRestoredMeasuredReader = false
    private var isRealizingReaderNatively = false
    private var baselineContentHeight: CGFloat?
    private var baselineOffsetY: CGFloat?
    private var baselinePanTranslationY: CGFloat?
    private var prependUpdateLink: UIUpdateLink?
    private var contentSizeObservation: NSKeyValueObservation?
    private var contentOffsetObservation: NSKeyValueObservation?
    private var completionTask: Task<Void, Never>?
    private var pendingLayoutRevision: Int?
    private var layoutWaiter: CheckedContinuation<Void, Never>?
    private var quietReleaseTask: Task<Void, Never>?
    private var isApplyingCompensation = false
    private var holdCompletion: (() -> Void)?
    /// True from a content-size change until the end of the same run-loop
    /// turn: an offset change in that window is SwiftUI re-anchoring, not a
    /// scroll. `lastObservedContentHeight` covers the offset change UIKit
    /// makes from inside the content-size setter, before that callback runs.
    private var contentSizeChangedThisTurn = false
    private var lastObservedContentHeight: CGFloat?
    /// Each transcript row's top in content coordinates, as the rows report it.
    private var rowMinY: [String: CGFloat] = [:]
    private var inactiveRowIDs: Set<String> = []
    private var rowGeometryRevision: Int?
    /// The row whose top the preserved position travels with.
    private var anchor: (rowID: String, baselineMinY: CGFloat)?
    /// End of `restoreAfterPrepend()`'s window. A hold armed inside it lasts at
    /// least this long, so late measurement of the inserted rows is absorbed.
    private var prependWindowEnd: Duration?

    var isHoldingPosition: Bool {
        mode == .hold && baselineOffsetY != nil
    }

    /// True only while `restoreAfterPrepend()`'s bounded window is armed. A bare
    /// `capture()` awaiting the server does not qualify: a toggle then invalidates
    /// it, because the rows have not landed and its baseline no longer describes
    /// the layout the reader is looking at.
    private var isCompensatingPrepend: Bool {
        mode == .prepend && contentSizeObservation != nil
    }

    func attach(to scrollView: UIScrollView) {
        guard scrollView !== self.scrollView else { return }
        finishPendingLayout()
        cancelPreservation()
        self.scrollView = scrollView
        laidOutContentHeight = nil
        laidOutAtEnd = true
    }

    func detach() {
        cancelNativeScroll()
        cancelRowRealizations()
        finishPendingLayout()
        cancelPreservation()
        scrollView = nil
    }

    /// Records where a transcript row's top sits in content coordinates. The
    /// anchor row's report re-applies the preserved position, since SwiftUI
    /// can deliver it after the content-size change it belongs to.
    func recordRowMinY(_ minY: CGFloat, for rowID: String, contentRevision: Int? = nil) {
        if let contentRevision, let rowGeometryRevision, contentRevision != rowGeometryRevision { return }
        rowMinY[rowID] = minY
        reapplyIfAnchor(rowID)
    }

    /// The global frame supplies a viewport-relative anchor independently of lazy content estimates.
    func recordRowFrame(_ frame: CGRect, for rowID: String) {
        rowFrames[rowID] = frame
        reapplyIfAnchor(rowID)
    }

    func rowDidAppear(_ rowID: String) {
        inactiveRowIDs.remove(rowID)
        // A retained lazy cell can reappear without a geometry-change action.
        if let geometry = rowGeometries[rowID] {
            recordRowGeometry(geometry, for: rowID)
        }
        reapplyIfAnchor(rowID)
    }

    func forgetRow(_ rowID: String) {
        if pendingNativeScrollTarget?.id == rowID { cancelNativeScroll() }
        inactiveRowIDs.insert(rowID)
        rowMinY[rowID] = nil
        if mode != .hold || rowID != anchor?.rowID { rowFrames[rowID] = nil }
        if isCompensatingPrepend, !hasRestoredMeasuredReader, !isRealizingReaderNatively,
           rowID == anchor?.rowID, let scrollView, scrollView.window != nil,
           !scrollView.isDragging, !scrollView.isDecelerating,
           let onHoldAnchor, let height = heldRowBaselineHeight, height > 0, height.isFinite {
            // Only SwiftUI can realize a discarded lazy row; UIKit restores its exact measured offset.
            let point = nativeAnchorPoint(rowHeight: height, in: scrollView) ?? .top
            isRealizingReaderNatively = true
            onHoldAnchor(rowID, point)
            return
        }
        if mode == .prepend, hasRestoredMeasuredReader, rowID == anchor?.rowID, contentSizeObservation != nil,
           let scrollView, scrollView.isDragging || scrollView.isDecelerating,
           let readerID = readingAnchorRowID,
           let replacement = anchorSnapshot(readerID) {
            // A fling can carry the restored reader outside the lazy viewport.
            anchor = replacement
            baselineOffsetY = scrollView.contentOffset.y
            baselineContentHeight = scrollView.contentSize.height
        }
        reapplyIfAnchor(rowID)
    }

    private func reapplyIfAnchor(_ rowID: String) {
        guard rowID == anchor?.rowID, contentSizeObservation != nil else { return }
        requestCompensation()
    }

    var readingAnchorRowID: String? {
        guard let scrollView else { return nil }
        let top = scrollView.contentOffset.y + scrollView.adjustedContentInset.top
        // Geometry delivery can outlive disappearance in a lazy stack.
        let activeRows = rowMinY.filter { !inactiveRowIDs.contains($0.key) }
        let bottom = scrollView.contentOffset.y + scrollView.bounds.height - scrollView.adjustedContentInset.bottom
        return activeRows.filter { id, minY in
            guard let height = rowFrames[id]?.height else { return false }
            return minY < bottom && minY + height > top
        }.min { $0.value < $1.value }?.key
            ?? activeRows.filter { $0.value <= top }.max { $0.value < $1.value }?.key
            ?? activeRows.min { $0.value < $1.value }?.key
    }

    /// Snapshots the position before older rows are inserted. `anchorRowID`
    /// is a rendered row near the reader; without a reported frame the prepend
    /// falls back to net content-height growth.
    @discardableResult
    func capture(anchorRowID: String?, contentRevision: Int? = nil) -> Bool {
        finishPendingLayout()
        cancelPreservation()
        guard let scrollView else { return false }

        baselineContentHeight = scrollView.contentSize.height
        baselineOffsetY = scrollView.contentOffset.y
        baselinePanTranslationY = scrollView.panGestureRecognizer.translation(in: scrollView).y
        anchor = anchorRowID.flatMap(anchorSnapshot)
        if let anchor { snapshotRowViewport(anchor.rowID, in: scrollView) }
        if let contentRevision {
            rowGeometryRevision = contentRevision
            // Offscreen lazy rows may retain frames from an earlier page. The
            // anchor's baseline lives separately; use growth until fresh frames arrive.
            rowMinY.removeAll(keepingCapacity: true)
            rowGeometries.removeAll(keepingCapacity: true)
        }
        hasPrependCapture = true
        pendingLayoutRevision = contentRevision
        return true
    }

    func shouldPrefetchHistory() -> Bool {
        guard let scrollView, let geometry = ChatScrollMetrics.geometry(of: scrollView) else { return false }
        return ChatScrollPolicy.shouldPrefetchHistory(geometry: geometry)
    }

    func userDidBeginDragging() {
        cancelNativeScroll()
        guard let scrollView else { return }
        baselinePanTranslationY = scrollView.panGestureRecognizer.translation(in: scrollView).y
    }

    /// The observer acknowledges this page after UIKit layout, including a page of only hidden rows.
    func contentDidLayout(revision: Int, nativeScrollRevision: Int = 0, isFollowingLatest: Bool = false) {
        guard pendingLayoutRevision == nil || pendingLayoutRevision == revision else { return }
        acknowledgeNativeScrollLayout(revision: nativeScrollRevision)
        flushPendingCompensation()
        if pendingLayoutRevision == revision { finishPendingLayout() }
        keepLatestInView(isFollowingLatest: isFollowingLatest)
    }

    private var laidOutContentHeight: CGFloat?
    /// The reader was on the latest message at the last layout. A following transcript opens there.
    private var laidOutAtEnd = true

    /// SwiftUI moves a following reader to the end in a step after the content changes height, and a loaded host can
    /// lose that step, which left the latest message off screen for good (TAL-3619). A reader who was at the end when
    /// the height changed goes back to it; one a disclosure or a scroll left elsewhere stays.
    private func keepLatestInView(isFollowingLatest: Bool) {
        guard let scrollView, !isNavigating else { return }
        let endY = endOffsetY(in: scrollView)
        if isFollowingLatest, laidOutAtEnd, scrollView.contentSize.height != laidOutContentHeight,
           !isPreservingPosition, !isUserInteracting, endY - scrollView.contentOffset.y > 0.5 {
            scrollView.contentOffset.y = endY
        }
        laidOutContentHeight = scrollView.contentSize.height
        laidOutAtEnd = ChatScrollPolicy.isAtBottom(distanceFromBottom: endY - scrollView.contentOffset.y)
    }

    private func endOffsetY(in scrollView: UIScrollView) -> CGFloat {
        max(-scrollView.adjustedContentInset.top,
            scrollView.contentSize.height - scrollView.bounds.height + scrollView.adjustedContentInset.bottom)
    }

    func waitForPrependLayout() async {
        guard pendingLayoutRevision != nil else { return }
        await withCheckedContinuation { layoutWaiter = $0 }
    }

    private func finishPendingLayout() {
        pendingLayoutRevision = nil
        let waiter = layoutWaiter
        layoutWaiter = nil
        waiter?.resume()
    }

    private func anchorSnapshot(_ rowID: String) -> (rowID: String, baselineMinY: CGFloat)? {
        guard !inactiveRowIDs.contains(rowID) else { return nil }
        return rowMinY[rowID].map { (rowID, $0) }
    }

    private func snapshotRowViewport(_ rowID: String, in scrollView: UIScrollView) {
        guard let minY = rowMinY[rowID], let height = rowFrames[rowID]?.height else { return }
        heldRowViewportOffset = scrollView.contentOffset.y + scrollView.adjustedContentInset.top - minY
        heldRowBaselineHeight = height
    }

    private func nativeAnchorPoint(rowHeight: CGFloat, in scrollView: UIScrollView) -> UnitPoint? {
        guard rowHeight > 0, rowHeight.isFinite, let heldRowViewportOffset else { return nil }
        let viewportHeight = scrollView.bounds.height - scrollView.adjustedContentInset.top - scrollView.adjustedContentInset.bottom
        let span = rowHeight - viewportHeight
        guard abs(span) > 1 else { return nil }
        return UnitPoint(x: 0.5, y: heldRowViewportOffset / span)
    }

    /// Arms compensation before SwiftUI performs the prepend layout. Returns
    /// false when the user moved the scroll view while the request was in
    /// flight, or a disclosure hold replaced the capture meanwhile, leaving the
    /// caller free to use its coarse fallback instead of overriding movement it
    /// does not own.
    /// A caller that captured at response time may preserve the prepend during
    /// a drag; continued movement advances the baseline while new rows measure.
    @discardableResult
    func restoreAfterPrepend(whileInteracting: Bool = false) -> Bool {
        guard hasPrependCapture,
              let scrollView,
              let baselineOffsetY,
              baselineContentHeight != nil,
              (whileInteracting || (!scrollView.isDragging && !scrollView.isTracking && !scrollView.isDecelerating)),
              abs(scrollView.contentOffset.y - baselineOffsetY) <= 1
        else {
            cancelPreservation()
            return false
        }

        // Text and attachment layout can settle over several run-loop passes.
        // Keep following the anchor for a short bounded window, then release
        // ownership back to normal scrolling.
        let window = Self.prependMeasurementWindow
        beginPreservation(mode: .prepend, scrollView: scrollView, window: window)
        return true
    }

    /// Pins the reader to the tapped row (`anchorRowID`): a disclosure inside it
    /// is about to change its height. The pin releases once the content size has
    /// been quiet for `ChatScrollPolicy.disclosureHoldQuietPeriod`, or after
    /// `disclosureHoldMaximum` at the latest. No-op while the user is moving the
    /// transcript; their gesture owns the position.
    func holdPosition(anchorRowID: String?, completion: @escaping () -> Void = {}) {
        cancelNativeScroll()
        // Inside a prepend window, rows inserted above the reader may still be
        // measuring. The pin keeps following them through its anchor: the tapped
        // row, or for a control outside any row (always below the inserted
        // rows) the prepend's own anchor. Without either, a pin would freeze the
        // offset under that growth, so let the prepend window finish; the bottom
        // size-change anchor is suspended for the toggle either way.
        let carriedPrependWindowEnd = isCompensatingPrepend ? prependWindowEnd : nil
        let prependAnchorID = carriedPrependWindowEnd == nil ? nil : anchor?.rowID
        let holdAnchor = anchorRowID.flatMap(anchorSnapshot) ?? prependAnchorID.flatMap(anchorSnapshot)
        guard carriedPrependWindowEnd == nil || holdAnchor != nil else { completion(); return }
        cancelPreservation()
        guard let scrollView,
              !scrollView.isDragging,
              !scrollView.isTracking,
              !scrollView.isDecelerating
        else { completion(); return }

        holdCompletion = completion
        baselineOffsetY = scrollView.contentOffset.y
        if let holdAnchor { snapshotRowViewport(holdAnchor.rowID, in: scrollView) }
        anchor = holdAnchor
        prependWindowEnd = carriedPrependWindowEnd
        beginPreservation(mode: .hold, scrollView: scrollView, window: ChatScrollPolicy.disclosureHoldMaximum)
        scheduleQuietRelease()
    }

    /// A server projection changed row heights. Reuse the disclosure hold around the row nearest the viewport top.
    func holdVisiblePosition() {
        guard !isPreservingPosition, !isUserInteracting, let scrollView else { return }
        let top = scrollView.contentOffset.y
        let visible = rowMinY.filter { $0.value >= top && $0.value < top + scrollView.bounds.height }
        let row = visible.min { $0.value < $1.value } ?? rowMinY.filter { $0.value < top }.max { $0.value < $1.value }
        holdPosition(anchorRowID: row?.key)
    }

    /// Hold ran to completion (quiet or capped): let go.
    private func finishHold() {
        applyCompensation()
        cancelPreservation()
    }

    /// Ends a disclosure pin early: the transcript is about to scroll on
    /// purpose (follow, scroll-to-bottom, keyboard). A prepend preservation is
    /// left alone.
    func releaseHold() {
        guard mode == .hold else { return }
        cancelPreservation()
    }

    private func scheduleQuietRelease() {
        quietReleaseTask?.cancel()
        let now = elapsed()
        let quietEnd = now + .seconds(ChatScrollPolicy.disclosureHoldQuietPeriod)
        let delay = max(quietEnd, prependWindowEnd ?? quietEnd) - now
        let clock = clock
        quietReleaseTask = Task { @MainActor [weak self] in
            try? await clock.sleep(for: delay)
            guard !Task.isCancelled, let self else { return }
            self.finishHold()
        }
    }

    private func beginPreservation(mode: Mode, scrollView: UIScrollView, window: TimeInterval) {
        self.mode = mode
        lastObservedContentHeight = scrollView.contentSize.height
        completionTask?.cancel()
        quietReleaseTask?.cancel()
        contentSizeObservation = scrollView.observe(\.contentSize, options: [.new]) { [weak self] scrollView, _ in
            Self.handleObservedContentSizeChange(for: self, scrollView: scrollView)
        }
        contentOffsetObservation = scrollView.observe(\.contentOffset, options: [.old, .new]) { [weak self] scrollView, change in
            // UIKit can notify the same offset while changing content size, even during a drag.
            guard let previous = change.oldValue, let current = change.newValue, previous != current else { return }
            Self.handleObservedOffsetChange(for: self, scrollView: scrollView, deltaY: current.y - previous.y)
        }

        if mode == .prepend, let scene = scrollView.window?.windowScene {
            let link = UIUpdateLink(windowScene: scene)
            link.addAction(to: .afterUpdateComplete) { [weak self] link, _ in
                guard let self, self.prependUpdateLink === link else { return }
                self.acknowledgeRestoredReader()
            }
            prependUpdateLink = link
            link.isEnabled = true
        }

        schedulePreservationEnd(mode: mode, window: window)
    }

    private func schedulePreservationEnd(mode: Mode, window: TimeInterval) {
        completionTask?.cancel()
        // Every admitted neighbor must retain compensation through its later measurement.
        if mode == .prepend { prependWindowEnd = elapsed() + .seconds(window) }
        let clock = clock
        completionTask = Task { @MainActor [weak self] in
            try? await clock.sleep(for: .seconds(window))
            guard !Task.isCancelled, let self else { return }
            if mode == .hold {
                self.finishHold()
            } else {
                self.applyCompensation()
                self.cancelPreservation()
            }
        }
    }

    func cancelPreservation() {
        let wasPreserving = isPreservingPosition
        let completion = holdCompletion
        holdCompletion = nil
        compensationEpoch += 1
        compensationScheduled = false
        mode = .prepend
        heldRowViewportOffset = nil
        heldRowBaselineHeight = nil
        lastNativeHoldAnchor = nil
        widthChangeAnchor = nil
        preservesEndForWidthChange = false
        hasPrependCapture = false
        hasRestoredMeasuredReader = false
        isRealizingReaderNatively = false
        prependUpdateLink?.isEnabled = false
        prependUpdateLink = nil
        contentSizeObservation = nil
        contentOffsetObservation = nil
        completionTask?.cancel()
        completionTask = nil
        quietReleaseTask?.cancel()
        quietReleaseTask = nil
        contentSizeChangedThisTurn = false
        lastObservedContentHeight = nil
        baselineContentHeight = nil
        baselineOffsetY = nil
        baselinePanTranslationY = nil
        anchor = nil
        prependWindowEnd = nil
        isApplyingCompensation = false
        completion?()
        if wasPreserving { onPreservationEnded?() }
    }

    nonisolated private static func handleObservedContentSizeChange(
        for controller: ChatScrollPositionController?,
        scrollView: UIScrollView
    ) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { [weak controller, weak scrollView] in
                MainActor.assumeIsolated {
                    guard let scrollView else { return }
                    controller?.handleContentSizeChange(scrollView)
                }
            }
            return
        }

        MainActor.assumeIsolated {
            controller?.handleContentSizeChange(scrollView)
        }
    }

    private func handleContentSizeChange(_ scrollView: UIScrollView) {
        // A callback that outlived a detach must not touch the new attachment.
        guard scrollView === self.scrollView else { return }

        contentSizeChangedThisTurn = true
        lastObservedContentHeight = scrollView.contentSize.height
        requestCompensation()
        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated { self?.contentSizeChangedThisTurn = false }
        }
        if mode == .hold { scheduleQuietRelease() }
    }

    nonisolated private static func handleObservedOffsetChange(
        for controller: ChatScrollPositionController?,
        scrollView: UIScrollView,
        deltaY: CGFloat
    ) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { [weak controller, weak scrollView] in
                MainActor.assumeIsolated {
                    guard let scrollView else { return }
                    controller?.handleOffsetChange(scrollView, deltaY: deltaY)
                }
            }
            return
        }

        MainActor.assumeIsolated {
            controller?.handleOffsetChange(scrollView, deltaY: deltaY)
        }
    }

    /// A gesture advances a prepend's baseline rather than dropping late insertion
    /// compensation. In hold mode an offset change
    /// riding on a size change is SwiftUI re-anchoring and is put back; any
    /// other offset change is a deliberate scroll and releases the hold.
    private func handleOffsetChange(_ scrollView: UIScrollView, deltaY: CGFloat) {
        guard !isApplyingCompensation, scrollView === self.scrollView else { return }

        let sizeIsChanging = contentSizeChangedThisTurn
            || scrollView.contentSize.height != lastObservedContentHeight
            || compensationScheduled
        if scrollView.isDragging || scrollView.isTracking || scrollView.isDecelerating {
            if mode == .prepend, let baselineOffsetY {
                let translation = scrollView.panGestureRecognizer.translation(in: scrollView).y
                let fingerMovement = baselinePanTranslationY.map { $0 - translation } ?? 0
                baselinePanTranslationY = translation
                if isCoasting {
                    // Native momentum continues even when the same turn measures rows
                    // and UIKit still reports its drag flag after touch-up.
                    self.baselineOffsetY = baselineOffsetY + deltaY
                    if abs(deltaY) > 0.001 { nativeMotionRevision &+= 1 }
                } else if scrollView.isDragging, abs(fingerMovement) > 0.001 {
                    // Finger movement remains distinct from a structural offset during measurement.
                    self.baselineOffsetY = baselineOffsetY + fingerMovement
                } else if sizeIsChanging { requestCompensation() }
                else { self.baselineOffsetY = baselineOffsetY + deltaY }
            } else {
                cancelPreservation()
            }
        } else if mode == .prepend, sizeIsChanging {
            requestCompensation()
        } else if mode == .hold {
            if sizeIsChanging || widthChangeAnchor != nil || preservesEndForWidthChange {
                requestCompensation()
            } else if let targetY = compensatedOffsetY(in: scrollView),
                      abs(scrollView.contentOffset.y - targetY) > 0.5 {
                cancelPreservation()
            }
        }
    }

    private func compensatedOffsetY(in scrollView: UIScrollView) -> CGFloat? {
        guard let baselineOffsetY else { return nil }
        if preservesEndForWidthChange {
            return endOffsetY(in: scrollView)
        }
        if let widthChangeAnchor, let anchor, !inactiveRowIDs.contains(anchor.rowID),
           let minY = rowMinY[anchor.rowID], let height = rowFrames[anchor.rowID]?.height {
            return Self.compensatedOffsetY(
                baselineOffsetY: minY + height * widthChangeAnchor.fraction
                    - widthChangeAnchor.lineOffset - scrollView.adjustedContentInset.top,
                anchorShift: 0, adjustedInset: scrollView.adjustedContentInset,
                contentSizeHeight: scrollView.contentSize.height, boundsHeight: scrollView.bounds.height)
        }
        if mode == .prepend, hasRestoredMeasuredReader || isRealizingReaderNatively {
            // Bridge until the actual reader is restored, rather than an early background layout.
            guard let anchor, !inactiveRowIDs.contains(anchor.rowID), rowMinY[anchor.rowID] != nil else { return nil }
        }
        if mode == .hold, let anchor,
           inactiveRowIDs.contains(anchor.rowID) || rowMinY[anchor.rowID] == nil { return nil }

        return Self.compensatedOffsetY(
            baselineOffsetY: baselineOffsetY,
            anchorShift: anchorShift(in: scrollView),
            adjustedInset: scrollView.adjustedContentInset,
            contentSizeHeight: scrollView.contentSize.height,
            boundsHeight: scrollView.bounds.height
        )
    }

    /// How far the preserved content moved down since the baseline. The anchor
    /// row's frame says so exactly, whichever side of it the growth happened.
    /// Without one, a prepend falls back to net content growth and a hold
    /// assumes nothing above the reader moved.
    private func anchorShift(in scrollView: UIScrollView) -> CGFloat {
        if let anchor, !inactiveRowIDs.contains(anchor.rowID), let minY = rowMinY[anchor.rowID] {
            return minY - anchor.baselineMinY
        }
        guard mode == .prepend, let baselineContentHeight else { return 0 }
        return scrollView.contentSize.height - baselineContentHeight
    }

    /// A visible prepend must move with its rows before this frame is drawn.
    /// Disclosure holds and detached lazy layouts still coalesce measurements.
    private func requestCompensation() {
        guard baselineOffsetY != nil else { return }
        if mode == .prepend, let scrollView, scrollView.window != nil {
            // Row geometry can arrive before UIKit extends the content bounds.
            // Clamping to the old end would realize an unrelated viewport.
            if let baselineOffsetY, let boundedTarget = compensatedOffsetY(in: scrollView),
               baselineOffsetY + anchorShift(in: scrollView) > boundedTarget + 0.5 {
                return
            }
            applyCompensation()
            return
        }
        if mode == .hold, widthChangeAnchor != nil || preservesEndForWidthChange {
            // A width change reports the anchor's new top before the content size moves, so the reader's offset
            // lands in the same transaction as the re-wrap. A deferred pass commits only after the column move has
            // kept the main thread busy, which left the old offset on screen for several frames.
            applyCompensation()
        }
        guard !compensationScheduled else { return }
        compensationScheduled = true
        compensationEpoch += 1
        let epoch = compensationEpoch
        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.compensationEpoch == epoch, self.compensationScheduled else { return }
                self.scrollView?.layoutIfNeeded()
                guard self.compensationEpoch == epoch else { return }
                self.flushPendingCompensation()
            }
        }
    }

    private func flushPendingCompensation() {
        guard compensationScheduled else { return }
        compensationScheduled = false
        compensationEpoch += 1
        applyCompensation()
    }

    private func applyCompensation() {
        guard let scrollView else { return }
        if mode == .hold, widthChangeAnchor == nil, !preservesEndForWidthChange, let onHoldAnchor {
            guard let anchor, let frame = rowFrames[anchor.rowID] else { return }
            // A layout acknowledgement can precede the expanded frame. Using the
            // collapsed height here would send the newly tall row to its end.
            guard frame.height != heldRowBaselineHeight,
                  let point = nativeAnchorPoint(rowHeight: frame.height, in: scrollView) else { return }
            guard point != lastNativeHoldAnchor else { return }
            lastNativeHoldAnchor = point
            onHoldAnchor(anchor.rowID, point)
            return
        }
        guard let targetY = compensatedOffsetY(in: scrollView) else { return }
        guard abs(scrollView.contentOffset.y - targetY) > 0.5 else {
            if prependUpdateLink == nil { acknowledgeRestoredReader() }
            return
        }
        isApplyingCompensation = true
        var offset = scrollView.contentOffset
        offset.y = targetY
        // The animated API stops native deceleration even with animated: false.
        scrollView.contentOffset = offset
        isApplyingCompensation = false
        if prependUpdateLink == nil { acknowledgeRestoredReader() }
    }

    private func acknowledgeRestoredReader() {
        guard mode == .prepend, let scrollView, let baselineOffsetY, let anchor,
              !inactiveRowIDs.contains(anchor.rowID), rowMinY[anchor.rowID] != nil,
              let target = compensatedOffsetY(in: scrollView),
              abs(baselineOffsetY + anchorShift(in: scrollView) - target) <= 0.5,
              abs(scrollView.contentOffset.y - target) <= 0.5 else { return }
        hasRestoredMeasuredReader = true
    }

    nonisolated static func compensatedOffsetY(
        baselineOffsetY: CGFloat,
        anchorShift: CGFloat,
        adjustedInset: UIEdgeInsets,
        contentSizeHeight: CGFloat,
        boundsHeight: CGFloat
    ) -> CGFloat {
        let minimumY = -adjustedInset.top
        let maximumY = max(
            minimumY,
            contentSizeHeight - boundsHeight + adjustedInset.bottom
        )
        return min(max(baselineOffsetY + anchorShift, minimumY), maximumY)
    }
}

/// Pins a subtree to left-to-right regardless of the surrounding chat layout
/// direction, so code, math, data tables, tool-call bodies, file paths, and
/// images never render mirrored inside an RTL message (issue #259). A fixed
/// `layoutDirection` also isolates the subtree's bidi resolution from the parent
/// paragraph direction.
///
/// An RTL parent still places this view by its own leading edge, on the right.
/// Don't remap the alignment guides for it: flipping them lines siblings up edge
/// to edge, which stretches an RTL reply off both sides of the screen (TAL-2030).
private struct ForcedLeftToRightModifier: ViewModifier {
    func body(content: Content) -> some View {
        content.environment(\.layoutDirection, .leftToRight)
    }
}

extension View {
    func forcedLeftToRight() -> some View {
        modifier(ForcedLeftToRightModifier())
    }
}


@MainActor
final class ChatVerticalScrollAxisGuardView: UIView {
    private weak var guardedScrollView: UIScrollView?
    private var observations: [NSKeyValueObservation] = []

    /// Whether the guarded transcript is laid out right-to-left (#259). Drives
    /// which physical edge the horizontal offset rests against; re-clamps on change.
    var isRightToLeft = false {
        didSet {
            guard oldValue != isRightToLeft else { return }
            clampHorizontalOffset()
        }
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        backgroundColor = .clear
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func didMoveToSuperview() {
        super.didMoveToSuperview()
        guard superview != nil else {
            detach()
            return
        }

        attachToNearestScrollViewIfNeeded()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        attachToNearestScrollViewIfNeeded()
    }

    func attachToNearestScrollViewIfNeeded() {
        guard let scrollView = enclosingScrollView() else { return }

        guard scrollView !== guardedScrollView else {
            clampHorizontalOffset()
            return
        }

        observations.removeAll()
        guardedScrollView = scrollView
        scrollView.alwaysBounceHorizontal = false
        scrollView.showsHorizontalScrollIndicator = false
        scrollView.isDirectionalLockEnabled = true

        observations = [
            scrollView.observe(\.contentOffset, options: [.new]) { [weak self] _, _ in
                Self.clampObservedHorizontalOffset(for: self)
            },
            scrollView.observe(\.bounds, options: [.new]) { [weak self] _, _ in
                Self.clampObservedHorizontalOffset(for: self)
            },
            // Under RTL the pinned rest offset depends on contentSize.width, so a
            // width change (a wide table/streaming code block loading) must re-clamp
            // immediately instead of waiting for the next offset/bounds change (#259).
            scrollView.observe(\.contentSize, options: [.new]) { [weak self] _, _ in
                Self.clampObservedHorizontalOffset(for: self)
            }
        ]

        clampHorizontalOffset()
    }

    func detach() {
        observations.removeAll()
        guardedScrollView = nil
    }

    private func enclosingScrollView() -> UIScrollView? {
        sequence(first: superview, next: { $0?.superview })
            .first { $0 is UIScrollView } as? UIScrollView
    }

    private func clampHorizontalOffset() {
        guard let scrollView = guardedScrollView else { return }

        let pinnedX = Self.pinnedHorizontalOffsetX(
            isRightToLeft: isRightToLeft,
            adjustedInset: scrollView.adjustedContentInset,
            contentSize: scrollView.contentSize,
            boundsSize: scrollView.bounds.size
        )
        guard abs(scrollView.contentOffset.x - pinnedX) > 0.5 else { return }

        var offset = scrollView.contentOffset
        offset.x = pinnedX
        scrollView.contentOffset = offset
    }

    /// The horizontal content offset the transcript should rest at, pinned to the
    /// layout-direction-aware *leading* edge so the vertical-only transcript never
    /// drifts sideways (#130) under either direction (#139/#259).
    ///
    /// LTR leading is the physical left, so it rests at `-left inset` exactly as
    /// before — this branch is byte-for-byte the prior behavior. RTL leading is
    /// the physical right, so it rests at the content's trailing edge
    /// (`contentSize.width + right inset - viewport width`), clamped to never fall
    /// below the LTR minimum. When the transcript has no horizontal overflow and
    /// no horizontal inset — its normal case — both branches resolve to `0`.
    nonisolated private static func pinnedHorizontalOffsetX(
        isRightToLeft: Bool,
        adjustedInset: UIEdgeInsets,
        contentSize: CGSize,
        boundsSize: CGSize
    ) -> CGFloat {
        let leftEdge = -adjustedInset.left
        guard isRightToLeft else { return leftEdge }

        let rightEdge = contentSize.width + adjustedInset.right - boundsSize.width
        return max(leftEdge, rightEdge)
    }

    nonisolated private static func clampObservedHorizontalOffset(for guardView: ChatVerticalScrollAxisGuardView?) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { [weak guardView] in
                MainActor.assumeIsolated {
                    guardView?.clampHorizontalOffset()
                }
            }
            return
        }

        MainActor.assumeIsolated {
            guardView?.clampHorizontalOffset()
        }
    }
}






struct ChatTranscriptSkeletonRowConfiguration: Identifiable {
    enum Role {
        case assistant
        case user
    }

    let id: String
    let role: Role
    let lines: [ChatTranscriptSkeletonLine]

    static let loadingRows: [ChatTranscriptSkeletonRowConfiguration] = [
        ChatTranscriptSkeletonRowConfiguration(
            id: "assistant-intro",
            role: .assistant,
            lines: [
                ChatTranscriptSkeletonLine(id: "a1", text: "Reviewing the latest project context and open tasks.", maxWidth: 320),
                ChatTranscriptSkeletonLine(id: "a2", text: "Checking recent sessions before continuing.", maxWidth: 260)
            ]
        ),
        ChatTranscriptSkeletonRowConfiguration(
            id: "user-question",
            role: .user,
            lines: [
                ChatTranscriptSkeletonLine(id: "u1", text: "Summarize the changes from the last run.", maxWidth: 280)
            ]
        ),
        ChatTranscriptSkeletonRowConfiguration(
            id: "assistant-response",
            role: .assistant,
            lines: [
                ChatTranscriptSkeletonLine(id: "a3", text: "The current branch has focused UI polish in progress.", maxWidth: 330),
                ChatTranscriptSkeletonLine(id: "a4", text: "Validation is queued after the loading states are updated.", maxWidth: 300),
                ChatTranscriptSkeletonLine(id: "a5", text: "No server changes are required for this slice.", maxWidth: 240)
            ]
        ),
        ChatTranscriptSkeletonRowConfiguration(
            id: "user-followup",
            role: .user,
            lines: [
                ChatTranscriptSkeletonLine(id: "u2", text: "Keep the existing empty and error states.", maxWidth: 260)
            ]
        ),
        ChatTranscriptSkeletonRowConfiguration(
            id: "assistant-outro",
            role: .assistant,
            lines: [
                ChatTranscriptSkeletonLine(id: "a6", text: "Using static placeholders that match the transcript rhythm.", maxWidth: 340),
                ChatTranscriptSkeletonLine(id: "a7", text: "Rows are noninteractive while data loads.", maxWidth: 245)
            ]
        )
    ]
}

struct ChatTranscriptSkeletonLine: Identifiable {
    let id: String
    let text: String
    let maxWidth: CGFloat
}

/// TAL-1484: the thin labeled line above the first row the reader has not seen, where the server's
/// `unread_from_message_id` puts it.
struct TranscriptUnreadRule: View {
    var body: some View {
        HStack(spacing: 8) {
            hairline
            Text("New since you left")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .fixedSize()
            hairline
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
        .accessibilityIdentifier("transcript-unread-rule")
    }

    private var hairline: some View {
        Rectangle().fill(Color(.separator)).frame(height: 1).frame(maxWidth: .infinity)
    }
}
