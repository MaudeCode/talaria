# Talaria design system

The shared rulebook for every screen in the Apple app (`app/`) and Talaria Web
(`web/`). Read it before building, changing or reviewing UI on either client.
Component docs that go deeper: `web/DESIGN.md` (tokens, chat transcript,
composer), `web/docs/UIUX-GUIDE.md` (chat hierarchy, context menus, evidence),
`app/docs/ios-26-liquid-glass-navigation.md` (native navigation containers).
Where those documents and this one disagree about a hub, list, settings or
detail page, this document wins; the chat transcript and the composer keep
their own rules (see Exceptions).

The reference implementation is Insights (TAL-1750, TAL-1782):

| Surface | App | Web |
| --- | --- | --- |
| Page with tabs and a plain list | `app/Talaria/Features/Insights/InsightsView.swift` | `web/packages/frontend/src/features/insights/InsightsPage.tsx` |
| Item row with figures | `ProviderQuotaAccountRow.swift`, `ProviderQuotaDetailView.swift` (`ProviderQuotaWindowsView`) | `web/packages/frontend/src/features/insights/ProviderQuotaRows.tsx` |
| Stat grid, charts, share rows | `InsightsStatGrid.swift`, `InsightsDailyChart.swift`, `InsightsActivityCharts.swift`, `ModelBreakdownRow.swift` | `InsightsPage.tsx` (`<dl>` stats, models table), `BarChart.tsx` |
| Detail screen | `ProviderQuotaDetailView.swift` | the Insights tab routes (`routes/_app.insights.tsx`) |
| Settings page | `app/Talaria/Features/Settings/ConversationSettingsViews.swift` | `web/packages/frontend/src/features/settings/ChatSection.tsx` |
| Menu | `app/Talaria/Features/Chat/ChatComposerSelectorSheets.swift` | `web/packages/frontend/src/features/composer/chips.tsx` (`ReasoningChip`) |

A new page starts by copying the structure of the matching row above, not by
inventing a layout. A rule below that names a component means that component,
extended if it lacks something; a second copy of its layout is a review finding.

## 1. Principles

1. **Content on the page, not in boxes.** Rows sit directly on the page
   background, separated by hairlines and spacing. No cards, tiles, bento
   grids, grouped inset backgrounds or bordered panels around content.
2. **Hierarchy by type, not by chrome.** A screen reads through type size,
   weight and colour: one headline figure per item, labels in small muted
   type, everything else body size.
3. **Figures are figures.** Numbers use tabular (monospaced) digits, carry
   their unit or mode word beside them, and have the exact value available
   (tooltip, VoiceOver value or a values list).
4. **One accent, state colours for state.** The accent marks the healthy or
   selected state. Warning, error and success colours appear only when the
   server says so. Nothing is coloured for decoration.
5. **The server decides, the client formats.** Every shown value, level,
   ordering, grouping and classification is a contract field. The client
   formats numbers, dates and units, localises wording, and keeps device-local
   UI state (root `AGENTS.md`, "Server-owned state").
6. **Actions beside their content.** An item's actions live on the item: swipe
   and context menu on the App, a context menu and inline controls on Web.
   Page-level actions live in the toolbar.
7. **No filler.** No subtitles that explain a heading, no introductions to a
   list, no reassurance copy. Status, errors, counts and data are the only
   sub-text.

## 2. Page anatomy

A page is, top to bottom: the title, an optional segmented control or tab
strip, an optional toolbar row, the list body, an optional footnote.
On the Web, `HubPage` gives the header, toolbar and body one horizontal
gutter (`HUB_GUTTER`), so each part starts at the heading's edge; content
inside them adds no horizontal inset of its own.

| Part | App | Web |
| --- | --- | --- |
| Title | `navigationTitle`; `.inline` display on detail screens | `HubPage` `title` (`shell/AppShell.tsx`) |
| Tabs | Segmented `Picker` in `safeAreaInset(edge: .top)` on the system background, identifier `<feature>-tabs`; the tab is device-local `@State`, a deep link selects its tab | `TabStrip` (`ui/TabStrip.tsx`): a `role="tablist"` of `role="tab"` buttons in the `HubPage` toolbar, `aria-selected`, `aria-controls="<feature>-<tab>"`. Underlined text: idle `text-muted`, selected `text-strong` over a 2px accent line, a hairline under the strip, which scrolls sideways when its tabs do not fit. Every tablist renders through it, Kanban pins and the panel tabs included (TAL-2982): `tabProps` adds a tab's own id, title and drag handlers, `renderTab` wraps it in its menus, and the arrow keys, Home and End move focus and selection. The tab is a `?tab=` search param |
| Toolbar | Trailing `ToolbarItem`s: refresh (`RefreshToolbarButton`), then a `Menu` behind `ellipsis.circle` for secondary actions and pickers, then a tinted warning button that opens a popover when the server reports a notice | Selects in `<label className="ml-auto flex items-center gap-2 text-xs text-muted">`, each with an `aria-label`; the primary action is a `Button` at the right of the section heading |
| Body | `List { … }.listStyle(.plain)` on `Color(.systemBackground)`; content that is not a row hides its separator | `<section data-section="<feature>">` containing `h2` + `ul`, or a `<dl>`, or a `<figure>`; the page body scrolls, not the section |
| Background | `Color(.systemBackground)` everywhere, including behind the tabs | `bg-bg` from the shell; no `bg-surface` behind lists |
| Detail | A push into the navigation stack or the split view's detail column (`SectionItem` case), never a sheet for content | A route or search param, never a modal for content; `BackButton` (`ui/Button.tsx`) in the page actions returns to the list |
| Footnote or notice | `.caption` secondary text in its own `Section`, separator hidden | `<p role="status" className="text-xs text-muted">` above the list for a server notice; no footnote yet |

Sheets, popovers, menus and dialogs remain for interactions (pick a value,
confirm, enter text). They do not hold content a user reads for its own sake.

### Sidebar

Both clients have one left sidebar. On the App it is a drawer at compact widths
and a tiled column in landscape. On Web it is `shell/Sidebar.tsx`, on every page:

| State | Web |
| --- | --- |
| Expanded | Default 300px, 180..480 resizable. Brand row, New chat, then `text-sm` rows for Tasks, Kanban, Skills, Memory and Insights in that order, then a `More` disclosure (Discussions, Todos, Decisions, enabled extensions and the dashboard), a Quotas group for up to two pinned provider quota sources (the server's `sidebar_source_ids`, absent when none is pinned or listed), the Chats panel, and a footer with the Settings row and icon-only Feedback and Notifications. Above the footer, when the server has no password and the session can manage it, a `No password` row in the error colour links to Settings › Access; once `auth_disabled_acknowledged` is on it is a warning-coloured icon with a tooltip, and it stays while auth is off. The panel scrolls; everything above it stays put |
| Collapsed | A 64px icon rail, each icon over its caption, in the expanded order: brand, Chat, Tasks, Kanban, Skills, Memory, Insights, then Discussions, Todos, Decisions, extensions and the dashboard, with the no-password warning, Feedback, Alerts and Settings pinned at the bottom. It never collapses to nothing. The panel stays mounted, hidden and out of the tab order, so it keeps its state |
| Toggles | The edge tab and ⌘B write `hermes-webui-sidebar-collapsed`, the one stored choice, which applies on every page, Settings included. No page collapses it by itself |
| Chats heading | A §4 `h3` with the selected project's name as its trailing detail, then the search symbol and one `SessionFilterMenu` trigger at its right, the App's `SessionFilterControls`: source (when CLI sessions exist), projects with New project, the selected project's actions in a submenu, Show archived, Select and Import session. Select opens select mode (`SessionSelectionBar`, the App's `SessionSelectionBar`): rows become checkboxes, and a bar under the heading shows the count and the Select all, Archive, Unarchive (with archived rows shown), Delete and Done icon buttons; each action is one `sessions.bulk` call, and chats the server refuses stay selected. The icon takes the accent state and its `aria-label` says so when a filter differs from its default. It is built from `FilterMenu` (`web/packages/frontend/src/shell/FilterMenu.tsx`), the one filter control every Web page uses, Kanban's toolbar included |
| Search | A `search` symbol on the Chats and Settings title rows opens the field in that row: it grows from the symbol across the row, with an `x` that closes it, on the column's own surface with no box behind it. The title and the symbol hide while it is open; the Chats filter trigger stays visible and usable. The `x`, Escape on an empty field or focus leaving the empty field clear and close it. It is `PanelSearch` (`web/packages/frontend/src/shell/PanelSearch.tsx`), the one component for a panel head's search. Neither rail has a search control |
| Motion | One set of rows morphs between both states, never a crossfade of two layouts: width, padding and row height run together on one 200ms linear clock, icons stay in place, labels and captions trade places, and rows only one state has close to nothing. The chat list holds its width and fades, so it never squeezes. Applies from 641px; reduced motion is instant |
| 641–900px | The rail stays tiled. Its hamburger and ⌘B open the expanded panel over the page with a scrim, without touching the stored choice. Esc, the scrim and choosing a row close it |
| 640px and below | The expanded content in a full-width drawer, no icon strip; the bottom `Tabbar` stays |
| Settings | Swaps the column's content to a Back row and the section list, in place of the brand, New chat, destinations, chat list and footer. Back returns to the last location outside Settings, or `/` after a direct load. The edge tab and ⌘B collapse it by the same stored choice to a rail of Back and the sections, each icon over its caption, with a separator between groups; four captions are short forms (Appear., Notifs, Nav, Keys) because the labels do not fit, and each row's accessible name stays the full label. The section rows are sidebar rows, so they morph like every other page's; the head with its search and the group headers fold away on the rail. Tiled from 641px, expanded at 641–900px; the same content in the drawer at 640px and below. A panel rather than the App's modal, because the page has room and `/settings/$section` deep links stay. The list falls into three groups, each under a `SectionHeader`, in the order and membership the contract's `SETTINGS_SECTION_GROUPS` gives: Interface (this interface's preferences), Profile (the active profile's configuration, the header naming that profile as its detail, a link to that profile's page in Profiles) and Server (what applies to the whole server: Profiles, Spaces, Extensions, Access, System, Logs and About). Profiles, Spaces and Logs are hub pages shown as Server sections: the section heading replaces the page header and carries the page's help and actions, and `/profiles`, `/workspaces` and `/logs` redirect to `/settings/<id>` |
| Surface | One surface on `--rail-bg`, with `--rail-active-*` on the active row in both states and one pair of corner seams against the page. Destinations live in `SIDEBAR_PRIMARY` and `SIDEBAR_MORE` (`shell/nav.ts`); `hidden_tabs` filters them all |

## 3. Lists and rows

| Rule | App | Web |
| --- | --- | --- |
| List | `.listStyle(.plain)`; `SidebarList` (`Features/Shared/SidebarKit.swift`) for section lists that need row-height 0 | `RowList` (`ui/List.tsx`): `<ul className="flex flex-col">` |
| Row insets | `.listRowInsets(EdgeInsets(top: 10, leading: 20, bottom: 10, trailing: 20))`; compact rows 8/20 | `Row` (`ui/List.tsx`): `<li className="flex flex-col gap-4 border-t border-border py-4 first:border-t-0">`; `Row compact`: `border-border-subtle py-2 text-xs` |
| Separator | The list's own hairline; hidden on non-row content | `border-t border-border` between items, `border-border-subtle` inside an item |
| Row header line | `HStack(alignment: .firstTextBaseline, spacing: 8)`: icon 20pt, name `.headline`, chips, `Spacer`, progress or chevron `.footnote.weight(.semibold)` tertiary | `flex flex-wrap items-baseline gap-x-2 gap-y-1`: name `text-sm font-semibold text-text`, chips, status text |
| Row body | `VStack(alignment: .leading, spacing: 12)` of blocks, 14 between repeated items (windows); inside a block `spacing: 6` | `flex flex-col gap-1.5` per block |
| Tappable row | `Button(action:)` with `.buttonStyle(.plain)` and `.contentShape(Rectangle())`; identifier `<entity>-row-<id>` (`provider-quota-row-<id>`) | A plain `li` with `data-<entity>-<thing>="<id>"` (`data-quota-source`); when a Web row opens a detail, the row header is the link |
| Item actions | `.swipeActions(edge: .trailing)` for the destructive or hide action (`.tint(.orange)` for hide), `.contextMenu` with every action | `ContextMenu` (`ui/Menu.tsx`) with every action once a row has any (`web/docs/UIUX-GUIDE.md`, "Context menus"); the visible trigger shows the same items. Insights rows have no Web actions yet |
| Reordering | `.onMove` under an edit mode the toolbar toggles; order is a device setting | Not shipped; when added, a drag handle per row and the order kept per browser through `lib/persisted` |
| Grouping | A second `Section("…")` for items without data ("No quota data"), compact rows | A second `<section data-section="<feature>-unavailable">` with an `h3` header, compact rows |

Settings rows follow §12.

## 4. Section headers

| App | Web |
| --- | --- |
| `Text(title).font(.footnote.weight(.semibold)).foregroundStyle(.secondary).textCase(.uppercase)`, optional trailing detail `.footnote` secondary, optional small `ProgressView`; `.padding(.horizontal, 20).padding(.vertical, 6)`, `listRowInsets(EdgeInsets())`, system background (`PlainSectionHeader` in `Features/Shared/PlainSectionList.swift`; the detail screen and the "No quota data" section retain their default `Section` headers) | `SectionHeader` (`ui/List.tsx`), whose `SECTION_HEADER` is the only definition of the style: `<h3 className="text-sm font-semibold text-strong">` in sentence case, no uppercase or tracking, so it reads above the rows under it; optional trailing `detail` `text-xs font-normal text-muted tabular-nums`, optional `action` at the right (a `ghost` `IconButton`, §12). On a Settings page 30px separate one group from the next header (`SETTINGS_PAGE`). The page section title is `<h2 className="text-base font-semibold text-text">` with the primary action beside it |

The trailing detail is live data (a peak, a count), never an explanation.

## 5. Figures, meters and cells

| Element | App | Web |
| --- | --- | --- |
| Headline figure | `.font(.title2.weight(.semibold).monospacedDigit())`, mode word `.caption` secondary beside it, `.lastTextBaseline` aligned | `text-lg font-semibold tabular-nums text-strong`, mode word `text-xs text-muted`, `items-baseline` |
| Stat grid | `InsightsStatGrid`: `.adaptive(minimum: 140)` columns, title `.caption` secondary, value `.title3.weight(.semibold)` | `<dl className="grid grid-cols-2 sm:grid-cols-4">`, `StatLabel` (`ui/List.tsx`) `dt text-xs uppercase tracking-wider text-muted`, `dd text-lg font-semibold text-strong` with the exact value in `title` |
| Page figures | `SettingsInfoRow` / `SettingsValueRow` for read-only Settings values | `SettingsStats` (`features/settings/SettingsGroup.tsx`), the stat grid for a Settings page: two columns, four once its column is 521px wide; each value a `Figure` with an optional mode word, `tone="warning"` or `"error"` when the server marks it. Every value is a server field the page only formats |
| Row figure | `.title3.weight(.semibold).monospacedDigit()` at the row's trailing edge | `Figure` (`ui/List.tsx`) at the end of a row: one headline figure and its mode word ("21% left"), the classes of the headline figure above |
| Metric cell | `ProviderQuotaMetricCell(title:value:)` (`Models/ProviderQuotaForecastView.swift`): title `.caption2` secondary, value `.caption.weight(.semibold).monospacedDigit()`, padding 8/6, `.secondary.opacity(0.1)` fill, radius 9, one accessibility element "title, value" | `MetricCell` (`ui/List.tsx`): `rounded-md bg-hover px-2 py-1.5`, label `text-[11px] text-muted`, value `text-xs font-semibold tabular-nums text-text` |
| Meter | `ProgressRailView(percent:markerPercent:tint:height:)` (`Models/ProgressRailView.swift`): height 3 default, 8 for a window, 4 for a share; track `.secondary.opacity(0.18)`; marker 1.5pt primary | `QuotaMeter` (`features/insights/QuotaMeter.tsx`): `<div role="meter" aria-valuemin aria-valuemax aria-valuenow aria-label>` `relative h-2 overflow-hidden rounded-full bg-border`, fill `h-full rounded-full` + level class, marker `absolute inset-y-0 w-px bg-text` |
| Meter tint | The server level through `ProviderQuotaWidgetPalette.arcColor` (healthy accent, warning orange, critical red, user-overridable); stale and unavailable orange | `LEVEL_FILL`: `healthy bg-accent`, `warning bg-warning`, `critical bg-error`, `stale`/`unavailable bg-muted` |
| Forecast line | Reset label left (`.caption` secondary), forecast `Label` right tinted `ProviderQuotaForecastOutcome.tint` (safe green, warning orange) | Reset left, forecast right, `text-warning` only when warning, `data-forecast` |
| Share rail | `ModelBreakdownRow`: `ProgressRailView(height: 4)` under the row | `QuotaMeter thin` (`METER_RAIL_THIN`): 4px tall and 84px wide at the end of a row, beside its figure |

Metric cells are the one filled shape inside a list. They hold a label and a
figure, never prose, never an action, and never nest.

## 6. Charts

Both clients follow the same chart contract (the `dataviz` rules):

- One hue (the accent); a selected bar keeps it and the others dim to 35%.
  The App daily Tokens bar stacks input and output in two tones of it, with a
  legend; cache reads are part of input, so they stay out of the stack.
- A baseline, a y-max label, x labels thinned to a readable count, a light
  grid (0.5pt lines on the App, one mid line on Web).
- A direct readout: the App daily chart reads the pressed day's every figure
  (input, output, cache reads, sessions, cost), Web reads a bar on hover.
- Every point reachable: a "Values" disclosure (App daily), the chart's
  accessibility value (App activity), a toggled table twin (Web).
- One accessibility element per chart with a summary: count, peak and when.
  App charts also hand VoiceOver an `AXChartDescriptor` (`InsightsChartAccessibility`)
  with each bar as a data point, for the chart detail and Audio Graph.

| App | Web |
| --- | --- |
| Swift Charts `BarMark` with `clipShape(RoundedRectangle(cornerRadius: 2))`, `InsightsChartAxis` grid and trailing y axis, heights 170 (daily) and 120 (activity), metric `Picker` segmented above the daily chart, `DisclosureGroup("Values")` below it | `BarChart` (`features/insights/BarChart.tsx`): `<figure>` with `figcaption`, `controls` slot for a `Select`, `role="img"` summary, `sr-only` table twin |

## 7. Chips, badges and status marks

| Element | App | Web |
| --- | --- | --- |
| Plan or kind chip | `.caption2.weight(.medium)` secondary in a row, `.caption.weight(.medium)` in a detail header, padding 7/3, `Capsule().fill(Color(.tertiarySystemFill))` | `Badge tone="border-border text-muted"`, outside Settings, Profiles, Spaces, Logs and Connectors; there the word leads the row's second line instead |
| Active or selected mark | `checkmark.circle.fill` `.caption.weight(.semibold)` green with an accessibility label in a row; a `Label` with the same icon in a detail header | `Mark` (`ui/Badge.tsx`): a 13px check and one or two words in `text-accent-text`, no border, no fill; without words, the bare check on a control whose `aria-pressed` already names the choice (a theme tile, a skin row) |
| Status text | `.footnote` secondary beside a 7pt dot (green available, orange stale, red failed); retry notes `.caption` orange | `StatusDot` (`ui/Badge.tsx`): a 7px dot (`ok`, `warning`, `error`, `idle`, `changed`) and its words in `text-xs text-muted`; the dot alone takes the state colour. Words truncate to one line; `wrap` keeps words that must be read whole (what an extension can access) on more lines. Green text is never a state (`success-text` rule). `Dot` is the dot alone, before words that keep their own colour. The System update timeline is not `StatusDot`: its nodes are its own 11px ring marks on an accent or neutral path line, and its newest node's status line takes the node's colour (`accent-text` for an update, `warning` for a warning or failed check); leave both as they are (TAL-2182) |
| Update progress (Updating sheet) | `UpdatingSheet` (`UpdateNotificationsSheet.swift`, TAL-2842): a header row with the record's title, `from → to · elapsed` secondary and its own Close icon (never the navigation toolbar, so the Duo outer status column stays clear), then one vertical path of 22pt ring nodes, one `UpdatingStepRow` for every state: done is a filled accent node with a check and the step's duration trailing; active is a turning accent arc (still under Reduce Motion, orange with an orange label while a restart waits) with its `detail` in primary type, a `ProgressRailView` and a collapsed Output disclosure (monospaced, no box: §1.1); pending is a hollow secondary ring and label; failed is a red node and red label with `failure_summary` and one `StateDot` row per `failure_reasons` entry. Restart waits are `kindChip` chips led by an accent `StateDot`. The header clock reads "0:42"; reconnecting reads "Server offline, reconnecting · try N". Close and the server actions are `RoundIconGlyph`s (36pt filled circle, 44pt target): Close grey, `primary` accent, `destructive` red, `default` grey, each named and `.help`-ed by its label. A finished update shows an 84pt green check, product and version, "Updated in …" and "Closing…" before it closes itself | `UpdatingDialog` (`features/notifications/UpdatingDialog.tsx`): the title with `from → to · elapsed` (tabular digits) as the dialog's description, and one ghost `IconButton` at the header's right: Hide (`minimize-2`, "Hide (keeps running)") while the server says the update runs (`active` with `dialog_close: none`), which closes this tab's dialog while the record goes on in Notifications; Restart later (`clock-3`) or Close (`x`) when `dialog_close` allows it. Then one vertical timeline of 22px nodes joined by a 2px line (accent below a done step, `border` otherwise): done a filled accent disc with a check, active a turning accent arc (warning while a restart waits, still under reduced motion), pending a hollow `border2` ring with a muted label, failed an error disc with "!" and an error label. Each step's duration sits at the right in tabular digits; the active step carries its `detail`, a 4px `METER_RAIL_SLIM` progress bar, restart waits as `Badge` chips led by an accent `Dot`, and the collapsed Output disclosure. Server actions are `IconButton`s in a trailing footer, variant from the action's `style`, named and tooltipped by its label (Restart now `rotate-cw`, Reload `refresh-cw`, any other `arrow-right`). A succeeded update shows an 84px green disc with a check, product and version, "Updated in …", and "Closing…" when the server closes it (`dialog_close: auto`, after 2.5 s) |
| Second line | `.footnote` secondary under the name | `text-xs text-muted`, one truncated line with the full text in `title`; a state leads it as a `StatusDot`. No `text-[11px]` and no coloured state text without a dot in Settings, Profiles, Spaces, Logs and Connectors |
| Freshness | "Updated 3 min ago" `.caption2` secondary, clamped so a future timestamp reads as now | `As of … · Last checked …` `text-xs text-muted`, `text-warning` when stale |

Chips carry one or two words. A chip never carries a sentence or a number
that belongs in a figure.
A chip never squeezes a row's name: in a row narrower than 641px the chip
text moves to the start of the description line (`SkillRow`).

## 8. States

| State | App | Web |
| --- | --- | --- |
| Loading | A small `ProgressView` in the section header or toolbar; existing rows stay | `LoadingState` (`compact` when a heading is already on screen); existing rows stay |
| Refreshing | `ProgressView().controlSize(.small)` in the row header of the item being refreshed | The section's refresh `Button` is disabled and reads "Refreshing…" |
| Empty | A `ContentUnavailableView` or one caption row with the server's reason | `EmptyState` with the server's reason; inside a Settings group `EmptyState compact`, one muted line with no frame and an optional trailing `action` |
| Error | `ContentUnavailableView` with the server's message and "Try Again" when nothing loaded; a tinted toolbar button with a popover when rows exist | `ErrorState` with `onRetry`, or with an alert's own wording and actions as `children`; an alert that asks for nothing is plain text with its `role`; never a blank pane |
| Unavailable items | Grouped below the data rows under a header, one line each: name and reason | The `-unavailable` section with compact rows |

`EmptyState` and `ErrorState` keep their dashed or alert frame because they
ask for an action. No other state wears a frame; `EmptyState compact` has none.


## 9. Copy

- Headings are nouns ("Quotas", "Reset schedule"); buttons are verbs ("Refresh
  quotas", "Reorder Accounts"); toggles are the thing they control.
- No explanatory sub-text under a heading, switch or row. Web puts an
  explanation in a `HelpTip` (`ui/Field.tsx`); the App puts it in the docs or
  a Settings section's "?" help (§12).
- Status copy fits one line at 390pt width. Shorten before wrapping.
- Figures keep their unit or mode word in the locale's form: "25% used",
  "0.62×", "25%/hr", "2d 12h". Formatters are shared: `i18n/units.ts` on Web,
  `insightsFormattedPercent`, `insightsCompactNumber` and `formatTokens` in
  TalariaKit on the App.
- The server's wording for a reason, notice or detail is shown as sent.
- Every string is localised (`m.*` Paraglide messages on Web, `String(localized:)`
  on the App).

## 10. Accessibility and test hooks

| Rule | App | Web |
| --- | --- | --- |
| Identifiers | `<feature>-<thing>` for page regions (`insights-tabs`, `insights-daily-chart`), `<entity>-section`, `<entity>-row-<id>` and `<entity>-<thing>-<id>` for item regions (`provider-quota-row-<id>`, `provider-quota-windows-<id>`) | `data-section="<feature>"` on the section, `data-<entity>-<thing>="<id>"` on items (`data-quota-source`, `data-quota-window`), `data-<state>` attributes for levels and outcomes (`data-level`, `data-forecast`, `data-metric`), `data-testid` only for grids and tables |
| Rows | `.accessibilityElement(children: .contain)` with a hint naming the destination for a multi-block row; `.combine` for a one-line row | Semantic markup (`ul/li`, `dl`, `table` with `caption`, `figure`) |
| Figures | Combined labels "title, value"; percent read with its mode word | The meter's `aria-label` carries label, percent and mode |
| Charts | One element with label and value summary; a values list for every point | `role="img"` summary and the table twin |
| Dynamic Type | System text styles only; `lineLimit` relaxes at accessibility sizes; cell values use `minimumScaleFactor(0.8)`; rail heights are fixed points | The token scale (`--text-xs/sm/md`); a bracket size only where no token exists (11px cell labels, 13px state text, 20px hub title) |
| Motion | Countdowns move on a shared `TimelineView(.everyMinute)`; reorder animates with `withAnimation` | Shimmer and pulse respect `prefers-reduced-motion` |
| Time and locale | `Date.FormatStyle(locale:timeZone:)` from the `\.locale` and `\.timeZone` environment so tests pin UTC and `en_US` (the daily chart's axis and values still use bare `.dateTime`, see §15) | `Intl` with the viewer's locale from `useLocale` |

## 11. Where things go

Decide an item's home before building it:

| Rule | Reason |
| --- | --- |
| A top-level destination is content the user works in: Chat, Tasks, Kanban, Skills, Memory, Insights, Discussions, Todos, Decisions. Configuration, credentials and diagnostics are Settings sections | The sidebar lists places to work; setup and diagnostics are visited rarely and belong together |
| Settings sections are grouped by scope, and the grouping is a contract (`SETTINGS_SECTION_GROUPS` in `web/packages/contracts/src/settings-sections.ts`): **Interface** is how Talaria looks and behaves (the server's `settings.json` or the browser); **Profile** is read from or written to the active profile's home (its `config.yaml`, `.env`, or a per-profile setting); **Server** applies to every profile on the server | The group says what a change affects before the user makes it, and both clients read the same grouping |
| A setting has exactly one home. The same control never appears on two pages | Two copies drift apart and leave the user unsure which one wins |
| A group is titled for what its rows control ("Theme", "When a reply finishes", "Voice on this device"); where a setting is stored is its `scope` in `settingsIndex.ts` | The approved Settings designs (TAL-2146) group by subject; storage follows the §11 section group |
| A per-chat composer control whose default is configurable has that default in Settings (Chat when it is an interface setting, the Profile group when it is profile configuration), never only in the composer | The composer changes one chat; the default needs a home that outlasts it |
| A new setting goes in an existing group of an existing section. A new group needs at least two rows. A new section needs at least five rows that fit no existing section, and is added to `SettingsSectionSchema` with its group | Small groups and sections fragment Settings into pages that hold one switch |
| A group holds at most eight rows; a longer one is split by what the rows affect. A drawing of one component's switches (the composer's controls, the sidebar's items) counts as one row. `settingsLimits.test.ts` enforces this limit and the page limit below over Web's `SETTINGS_INDEX` | A long group hides the row the user came for |
| A page over about 20 rows moves its rarely changed rows to a named sub-page (`settings/<section>/<page>`) behind a `SettingLink` row that counts them; the sub-page has the back link and title of a provider's own page | A long page buries the settings people change behind the ones they never touch |
| A set of show/hide switches for one visible component (the composer's controls, the sidebar's items) is edited on a drawing of that component, each part a `PreviewToggle` (`features/settings/PreviewToggle.tsx`) with `aria-pressed`, which owns the hidden style | The user sees what each switch hides instead of picturing a control from its name |

The App adds a fourth group, **This iPhone**, for App-only settings: servers,
Live Activities and widgets, Siri and Shortcuts, data and storage, and about.
`about` describes the installed app and is the one shared section id in this
group. A setting stored on the device sits in a group whose section help says
so.

The App's Screen switch sits in Server › System with the capability it controls.
The Feedback on Screenshot switch sits in the same page's Feedback section,
beside Send Feedback. Both switches store their preferences on this device.

The Assistant voice group (engine, API key, voice and model) sits in Interface ›
Speech on both clients, beside the dictation and listening settings it pairs
with, though it writes the profile's `config.yaml` and `.env` (TAL-2854,
TAL-2859).

## 12. Settings and forms

On Web, a Settings page is the section heading (`SettingsSection`) and a column of
`SettingsGroup`s (`SETTINGS_PAGE`); every row is inside a group. Pages import their rows from
`web/packages/frontend/src/features/settings/SettingsRows.tsx` (or, for a page
that reads no server setting, `SettingsGroup.tsx`) and write no layout classes.
The content column is 640px wide at most, so a label stays near its control;
Logs keeps the wider column its lines need.

On the App, a page is `SettingsCategoryPage` on `SidebarList`, with no
`SettingsCard` or `Form`. The Settings root alone has a large leading title; its pages keep the
inline title beside the back button. Shared rows live in
`app/Talaria/Features/Settings/Settings*Row.swift`.

App Settings titles, group headers and labels are sentence case, as on Web; only
proper nouns such as Talaria, Hermes Agent, iCloud, iOS, Siri and Live Activities
keep their capitals (`SettingsNavigationTests`).

| Need | App | Web |
| --- | --- | --- |
| A titled group of rows | `SidebarSectionHeader`; with an explanation, `SettingsSectionHeader` and its "?" help (`settingsSectionHelp`) | `SettingsGroup` (title is a noun; optional live `detail`, optional `action`) |
| On or off, server setting | `SettingsToggleRow` | `SettingToggle` |
| One of two to four values with short labels | `SettingsPickerRow` | `SettingSegmented` (`ui/Segmented.tsx`: a `radiogroup`, one Tab stop, arrow keys move the selection, the selected option filled; it moves under its label when the column is too narrow for both); a browser-stored choice is a `Segmented` in a `SettingRow`. An option may be drawn (`display`, "Aa" at a font size) with its words as its name |
| One of a few named values | `SettingsPickerRow` | `SettingSelect` |
| An integer in a range | `SettingsStepperRow` | `SettingNumber` |
| Free text or a list of lines | `SettingsTextFieldRow` | `SettingText` (the only row with a Save button, shown while the draft differs); a rarely edited list is closed behind its count (`summary`, TAL-2143) and opens in place |
| A control stored in this browser | For device storage, the matching shared row: `SettingsToggleRow`, `SettingsPickerRow`, `SettingsStepperRow`, `SettingsTextFieldRow`, `SettingsSliderRow` or `SettingsColorRow` | `SettingRow` wrapping the control |
| A row whose control is a button | `SettingsButton` (destructive role on the button, never a tinted row); `style: .bare` draws only the glyph (or the words, when they carry what a glyph cannot, such as the version "Install 1.18.0" installs) and `.prominent` a white glyph on an accent circle, for a row's or group header's own icon actions | `SettingAction` (danger styling on the button, never on the row) |
| A row that opens a page or dialog | `SettingsItemRow` | `SettingLink` (external pages open in a new tab; a sub-page row names its row count in `detail`) |
| A Settings root row | `SettingsItemRow` led by `SettingsIconTile` (a 17pt primary glyph on a 30pt `tertiarySystemFill` square at the default text size, radius 8, the same frame for every glyph, scaled with Dynamic Type) with one trailing state where it says something: its `value` in secondary type (the theme, the default model, a count) or a `SettingsStatusPill` chip ("Off" orange, "Update" accent after a dot). Server-owned states come from `GET /api/settings/overview`; the account row is the avatar, the user's name and "<server> · <profile>" | The Settings sidebar's section rows |
| Settings at regular width (the unfolded Duo, iPad) | `SettingsNavigation`: the root list in a 270pt leading column beside the open page, its selected row on a grey `secondarySystemFill` (the app sidebar keeps the accent), the first category open on arrival; compact width pushes pages over the list. Only the Settings modal splits; the app keeps its one sidebar | The Settings sidebar beside the page |
| Installed versions | `SystemComponentRow` (`SystemVersionRows.swift`, TAL-2847): one `SettingsItemRow` per component led by its `SettingsIconTile` (the Talaria mark for Talaria Web, Lucide's bot for Hermes Agent, as Web's `UpdatePath` draws them), the version and the server's state on the second line ("0.0.1 · 0.0.2 available" in the accent, a warning in orange), then What's new (`sparkles`, opening the server's summary under the row), Update (`arrow.down` on an accent circle) or a green "Up to date" chip. The group's header line is a status dot, "Connected · checked …" and the bare Check icon; the Updates group under it carries its `?` help | `SettingsStats` figures |
| Read-only values (keyboard shortcuts) | `SettingsInfoRow` / `SettingsValueRow` | `SettingValue` rows with an `icon` in one `SettingValues` list; keys as `Keys` (`ui/Keys.tsx`) keycaps, the modifier ⌘ on Apple platforms and Ctrl elsewhere |
| A continuous value | `SettingsSliderRow` | `Slider` in a `SettingRow`, with its value shown in tabular digits |
| A visual choice (theme) | `SettingsPickerRow`; a colour uses `SettingsColorRow` | Preview tiles, the selected one with the accent border and a bare `Mark`; these tiles are the only bordered shapes on a Settings page |
| One of many named looks (skins) | `SettingsItemRow` for each choice, with its selected mark | Rows in a column grid (three columns from 601px, two below): colour dots, name, a bare `Mark` on the selected one |
| A list of things with their own actions (providers, plugins, profiles) | `SettingsItemRow` | `RowList` and `Row` (`ui/List.tsx`) with a `ContextMenu`, per §3 |
| More than twelve list items | `.searchable` on the page, except the Settings root (next row) | One filter input above the list; the filter is device-local state |
| Search every setting (the Settings root) | A `magnifyingglass` button ("Search settings") on the root page only, placed by `SearchToolbarItem`, the sidebar search's placement: the bottom bar at compact width (the right-edge vertical bar on the iPhone Duo), top trailing at regular width. It opens `SettingsPickerSearchField` above the list, focused, and hides while the field is open; the field's close control clears and closes it. Settings opens with it closed; open state and query are device-local | The sidebar "Search" row: `PanelSearch` on the Settings title row |
| A provider or profile in a row or header | `SettingsItemRow` with its leading content | `Monogram` (`ui/Monogram.tsx`): its first letter on a 30px square (24px `sm`) on `bg-hover` |
| The one choice a page is about (the main model) | `SettingsItemRow` for the selected model | `SettingHeadline`: the provider's `Monogram`, the name in `text-xl font-semibold text-strong`, a muted second line, and its change action (a `default` `IconButton`) at the right |
| Many items that share one setting (task models) | `SettingsItemRow` for each item and its choice | A two-column `<table>` (Insights' model table): one line per item, the name led by a `Dot` (`changed` accent when set apart from its default, else `idle`), the value right-aligned and truncating first; the item's button in the first cell carries `aria-expanded` and its editor opens in the table row under it |

On the App, a status uses `SettingsStatusRow`: one chip word, and its one next step as an `action`, a
`SettingsButton` icon with the step as its accessible name (Notifications' Push notifications row:
Allow notifications, Open iOS Settings, Retry). Explanations go in the section's
"?" help through `SettingsSectionHeader` and `settingsSectionHelp`, never under
a row. `SettingsFootnote` is for status, errors and live data only. Modal editors
(`*Sheet`, `*EditorView`, `AddServerView`) may use a form layout; pages may not.
Every server write is optimistic with rollback.

Web rows follow these rules:

- A label names the thing controlled (§9).
- An explanation goes in `hint`, which renders a `HelpTip`, never as text
  under the row. A row's state (a permission, a subscription) is its
  `detail`, the one-line second line, led by a `StatusDot` (§7).
- A row may take an `icon` (a lucide component), drawn 18px in `text-muted`
  before its label; every kit row accepts it.
- A sub-option that applies only while the row above is on is a `SettingToggle`
  with `indent` directly under that row: no icon, its label under the row's
  label, disabled while the row above is off (TAL-2159).
- Every write is optimistic with rollback through `useSettingField`; no page
  has a page-level Save.
- A row the server did not send a field for is not rendered.
- An owner-only control is disabled for others through the existing
  `can_manage_server` gate.
- No `<h2>` to `<h6>`, no raw `FieldRow` and no card container on a Settings
  page.
- Every Web row has one entry in
  `web/packages/frontend/src/features/settings/settingsIndex.ts` (its control
  id, label and group message functions, and storage scope), which the
  sidebar search lists. `settingsIndex.test.tsx` fails when a row has no entry,
  or when its scope does not match the section's §11 group.

### Buttons are symbols

In Settings, Profiles, Spaces, Logs and Connectors a button shows a lucide
symbol and no words. Words stay only on a dialog's confirm and cancel buttons,
inside a `DialogFooter` (`ui/Dialog.tsx`), and inside segmented controls. The
`word-button` UI rule fails on any other `<Button>` there.

| Variant | Web (`IconButton`, `ui/Button.tsx`) | Use |
| --- | --- | --- |
| `default` | 32px square, hairline border | A row's or form's action |
| `primary` | Accent fill | The one main action of a page, in its header |
| `ghost` | No border, muted | Header and group-header actions, row menus |
| `danger` | No border, error colour | Remove, delete, uninstall, disconnect |

Every icon button has an `aria-label` and the shared `Tooltip` with the same
words, and grows to a 44px target under a coarse pointer. A row's actions use
`RowActionButtons` (`ui/RowActionsMenu.tsx`) over the same `RowAction` list
its `RowContextMenu` shows with words. A link that looks like one (Open,
Authorize) uses `iconButtonClass` inside the `Tooltip`. The action's words are
its accessible name and tooltip; its symbol comes from this table, and an
action not in it gets a row here in the same change:

| Action | Icon | Action | Icon |
| --- | --- | --- | --- |
| Add, new, register | `plus` | Refresh, check now, retry | `refresh-cw` |
| Update, update all, apply an update | `circle-arrow-up` | Install, import, download a file | `download` |
| Edit, change, replace, choose | `pencil` | Remove, delete, uninstall | `trash-2` |
| Save, set, submit, approve | `check` | Copy | `copy` |
| Settings of an item | `settings-2` | More actions | `ellipsis` |
| Open | `arrow-up-right` | Set key | `key-round` |
| Sign in, authorize | `log-in` | Set up | `wrench` |
| Use this profile | `arrow-left-right` | Restart | `rotate-cw` |
| Stop, shut down | `power` | Reset, restore the default | `rotate-ccw` |
| Play, preview | `play` | Back, previous page | `chevron-left` |
| Sign out, log out | `log-out` | Clear, unset, cancel an inline form or a running job | `x` |
| Set as default | `circle-check` | Search | `search` |
| Browse the catalog | `store` | Details | `info` |
| First page | `chevrons-left` | Next page | `chevron-right` |
| Connect | `plug` | Disconnect | `unplug` |
| Continue | `arrow-right` | Skip | `skip-forward` |
| Summarize | `sparkles` | Attach | `paperclip` |
| Show more | `chevron-down` | Show less | `chevron-up` |
| Stop playing | `square` | Close a docked panel | `x` |
| Collapse a docked panel to its header | `chevron-down` | Expand a collapsed panel | `chevron-up` |
| Show raw, show formatted (a tool row's raw view) | `braces` | Take photo | `camera` |
| View a code block as a picture (`svg`) | `eye` | Back up | `archive` |
| Hide a running job's dialog (it keeps running) | `minimize-2` | Restart later | `clock-3` |

## 13. Menus


Menus are interaction surfaces (§14); every Web menu is built with `Menu` from
`web/packages/frontend/src/ui/Menu.tsx`.

| Rule | App | Web |
| --- | --- | --- |
| Row style | System `Menu` / `UIMenu` for a short choose-one list | `MENU_ROW`; choices use `MenuChoiceItem` and `MenuChoiceCheckbox` |
| First row | An inline title naming what the menu sets | A `MenuGroupLabel` naming what the menu sets |
| Choose one | Applies on tap and closes the menu or dismisses the sheet | `MenuChoiceItem` in a `MenuRadioGroup`; selecting applies at once and closes |
| Choose several | Toggle rows that apply at once, with no Save; the sheet stays open | `MenuChoiceCheckbox`; toggling applies at once and the menu stays open |
| Selected mark | System checkmark (`state: .on`); in a sheet, `checkmark.circle.fill` in the accent colour | A trailing check from the shared row; colour alone never carries the state |
| Unavailable option | Listed and disabled, with the server's reason in secondary text | Disabled, with the server's reason in muted text at the right |
| Grouping | System sections by a server field | `MenuGroup` with a `MenuGroupLabel`, by a server field |
| Long lists | Settings value pickers with long or searchable lists push a page with the system back button (Default Profile, Default Model, Auxiliary Models); composer and in-flow pickers keep the titled sheet | A pinned search header above twelve items |
| Destructive item | Last, separated from choices, with the destructive role | Last, after a `MenuSeparator`, in `text-error` |
| Never in a menu | A form, a Save button or an explanatory footer | A form, a Save button, a native checkbox or radio, explanatory sub-text |
| Composer menus | `ChatComposerSelectorSheets.swift` for the model and effort sheet; a titled sheet for long or searchable choices | `ComposerMenu` (`features/composer/chips.tsx`): open upward at one width; at 640px and below span the composer's width |

Settings model pickers share `SettingsModelPickerPage`. Its provider headers use `SettingsSection`'s header slot
with `SidebarSectionHeader` and `SidebarDisclosureChevron`; sections start open and remember explicit collapses.
Search and provider filters temporarily reveal matching sections without changing those saved choices. The search
field's trailing slot holds the filter menu. `SettingsPickerRow` and `SettingsToggleRow` use their native menu mode
there. Model rows use direct star and Hide/Unhide icon buttons, separate from selection, with no row overflow menu.
The long-press menu can expose both actions. Favorites and visibility are profile
fields from the server, with optimistic preference writes and rollback.

## 14. Exceptions

| Surface | Rule | Owner |
| --- | --- | --- |
| App server log tail | The tail owns a horizontally and vertically scrolling, selectable text area pinned to its end; Settings controls remain in the page list | `app/Talaria/Features/Settings/LogsSettingsView.swift` |
| Chat transcript (bubbles, tool and thinking rows, worklog) | Keeps its conversation hierarchy | `web/DESIGN.md`, `web/docs/UIUX-GUIDE.md`; the App mirrors Web's transcript |
| Composer | The one floating card | `web/docs/UIUX-GUIDE.md`, "Composer and controls" |
| Kanban | Cards stay because it is a board; their chrome (type, chips, spacing, colours) follows this document | TAL-1769 |
| Dialogs, menus, popovers, sheets | Interaction surfaces, not content containers. Web motion comes only from `ui/popupMotion.ts`: every Base UI popup and backdrop uses its shared classes, opens slower than it closes, takes clicks from the first frame, and only fades under reduced motion | Platform defaults |
| Talk mode (App) | A full-screen voice surface with no page anatomy: title and subtitle, the state ring (`TalkModeRingView`), the state word and live caption, then Show chat, Mute and End as icon buttons (End red; Mute filled while the microphone is off, a reply still playing included). Show chat shrinks it to `TalkModeStrip` in the composer's place. `TalkModeLayout` places every part per window: where the Duo shows its vertical bar the three controls are its `.bottomBar` items, and on an unfolded Duo the groups sit either side of the hinge, never across it. Text uses system text styles, except the caption, which keeps the mock's 22pt on a 1.3 line height scaled relative to `title2`. Opening fades and rises 48pt, closing fades; under Reduce Motion it only fades and the ring holds still | TAL-1474 (`TalkModeFullScreen.swift`) |
| App Settings root icons | Each row's glyph sits on a 30pt `tertiarySystemFill` tile (`SettingsIconTile`), so every icon has one frame; the tile marks the row, it holds no content | TAL-2845 |
| Widgets and Live Activities | System layouts with the shared meter and palette | `app/Talaria/Models/ProviderQuotaWidget*.swift` |
| Talk mode | A voice surface over the chat, defined by the TAL-2855 mocks: the Talk button takes the send button's place in an empty composer; the strip replaces the composer row's contents (Full screen, a five-bar meter, the words, Mute, End) above the composer's settings row; the full-screen view covers the whole window with the ring's group and the words' group stacked in a window taller than wide and side by side in a wider one, each in its own viewport segment on a dual screen, and Show chat, Mute and End as the bottom row. Every colour is a theme token: Listening in `--strong`, Thinking and Speaking in `--accent`, End in `--error`. The ring and the meter follow the audio level; under reduced motion they hold one still pose per state | Web `TalkButton`, `TalkStrip`, `TalkFullScreen` and `TalkRing` (`features/voice/TalkMode.tsx`, `theme/components/talk.css`) |
| Paged dialogs (What's New) | Four items a page, every page the height of the tallest. One centred line between the items and the primary action holds a `chevron-left` arrow, one dot per page (an indicator, never a control, the current one in the accent) and a `chevron-right` arrow; an arrow at either end stays focusable but does nothing. The primary action keeps its label, turns the page and closes on the last page. A one-line muted text skip action under it closes the dialog from every earlier page; the last page keeps its space empty | App `WhatsNewSheet`; Web `WhatsNewDialog` (`features/whats-new/WhatsNew.tsx`) |

## 15. Known deviations

The rules win; these spots still differ and are owned.
`web/packages/frontend/scripts/ui-rules-baseline.json` is the machine-readable
list of the Web violations that remain. `app/ci/ui-rules-baseline.json` is the
machine-readable list for the App.

| Deviation | Owner |
| --- | --- |
| The App detail screen and the "No quota data" section use default `Section` headers instead of the uppercase header | TAL-1765 |
| The App daily chart formats dates with bare `.dateTime`, not the environment locale and zone | TAL-1765 |
| Stale and unavailable meters are orange on the App (palette default) and muted on Web | Decide with TAL-1533 (server-owned presentation state) |
| Web Settings pages not yet on the kit (§12) | TAL-2077 (Providers), TAL-2079 (Notifications, Speech), TAL-2082 (Plugins) |
| The App Toolsets sheet holds a draft behind Save instead of applying toggle rows at once (§13) | TAL-2121 |
| The App agent mode menu does not show the selected mode or hide a single choice (§13) | TAL-2122 |
| Explanatory footers remain outside App Settings (§9, §13) | TAL-2123 |

## 16. Checklist for a UI change

1. Decide the item's home with §11 before building.
2. Find the Insights row or section that shows the same kind of thing and
   start from its structure and components.
3. No new container: if the design needs a box, it needs a section header or a
   metric cell instead.
4. Build Web Settings rows only from `SettingsRows.tsx` or `SettingsGroup.tsx`
   and menus only from `ui/Menu.tsx`.
5. Every value shown is a contract field; every colour is a server level.
6. Headline figure, label, unit; tabular digits; exact value reachable.
7. Actions on the item (swipe, context menu) and in the toolbar; nothing waits
   for the server to reflect a choice (root `AGENTS.md`, "Optimistic writes").
8. Identifiers and `data-*` hooks follow the naming above; a hosted test or
   component test reads them.
9. Screenshots at phone width (390pt) and desktop in the PR; status copy on
   one line.
10. For a Web change, run `npm run lint -w packages/frontend` from `web/` (it
    ends with the UI rules check) and attach the demo tour's screenshots
    (`web/TESTING.md`) of each touched page at desktop and 390px, at the five
    iPhone Duo viewports (outer portrait 382×580, outer landscape 594×368,
    inner portrait 669×867, inner landscape 951×585, inner split 385×571),
    and in the light theme at desktop and 390px.
11. For an App change, run `node scripts/check-ui-rules.mjs --config app/ci/ui-rules.json`
    from the repository root.
12. For an App change, inspect and attach the [screen gallery](../app/docs/visual-references.md#screen-gallery)
    screenshots of each touched page: phone light and dark, accessibility5,
    Duo outer and inner. From `app/`, run
    `TALARIA_TEST_SCREENSHOTS=1 scripts/test-ios TalariaTests/ScreenGalleryHostedTests`.
13. For an App change that moves between screens, displays, sizes or chats,
    check the frames in between against §17.

## 17. Transitions (App)

A transition is judged by every frame it draws, not only the settled one. A
settled screenshot or accessibility value can be right while a frame on the way
shows the wrong route, drops focus, doubles a title or clips a line. Apply this
section while designing and building an App change that moves between screens,
displays, sizes or chats, and check it before review.

Before building, write down for each touched transition which state belongs to
the **window** (the open chat or section, sidebar presentation, display and
posture), the **conversation** (transcript, reading position, draft and
attachments, title) and the **transient view** (focus, text selection, an
in-flight gesture, an open menu or sheet); which of it the transition may
change; and which intermediate frame would be wrong.

### Invariants

1. **Known route, unresolved content.** Once the destination is known (a linked,
   restored or tapped chat), every frame shows that destination's title and
   chrome, with one loading presentation (§8) for content not yet read. No frame
   shows the New Chat root, another chat or the empty-conversation prompt.
2. **Genuine empty, not first load.** An empty state or the "Send a message to
   start the conversation" prompt appears only after the server confirmed
   empty. A first load never shows empty and then rows.
3. **Editing survives.** A transition that keeps the conversation keeps its
   draft, caret, selection and editor focus; a raised keyboard stays raised.
4. **Reader anchor, or bottom-follow.** A reader scrolled up stays on the same
   row; only a reader at the bottom follows new content.
5. **One title and toolbar owner.** Each pane shows one title and one set of bar
   items in every frame: never two titles, the previous chat's title over new
   rows, or a bar item that grows and shrinks back.
6. **Interrupted gestures continue.** A sidebar, drawer or sheet grabbed
   mid-animation moves from where it is on screen; a cancelled gesture returns
   to the prior state unchanged; controls the gesture reveals show during it.
7. **A full line at the active text size.** At the active Dynamic Type size,
   accessibility sizes included, every frame shows at least one full line of
   draft and row text; nothing clips mid-glyph while sizes change.

### Cases

Check the rows the change touches. The owner tests prevent regressions; the
recording is the visual check. A ticket in the last column is an open gap.

| Case | Start | Action | Pass, in every frame |
| --- | --- | --- | --- |
| Cold linked launch | App not running; fixture with `--ui-test-open-session` | Launch | The linked chat's title and one loading presentation, then its rows; no New Chat root or empty prompt (1, 2) |
| Foreground return | Chat open, transcript scrolled up, sidebar column as the user left it | Background, then return | Same chat, row, column choice and draft; no loading or empty frame (1, 3, 4) |
| Duo outer → inner, inner → outer | Duo closed, chat open, multi-line draft focused with text selected, transcript scrolled up | `app/scripts/duo-pose <udid> open`, then `closed` | The other panel shows the same chat, draft, selection, keyboard and row; one title; no frame of the other layout's chrome (3, 4, 5) |
| Rotation | iPhone portrait at an accessibility text size, draft focused, transcript scrolled up | Rotate to landscape and back | Keyboard stays up, caret and draft kept, a full draft line visible, same row (3, 4, 7) |
| Chat A → B → A | Chat A scrolled to a middle row with a draft | Open B from the sidebar, then A | B's title, rows and composer arrive together; back on A, the same row and draft (1, 3, 4, 5) |
| Sidebar interruption and cancel | Chat open, sidebar closed, on the iPhone and the Duo cover | Drag from the edge and release back; open it and grab it mid-animation | The sidebar follows the finger from its current position with its toolbar showing; one chat title; cancel leaves the chat, draft and focus unchanged (3, 5, 6) |
| Settings push and return | Chat open with a draft | Cog, a category, Back, Close | Each page has one title and Back; Close shows the same chat, row and draft with no other root in between (1, 3, 5) |

| Case | Owner tests | Open gaps |
| --- | --- | --- |
| Cold linked launch | `SessionListHostedTests.testColdLinkedLaunchShowsTheLinkedChatLoadingUntilItsRowsArrive` (per committed frame), `testDeepLinkedChatKeepsNavigationStackAndToolbarMountedOnPhone` and `…OnPad`, `testRelaunchShowsTheLastChatsBeforeTheServerAnswers` | |
| Foreground return | `ChatHostedTests.testForegroundReturnRealizesZeroUnchangedTranscriptRows`, `SessionListHostedTests.testForegroundReturnPreservesTheSettledColumnChoice` | |
| Duo outer ↔ inner | `ChatHostedTests.testBookFoldMovesComposerAndUnfoldingRetainsItsEditorAndDraft`, `DuoFoldHostedTests` | TAL-2565 |
| Rotation | TalariaKit `ComposerCardSizingTests`, `SessionListHostedTests.testResizingAnOpenOverlayIntoTilingConsumesDrawerIntentAndRotationCollapsesTheColumn` | TAL-2569 |
| Chat A → B → A | TalariaKit `ChatDraftStoreTests`, `SessionListHostedTests.testDeepLinkedChatKeepsNavigationStackAndToolbarMountedOnPhone` and `…OnPad` (per committed frame), `DuoFoldHostedTests.testRevisitingAChatBesideTheListReopensTheReadersRow` and `testRevisitingAChatFromTheDrawerReopensTheReadersRow` (per committed frame) | |
| Sidebar interruption and cancel | `SidebarEdgePanGestureTests`, `SessionListHostedTests.testAnOpeningDragDrawsTheSettledSidebarToolbarBeforeRelease` and `testACancelledOpeningDragLeavesTheDrawerClosedWithoutTakingFocus`, TalariaKit `SessionNavigationStateTests.testSidebarGestureLeavesEdgeSwipeToAStackThatCanPop` | TAL-2567 |
| Settings push and return | `SessionListHostedTests.testSidebarSectionIsARootAndSettingsIsAModalOverIt`, TalariaKit `SessionNavigationStateTests.testSettingsRoutingLeavesTheUnderlyingRootAndPagesUnchanged` | |

### Checking a transition

The T3 Device panel is the visual check. [Record a screen transition](../app/DEVELOPMENT.md#record-a-screen-transition)
leases the fixture build and records it.

1. Capture the start and end states with `device_screenshot`, and record the
   action between them.
2. Compare every intermediate frame with both against the case's Pass. The
   contact sheet samples frames and can miss one: around a cell that changes
   unexpectedly, or anything that looks like a flash, scrub the raw movie.
3. Read route and focus from `snapshot -i` before and after (the visible title,
   the focused field, the selected text), not from the picture alone.
4. On the Duo, record each panel's dimensions (`xcrun simctl io <udid>
   enumerate`) beside the frames it drew. Report an unverified hinge angle
   separately from the panel handoff; `app/scripts/duo-pose` fails when it cannot
   verify both.
5. Attach the movie, sheet and screenshots to the PR or ticket, never to git,
   and list each case checked with its result.

A frame that fails a Pass is a defect in the change. Prevention lives in the
owner test for that state: extend it. This adds no simulator CI and no
physical-device check; App validation routing is unchanged.
