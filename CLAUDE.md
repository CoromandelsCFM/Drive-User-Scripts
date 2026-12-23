# Notes for Claude

Userscripts for the Drive scheduling web app (`https://cfm.drive.software`). **This repo is public**: never commit captured API data, client/advertiser names, staff names, session ids or screenshots. The user does all git commits — don't commit or push.

## Debug workflow

1. Launch a separate Edge profile with remote debugging (the user logs in once; the profile keeps the login):
   ```powershell
   Start-Process "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" -ArgumentList '--remote-debugging-port=9222',"--user-data-dir=$env:USERPROFILE\.edge-debug-profile",'--no-first-run','https://cfm.drive.software/'
   ```
   Check it's up: `http://127.0.0.1:9222/json/version`. No Node on this machine; use Python 3 + `websocket-client` (installed).
2. `python tools/cdp_monitor.py` (run in background) logs clicks, hash navigations and API calls to `tools/captures/` (git-ignored). Use it while the user demonstrates what they mean.
3. `python tools/cdp_eval.py snippet.js [tab-filter]` runs JS in the page. Put snippets in `scratch/` (git-ignored).
4. Testing a script change: re-evaluating the userscript in an already-patched tab stacks multiple MutationObservers and old patches fight new ones. Reload the tab (`Page.reload` over CDP), then evaluate the script once. Background tabs don't render the virtualised tables (`visibilityState === 'hidden'`); bring the tab forward with `Target.activateTarget` briefly and tell the user first.

## How Drive's front end works

- Drive's own modules (e.g. `@js-joda/core` for its `LocalDate`s) load through its AMD loader: `window.require(['@js-joda/core'], j => ...)` (async; the sync form throws).
- Dialogs render under `ux-dialog`. A dialog's VM can be reached from a bound child element: `el.au.controller.boundProperties[i].binding.source.bindingContext`.

- **Aurelia 1** app. Any custom element's view-model: `el.au.controller.viewModel`. Repeated `<tr>` rows have no VM; map rows to data by index (they render in the same order as the array).
- **Redux-style store** on VMs as `vm._store` (`getState`, `dispatch`, `subscribe`). VMs subscribe in `attached()` and call `sync()` on every store change, which reads `vm._selector.*`.
- **Selectors are reselect v5**: each has `.dependencies` (the real array the selector reads, so swapping an element re-routes it), `.resultFunc`, `.clearCache()`. Selector instances are shared singletons between components.
- Hash routes: selector `#/ad-logs`, a log `#/ad-logs/YYYYMMDD-<stationId>/ad-log`.
- API: `POST /api/query/ad-logs/search {date, branchIds}`, `POST /api/query/ad-logs/load {date, stationId}` → `{spots[], adBreaks[], adLog}`; `GET /api/query/reference-data` (staff incl. voices, stations `{id, code, description}`, inventory types…). Plain `fetch` from the page works (cookie auth, no token needed).
- **Ad clock (log template) per day**: not in the ad log load. `POST /api/query/adclock/usage` (read-only; used by the Replace Ad Clocks screen). Body `{date, brandId, stationId, mondays…sundays: true}` for one day (stationId null = all stations) or `{startDate, endDate, branchId, adClockId, brandId, stationId, mondays…sundays}` for a range. Returns `[{date, stationId, branchId, brandId, networkClock: {id, code, description}, breakOutClock: {…} | null, rescheduleRequestedDateTime}]`. Some days (e.g. Sundays) have a break-out clock as well.
- Shell tabs (`shell-tabs a[href^="#/ad-logs/"]`) hold the ad log header; `href` gives date + station id. While a log tab is open, navigating to `#/ad-logs` bounces back to it, so test the selector in a separate browser tab.

### Ad log screen pieces

| Element | Notes |
|---|---|
| `.title span.small` | Tab header text `CFM - 03 Dec 2026` (text node edited in place). |
| `table.drv-table` with `th[data-key="date"]` | Ad log selector; date cell is `td > span.center-align`. |
| `ad-log-warnings` | Left warnings panel. VM: `warning` ({id, description}), `adBreaks`, `sync()`. Selector `vm._selector.adBreaks` deps: `[0] adLogId, [1] getAdBreaksMap (raw breaks with inventoryTypeCodes), [2] scheduleSpots, [3] merged warnings, [4] warning-filter map`. Warning ids: 1 All, 2 Empty (under), 3 Clashes, 4 Outside Time, 5 Over Allocated, 6 Missing Audio, 7 Outside Line Type. |
| `ad-log-break-summary` | One row in the warnings panel (`adBreak.*Status` strings). |
| `ad-log-placed-spots` | Main log. One `<tbody>` per break: first `<tr>` holds `ad-log-break`, then `tr.ad-log-placed-spot-row` per spot. |
| `ad-log-break` | VM `adBreak`: `breakTime, codes` (inventory types, e.g. `"STD, PROMO, TRB"`), `spots[]` (spotId, mainVoiceCode, …), `underBookedStatus`, `overBookedStatus`, `clashStatus`, `placedOutsideStatus`, `outsideLineTypeStatus`, `audioStatus`. |

Per-break warnings come from two `buildWarnings` selectors (saved log, and drag-preview "spot intention"), merged by the warnings selector at `deps[3]`. Each item: `adBreakTime, underBookedSeconds, overBookedSeconds, overBookedCount, placedOutsideSpotIds, outsideLineTypeSpotIds, advertiserClashSpotIds, contentClashSpotIds, voiceClashSpotIds, audioSpotIds`. Both the warnings panel and the main log (via `extractAdBreaks`) read them, which is why the TRB-VOICE filter wraps them in the selector graph rather than post-processing one view. Their `dependencies[1]` is the spot list (has `mainVoiceId`).

Drive's CSS colour vars: `--drv-under-booked-color` orange, `--drv-over-booked-color` red, `--drv-lightskyblue` (audio), `--drv-clash-color` yellow. Drive's spot-row warning rules are `.ad-log-placed-spot-row:not(.dragging).warning-*` (specificity 0,3,0); keep our tints below that so Drive's highlights win.

## Decisions the user has made

- Under/over/clash warnings only apply to breaks whose inventory type list **contains** `STD` (mixed types like `STD, PROMO, TRB` count).
- Warnings list: show all STD breaks (even with no warnings); hide non-STD breaks unless they have missing audio, and then show only the audio badge.
- Missing audio always flags, on any break type.
- Voice clashes where the voice is `TRB-VOICE` are not clashes (matched by code via reference-data staff, not id).
- Main log colouring goes on the **spot rows**, not the break header. Green = STD break with no warnings; orange/red = STD under/over; missing audio = only the affected spot, light blue. Clash/outside-time breaks get no tint (Drive highlights those spots itself).
- Script renamed from "Drive header weekday" to "Drive Helper" (file `drive-helper.user.js`). Keep `@name`/`@namespace` unchanged from now on so installs update in place (userscript managers key scripts on name + namespace).
- Ad clock shown in both places: on a second, smaller line under the date in the tab header (inline it overflowed the tab) and as a "Clock" column after Date in the selector. Code shown, description in the hover tooltip; break-out clock appended as `NETWORK + BREAKOUT`. Cached 5 min per date.

- New Audio dialog (`#/audio/browse` → NEW AUDIO): VM has `_addAudioCommand`, `preview`, `changed(evt, delta)`, `endDateChanged(LocalDate)` (also sets killDate = end + `killDateDelay`, default 10). Reducer opens with start/end null. We prefill start = today, end = today + 1 year only when both are blank, and length = 30s via `lengthChanged(Duration)` (regenerates the storage reference, e.g. `1406_30`) only when length is 0 - and only after `preview.code` is set, because `attached()` asynchronously fetches the code and generates its own storage reference; calling earlier races it.
- Auto-approve media: wraps `StoreMediaCommand.prototype.execute` (module `drive-creative/dist/features/_shared/store-media-command`, loaded via AMD `require`). Success = `storeMedia.completed` dispatched (the command swallows errors), detected via a per-call `Object.create` view of the store, not by patching the shared store. Then runs `new ApproveMediaCommand(store, http).execute(audioId)` (`POST /api/scheduling/audio/approve {audioId}`). Limited to `#/audio/...`; the Producer board also uses StoreMediaCommand and is deliberately excluded (pending the user's call).

- Hide TRB checkbox on Contracts (`#/contracts/browse`, after "Include Finished Contracts") and Clients (`#/clients/`, after "Include Inactive"). TRB = code starts with `T_` (both screens). Filters `drv-grid`'s `dataInternal` in a wrapped `dataChanged()` (shared grid prototype, gated on grid element ids `contract-browse-grid` / `client-browse-grid`); Drive's store and search are untouched. State in `localStorage` per grid (`cfm-hide-trb-<gridId>`). Drive's searches return at most 200 rows (the API ignores every paging param tried), so while ticked the search also excludes TRB on the server: contracts search runs once per non-TRB sales channel (TRB contracts = sales channel `TRB`; `salesChannelId`) via wrapped `performSearch`, results merged; clients search gets `branchId` (TRB clients have null branch; only when reference data has exactly one branch) via wrapped `getQuery`. A filter the user picked under Advanced wins. Toggling re-runs the screen's search (`doSearch()` / `executeSearch()`).

- "Approve TRB Rates" button on Contracts, next to NEW CONTRACT (both moved into a `.cfm-btn-row` flex div, since the search bar is a 3-column grid). Rate approvals only (debtor / charge line left for a person); current contracts only (no finished, proposals or cancelled). Finds them with `contracts/search` + `includeRateViolation: true`, filtered to `T_` + `hasRateViolation`. Native `confirm()` listing them first, then sequential `POST /api/contract-approvals/approve {contractId, approveDebtorViolation: false, approveRateViolation: true, approveChargeLineViolation: false}` (what Drive's header SAVE sends), progress on the button and in a fixed `.cfm-progress` panel (bar, "n of N", current contract, failures; becomes the summary with a Close button), then re-runs the list search. Approval state per contract: `GET /api/query/contractapprovals/bycontractid?contractId=` → `{debtorViolation, rateViolation, oversellViolation, chargeLineViolation: {requiresApproval, approvedAtDateTime, approver}}`.

- Ad log previous/next day arrows: two `section-nav-icon-route-link` icon buttons (Drive's search-icon element, margin zeroed) in a `.cfm-day-arrows` box right after `section-nav > shell-tabs`, only on `#/ad-logs/YYYYMMDD-<station>/<route>`. They **replace** the current tab: check `ad-logs/search` for that day + station (no log → "No log for …" note for 2.5s; navigating to a missing day opens an empty log screen), set `location.hash` to the new log (that's all the selector's own `adLog()` does; the log screen sends `record-opened` itself), wait for the new tab to be active, then close the old one via the section VM's `close(tabId)` (VM = shell-tabs' binding context; `tabs[] {id: "20261221-1_ad-log", url, active}`; `close` takes the **id string**, it throws on the tab object). Never close the log that's on screen: Drive throws in a sync.

- Export check: STD breaks at :20, :30, :45 past the hour need ≥ 45s of spots (3 × 15s or 30s + 15s). If any has spots but < 45s, EXPORT is blocked with Drive's confirmation dialog listing them (plain wording: "underfilled and needs to be fixed"; the user found the 3 × 15s / 30s + 15s explanation confusing, keep it out of the popup). A small link in the dialog footer, "I know what I'm doing, do it anyway!", closes the dialog via OK and runs the original export (user's call; it replaced the earlier hard block). Empty breaks are allowed. Other breaks/minutes are ignored. Wraps the ad log footer VM's `export()` (VM = binding context of `#ad-log-workspace-footer` EXPORT button, has `_exportAdLogCommand`, `_adLogId` like `20261221-1`). Checks the saved log from `ad-logs/load` (spot `scheduleTime` = break `breakTime`, `length` in seconds). If the check can't run, export is blocked too. Dialog: AMD module `drive-common/features/confirmation-dialog/actions` → `store.dispatch(actions.openDialog({title, message, confirmLabel: 'OK', buttons: 'Confirm'}))`; message is `white-space: pre-wrap`.

- Underfilled breaks in the warnings panel (same rule as the export check, shared `MIN_BREAK_SECONDS` / `MIN_BREAK_MINUTES` / `needsMinimum`): row tinted red (`data-cfm-underfilled` on `ad-log-break-summary`) plus a red "30s" badge (borrows Drive's `under-booked-status` shape). Computed live from the warnings VM's selector deps (`[1]` raw breaks, `[2]` spots; times are js-joda `LocalTime`, `String()` → `"14:30"`), so it follows unsaved edits; the export check uses the saved log. Dropdown gets an "Underfilled" option appended to `vm.warningOptions`. Drive parses warning ids with its own enum (`Warning.parse`), so it never reaches the store: our wrapped `warningSelected` keeps a per-log flag, selects "All" in Drive, and `filterBreaks` narrows to underfilled; patched `sync` sets `vm.warning` back to our option so the select shows it.

- "ADLIBs Did Air" button on Reconcile (`#/ad-logs/YYYYMMDD-<station>/recon`, footer `#recon-workspace-footer`, before RELOAD). ADLIBs always just need "Did Air", and the scheduled time is the best available (user's call), so it does all of them after one native `confirm()`. ADLIB = spot `timezoneCode === 'ADLIB'` with a `scheduleTime` and no `airedTime`, from a fresh `POST /api/query/ad-logs/recon {date, stationId}` → `{adFreeDays, reconStatus, spots[]}`. Each: `POST /api/scheduling/recon/did-air {spotId, airedTime: "HH:mm:ss"}`. Other unaired spots (promos, TOH, TRB) are left for a person. Drive's `DidAirCommand` isn't used because a failed call leaves the screen's busy count stuck; instead we dispatch its `didAirCommand.completed({adLogId, spotId, delta: {airedTime: LocalTime, airedStatus}})` (AMD `drive-scheduling/dist/features/ad-logs/recon/workspace/actions`) per saved spot. Don't re-query the list right after saving: the read side lags and returns the old statuses. Never click Drive's RELOAD to refresh: it makes the server re-import the aired times (`/api/scheduling/recon/reload`).

## Untested


- Approve TRB Rates against the real endpoint: tested with the approve call faked (21 found, correct bodies, failure reporting); the real call matches what the user's own manual approvals sent.

- Over-filled (red) tint: no over-filled break existed in the test log.
