// ==UserScript==
// @name         Drive Helper
// @namespace    cfm
// @version      1.11
// @description  Drive tweaks: weekdays on dates, ad clock names, STD-only fill/clash warnings, TRB-VOICE clash exception, break/spot colouring, New Audio date/length defaults, auto-approve uploaded media, Hide TRB filter on Contracts/Clients, Approve TRB Rates button, ADLIBs Did Air button on Reconcile, previous/next day arrows on ad logs, underfilled STD breaks (red, filter, block export)
// @match        https://cfm.drive.software/*
// @grant        none
// ==/UserScript==

(function () {
  const RE = /^(\s*)(\d{2} [A-Z][a-z]{2} \d{4})(\s*)$/; // only bare dates, so already-prefixed ones are skipped

  // Prefix a weekday onto a text node holding a bare "03 Dec 2026" date.
  // Edits the node in place so the app's data binding keeps working when the date changes.
  const addWeekday = t => {
    const m = t && t.nodeType === 3 && t.data.match(RE);
    if (!m) return;
    const d = new Date(m[2]);
    if (isNaN(d)) return;
    t.data = m[1] + d.toLocaleDateString('en-NZ', { weekday: 'short' }) + ' ' + m[2] + m[3];
  };

  // Ad log tab headers: "CFM - 03 Dec 2026"
  const fixHeaders = () => {
    for (const el of document.querySelectorAll('.title span.small')) addWeekday(el.firstChild);
  };

  // Log selector: Date column of the ad logs table
  const fixSelector = () => {
    for (const table of document.querySelectorAll('table.drv-table')) {
      const ths = [...table.querySelectorAll('thead th')];
      const col = ths.findIndex(th => th.dataset.key === 'date');
      if (col < 0) continue;
      for (const tr of table.tBodies[0]?.rows || []) {
        const span = tr.cells[col]?.querySelector('span');
        if (span) addWeekday(span.firstChild);
      }
    }
  };

  // ---- Warnings: clashes / over-allocated / empty (under-booked) only count on STD breaks ----
  const WARN = { empty: 2, clashes: 3, overAllocated: 5 };
  const isStd = codes => String(codes || '').split(',').some(c => c.trim() === 'STD');
  const cache = new WeakMap(); // selector output -> { [mode]: filtered output }, so we hand back stable arrays

  // ---- Underfilled breaks: STD breaks at :20, :30 and :45 need at least 45s of spots ----
  // (3 x 15s, or 30s + 15s). A break with some spots but less than that is "underfilled": shown red in
  // the warnings panel, listed by the "Underfilled" dropdown option, and blocks EXPORT. Empty breaks
  // don't count (no break plays).
  const MIN_BREAK_SECONDS = 45;
  const MIN_BREAK_MINUTES = [20, 30, 45];
  const needsMinimum = (breakTime, codes) =>
    isStd(codes) && MIN_BREAK_MINUTES.includes(+String(breakTime).split(':')[1]);

  // From the warnings panel's own selector inputs (live, so it follows edits before they're saved):
  // deps[1] raw breaks per log (inventoryTypeCodes), deps[2] scheduled spots (scheduleTime, length).
  // Break/spot times are js-joda LocalTimes; String() gives "14:30". Returns Map breakTime -> seconds.
  const underfilledMemo = new WeakMap(); // raw breaks array -> { spots, map }
  const underfilledBreaks = vm => {
    const state = vm._store.getState();
    const deps = vm._selector.adBreaks.dependencies;
    const breaks = (deps[1](state) || {})[vm._adLogId] || [];
    const spots = deps[2](state) || [];
    const hit = underfilledMemo.get(breaks);
    if (hit && hit.spots === spots) return hit.map;
    const seconds = new Map();
    for (const s of spots) if (s.scheduleTime) seconds.set(String(s.scheduleTime), (seconds.get(String(s.scheduleTime)) || 0) + (+s.length || 0));
    const map = new Map();
    for (const b of breaks) {
      const t = String(b.breakTime), total = seconds.get(t) || 0;
      if (needsMinimum(t, b.inventoryTypeCodes) && total > 0 && total < MIN_BREAK_SECONDS) map.set(t, total);
    }
    underfilledMemo.set(breaks, { spots, map });
    return map;
  };

  // Extra dropdown option. Drive parses warning ids with its own enum, so this one never goes into the
  // store: picking it selects "All" in Drive and we narrow the list ourselves (per open log).
  const UNDERFILLED = { id: 'cfm-underfilled', description: 'Underfilled' };
  const underfilledOn = new Set(); // adLogIds with "Underfilled" picked

  const filterBreaks = vm => {
    const list = vm.adBreaks;
    if (!Array.isArray(list)) return list;
    const onlyUnder = underfilledOn.has(vm._adLogId);
    const under = onlyUnder ? underfilledBreaks(vm) : null;
    const mode = onlyUnder ? `u:${[...under.keys()]}` : 'all';
    const entry = cache.get(list) || {};
    if (entry[mode]) return entry[mode];
    const state = vm._store.getState();
    const breaksMap = vm._selector.adBreaks.dependencies[1](state) || {};
    const std = new Map((breaksMap[vm._adLogId] || []).map(b => [String(b.breakTime), isStd(b.inventoryTypeCodes)]));
    const wid = vm.warning && vm.warning.id;
    const out = list
      .map(b => {
        if (std.get(String(b.breakTime)) !== false) return b; // STD breaks: shown as Drive shows them
        // Non-STD breaks: only listed when missing audio, and only that badge shown
        return b.audioStatus ? { ...b, underBookedStatus: '', overBookedStatus: '', clashStatus: '',
                                 placedOutsideStatus: '', outsideLineTypeStatus: '' } : null;
      })
      .filter(b => b && (onlyUnder ? under.has(String(b.breakTime))
                 : wid === WARN.empty ? b.underBookedStatus
                 : wid === WARN.clashes ? b.clashStatus
                 : wid === WARN.overAllocated ? b.overBookedStatus
                 : true));
    entry[mode] = out;
    cache.set(list, entry);
    return out;
  };

  // ---- Clashes: spots voiced by TRB-VOICE never count as voice clashes ----
  // Drive builds per-break warnings in two shared "buildWarnings" selectors (saved log + drag preview).
  // Every view (warning list, break badges, spot rows) reads them, so we swap in filtered versions
  // wherever they are referenced in the selector graph.
  const IGNORE_VOICE_CODES = ['TRB-VOICE'];
  const isBuildWarnings = s => typeof s === 'function' && /buildWarnings/.test(String(s.resultFunc || ''));

  const wrapWarnings = orig => {
    const memo = new WeakMap();
    const wrapped = function (state) {
      const list = orig.apply(this, arguments);
      if (!Array.isArray(list)) return list;
      if (memo.has(list)) return memo.get(list);
      const staff = state?.['drive-controls/reference-data']?.staff || {};
      const ignore = new Set(Object.values(staff).filter(v => IGNORE_VOICE_CODES.includes(v?.code)).map(v => v.id));
      const spots = orig.dependencies?.[1]?.apply(this, arguments) || [];
      const voiceOf = new Map(spots.map(s => [s.spotId, s.mainVoiceId]));
      const out = ignore.size ? list.map(w => {
        if (!w.voiceClashSpotIds?.length) return w;
        let ids = w.voiceClashSpotIds.filter(id => !ignore.has(voiceOf.get(id)));
        if (ids.length < 2) ids = [];
        return ids.length === w.voiceClashSpotIds.length ? w : { ...w, voiceClashSpotIds: ids };
      }) : list;
      memo.set(list, out);
      return out;
    };
    wrapped.__cfmWrapped = true;
    return wrapped;
  };

  const wrappers = new Map(); // original selector -> wrapper (one wrapper each, shared by all parents)
  const patchSelectorGraph = roots => {
    let changed = false;
    const seen = new Set();
    const visit = sel => {
      if (!sel || seen.has(sel) || !Array.isArray(sel.dependencies)) return;
      seen.add(sel);
      sel.dependencies.forEach((dep, i) => {
        if (!dep || dep.__cfmWrapped) return;
        if (isBuildWarnings(dep)) {
          if (!wrappers.has(dep)) wrappers.set(dep, wrapWarnings(dep));
          sel.dependencies[i] = wrappers.get(dep);
          changed = true;
        } else visit(dep);
      });
    };
    roots.forEach(visit);
    if (changed) seen.forEach(s => s.clearCache?.()); // force recompute with the filtered warnings
    return changed;
  };

  const patchClashes = () => {
    const vms = ['ad-log-warnings', 'ad-log-placed-spots']
      .map(t => document.querySelector(t)?.au?.controller?.viewModel).filter(Boolean);
    const roots = vms.flatMap(vm => Object.values(vm._selector || {}).filter(f => typeof f === 'function'));
    if (patchSelectorGraph(roots)) vms.forEach(vm => vm.sync?.());
  };

  const patchWarnings = () => {
    const vm = document.querySelector('ad-log-warnings')?.au?.controller?.viewModel;
    if (!vm || typeof vm.sync !== 'function') return;
    const proto = Object.getPrototypeOf(vm);
    if (proto.__cfmStdOnly) return;
    proto.__cfmStdOnly = true;
    const orig = proto.sync;
    proto.sync = function () {
      orig.apply(this, arguments);
      try {
        if (Array.isArray(this.warningOptions) && !this.warningOptions.some(o => o.id === UNDERFILLED.id)) {
          this.warningOptions = [...this.warningOptions, UNDERFILLED];
        }
        if (underfilledOn.has(this._adLogId)) this.warning = UNDERFILLED; // Drive's store says "All"
        this.adBreaks = filterBreaks(this);
      } catch (e) { console.warn('[Drive userscript] warning filter failed', e); }
    };
    const origSelected = proto.warningSelected;
    proto.warningSelected = function (option) {
      if (option?.id === UNDERFILLED.id) {
        underfilledOn.add(this._adLogId);
        origSelected.call(this, this.warningOptions.find(o => o.id === 1) || { id: 1 }); // "All" in Drive
      } else {
        underfilledOn.delete(this._adLogId);
        origSelected.apply(this, arguments);
      }
      this.sync();
    };
    vm.sync(); // re-run for the instance already on screen
  };

  // Red highlight + "30s" badge on underfilled breaks in the warnings panel. Rows are reused as the
  // list changes, so the mark is set or cleared on every pass.
  const underStyle = document.createElement('style');
  underStyle.textContent = `
    ad-log-warnings ad-log-break-summary[data-cfm-underfilled] > div { background: #f3c4c4; }
    /* beats Drive's "ad-log-break-summary > div span.under-booked-status" (0,1,3), whose shape we borrow */
    ad-log-warnings ad-log-break-summary > div span.under-booked-status.cfm-underfilled-badge {
      background: var(--drv-over-booked-color, #d32f2f); color: #fff; }
  `;
  document.head.appendChild(underStyle);

  const markUnderfilled = () => {
    const w = document.querySelector('ad-log-warnings');
    const vm = w?.au?.controller?.viewModel;
    if (!vm?._selector?.adBreaks) return;
    let under;
    try { under = underfilledBreaks(vm); } catch { return; }
    for (const el of w.querySelectorAll('ad-log-break-summary')) {
      const t = el.au?.controller?.viewModel?.adBreak?.breakTime;
      const sec = t != null ? under.get(String(t)) : undefined;
      const row = el.firstElementChild;
      let badge = row?.querySelector(':scope > .cfm-underfilled-badge');
      if (sec == null) {
        if ('cfmUnderfilled' in el.dataset) delete el.dataset.cfmUnderfilled;
        badge?.remove();
        continue;
      }
      if (!('cfmUnderfilled' in el.dataset)) el.dataset.cfmUnderfilled = '';
      if (!row) continue;
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'under-booked-status cfm-underfilled-badge'; // Drive's badge shape, our colour
        row.firstElementChild ? row.firstElementChild.after(badge) : row.appendChild(badge);
      }
      const text = `${sec}s`, title = `Underfilled: ${sec}s of spots, needs at least ${MIN_BREAK_SECONDS}s. Export is blocked.`;
      if (badge.textContent !== text) badge.textContent = text;
      if (badge.title !== title) badge.title = title;
    }
  };

  // ---- Main log: tint each break's spot rows by the break's state ----
  // Each break is its own <tbody> (header row + spot rows); the state goes on the tbody.
  // Spots missing audio get their own light blue (the rule after the tints, same specificity, so it wins).
  // Drive's per-spot highlights (clash, outside time, search hit, hover, dragging) are more specific,
  // so they still show over all of these.
  const style = document.createElement('style');
  style.textContent = `
    tbody[data-cfm-state="ok"]    > tr.ad-log-placed-spot-row { background: #d6f0c2; }
    tbody[data-cfm-state="under"] > tr.ad-log-placed-spot-row { background: #fddfbf; } /* light under-booked orange */
    tbody[data-cfm-state="over"]  > tr.ad-log-placed-spot-row { background: #f3c4c4; } /* light over-booked red */
    tbody > tr.ad-log-placed-spot-row[data-cfm-audio]         { background: #cfebfd; } /* light lightskyblue */
  `;
  document.head.appendChild(style);

  // Over/under and "perfect" are only judged on STD breaks. Missing audio is marked per spot, not here.
  const breakState = b => {
    if (!isStd(b.codes)) return '';
    if (b.overBookedStatus) return 'over';
    if (b.underBookedStatus) return 'under';
    if (b.clashStatus || b.placedOutsideStatus || b.outsideLineTypeStatus) return ''; // not perfect, but no colour asked for
    return 'ok';
  };

  // Drive's merged per-break warnings selector (includes audioSpotIds). Remembered once seen, since the
  // warnings panel isn't on screen while the Search tab is open.
  let warnSel = null, warnStore = null;
  const missingAudioSpotIds = () => {
    const vm = document.querySelector('ad-log-warnings')?.au?.controller?.viewModel;
    if (vm) { warnSel = vm._selector.adBreaks.dependencies[3]; warnStore = vm._store; }
    if (!warnSel) return new Set();
    try { return new Set(warnSel(warnStore.getState()).flatMap(w => w.audioSpotIds || [])); }
    catch { return new Set(); }
  };

  const colourBreaks = () => {
    const noAudio = missingAudioSpotIds();
    for (const el of document.querySelectorAll('ad-log-break')) {
      const b = el.au?.controller?.viewModel?.adBreak;
      const tb = el.closest('tbody');
      if (!b || !tb) continue;
      const s = breakState(b);
      if ((tb.dataset.cfmState || '') !== s) {
        if (s) tb.dataset.cfmState = s; else delete tb.dataset.cfmState;
      }
      // spot rows render in the same order as adBreak.spots
      const rows = tb.querySelectorAll(':scope > tr.ad-log-placed-spot-row');
      rows.forEach((tr, i) => {
        const miss = noAudio.has(b.spots?.[i]?.spotId);
        if (miss !== ('cfmAudio' in tr.dataset)) {
          if (miss) tr.dataset.cfmAudio = ''; else delete tr.dataset.cfmAudio;
        }
      });
    }
  };

  // ---- Ad clock (log template) used for each day ----
  // Same read-only query Drive's "Replace Ad Clocks" screen uses. stationId null = all stations for the date.
  const CLOCK_TTL = 5 * 60 * 1000;
  const clockCache = new Map(); // 'YYYY-MM-DD' -> { t, p: Promise<Map(stationId -> usage)> }
  const clocksFor = date => {
    const hit = clockCache.get(date);
    if (hit && Date.now() - hit.t < CLOCK_TTL) return hit.p;
    const p = fetch('/api/query/adclock/usage', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date, brandId: null, stationId: null, mondays: true, tuesdays: true, wednesdays: true,
                             thursdays: true, fridays: true, saturdays: true, sundays: true }),
    }).then(r => (r.ok ? r.json() : [])).then(list => new Map(list.map(u => [u.stationId, u])))
      .catch(() => { clockCache.delete(date); return new Map(); });
    clockCache.set(date, { t: Date.now(), p });
    return p;
  };

  // Station display text ("CFM - Coromandel's CFM") -> id, from reference data (fetched once).
  let stationsP = null;
  const stationIdByText = () => stationsP || (stationsP = fetch('/api/query/reference-data')
    .then(r => r.json())
    .then(rd => new Map(Object.values(rd.stations || {}).map(s => [`${s.code} - ${s.description}`, s.id])))
    .catch(() => { stationsP = null; return new Map(); }));

  const clockLabel = u => {
    if (!u?.networkClock) return { text: '', title: '' };
    const parts = [u.networkClock, u.breakOutClock].filter(Boolean);
    return { text: parts.map(c => c.code).join(' + '),
             title: parts.map((c, i) => `${i ? 'Break-out' : 'Network'} clock: ${c.code} – ${c.description}`).join('\n') };
  };
  const setLabel = (el, { text, title }) => {
    if (el.textContent !== text) el.textContent = text;
    if (el.title !== title) el.title = title;
  };
  const isoFromText = s => { // "Thu 10 Dec 2026" / "10 Dec 2026" -> "2026-12-10"
    const m = String(s).match(/(\d{2} [A-Z][a-z]{2} \d{4})/);
    const d = m && new Date(m[1]);
    return d && !isNaN(d) ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : null;
  };

  // Ad log tab headers: clock code on a second, smaller line under the date.
  // The tab <a> is a fixed 43px flex box with 10px vertical padding, leaving .title (overflow:hidden) 23px.
  // Trim that padding on tabs showing a clock so both lines fit. .title is text-align:center, so the clock
  // line is left-aligned and indented to start under the date.
  const clockStyle = document.createElement('style');
  clockStyle.textContent = `
    shell-tabs a:has(.title > .cfm-clock:not(:empty)) { padding-top: 3px; padding-bottom: 3px; }
    shell-tabs .title > .cfm-clock { display: block; text-align: left; font-size: 10px; font-weight: normal; line-height: 12px; opacity: .8;
                                     overflow: hidden; text-overflow: ellipsis; }
    shell-tabs .title > .cfm-clock:empty { display: none; }
  `;
  document.head.appendChild(clockStyle);

  const fixHeaderClocks = () => {
    for (const a of document.querySelectorAll('shell-tabs a[href^="#/ad-logs/"]')) {
      const m = a.getAttribute('href').match(/#\/ad-logs\/(\d{4})(\d{2})(\d{2})-(\d+)\//);
      const title = a.querySelector('.title');
      const small = title?.querySelector('span.small');
      if (!m || !small) continue;
      let lbl = title.querySelector(':scope > .cfm-clock');
      if (!lbl) {
        lbl = document.createElement('div');
        lbl.className = 'cfm-clock';
        title.appendChild(lbl);
      }
      // line it up under the date rather than under the station code
      const indent = `${Math.max(0, Math.round(small.getBoundingClientRect().left - title.getBoundingClientRect().left))}px`;
      if (lbl.style.paddingLeft !== indent) lbl.style.paddingLeft = indent;
      const date = `${m[1]}-${m[2]}-${m[3]}`, stationId = +m[4];
      clocksFor(date).then(map => {
        const l = clockLabel(map.get(stationId));
        setLabel(lbl, l);
      });
    }
  };

  // Log selector: extra "Clock" column after Date
  const fixSelectorClocks = () => {
    for (const table of document.querySelectorAll('table.drv-table')) {
      // indexes are worked out on Drive's own cells only, ignoring the ones we add
      const own = list => [...list].filter(c => !c.classList.contains('cfm-clock'));
      const ths = own(table.querySelectorAll('thead th'));
      const dateTh = ths.find(th => th.dataset.key === 'date');
      const dateCol = ths.indexOf(dateTh);
      const stationCol = ths.findIndex(th => th.dataset.key === 'station');
      if (!dateTh || stationCol < 0) continue;
      if (!dateTh.nextElementSibling?.classList.contains('cfm-clock')) {
        const th = document.createElement('th');
        th.className = 'cfm-clock';
        th.style.width = '8%';
        th.innerHTML = '<div class="drv-table-header-container"><div><span>Clock</span></div></div>';
        dateTh.after(th);
      }
      for (const tr of table.tBodies[0]?.rows || []) {
        const cells = own(tr.cells);
        const dateTd = cells[dateCol];
        if (!dateTd || cells.length < 3) continue; // skip virtual-scroll spacer rows
        let td = dateTd.nextElementSibling;
        if (!td?.classList.contains('cfm-clock')) {
          td = document.createElement('td');
          td.className = 'cfm-clock';
          dateTd.after(td);
        }
        const stationText = cells[stationCol]?.textContent.trim();
        const date = isoFromText(dateTd.textContent);
        if (!date) continue;
        Promise.all([clocksFor(date), stationIdByText()]).then(([map, ids]) => {
          const u = map.get(ids.get(stationText)) || (map.size === 1 ? [...map.values()][0] : null);
          setLabel(td, clockLabel(u));
        });
      }
    }
  };

  // ---- New Audio dialog: prefill Start = today, End = today + 1 year, Length = 30s ----
  // Drive opens it with both dates blank. We go through the dialog's own handlers so the store updates
  // and endDateChanged() fills Kill Date (end + killDateDelay) exactly as if the user picked the date.
  // Length defaults to 30s via lengthChanged(), which also regenerates the storage reference. That waits
  // until the dialog's own async setup has fetched the audio code (preview.code), otherwise the two
  // storage-reference requests race and one overwrites the other.
  // Dates/durations are js-joda types, loaded from Drive's AMD loader.
  const DEFAULT_LENGTH_SECONDS = 30;
  const prefilledDates = new WeakSet(), prefilledLength = new WeakSet();
  const prefillNewAudio = () => {
    for (const p of document.querySelectorAll('ux-dialog drv-date-picker')) {
      const vm = (p.au?.controller?.boundProperties || [])
        .map(b => b.binding?.source?.bindingContext).find(c => c?._addAudioCommand && c.endDateChanged);
      if (!vm?.preview) continue;
      if (!prefilledDates.has(vm)) {
        prefilledDates.add(vm);
        if (!vm.preview.startDate && !vm.preview.endDate) { // not opened with dates already (e.g. a copy)
          window.require(['@js-joda/core'], ({ LocalDate }) => {
            const today = LocalDate.now();
            if (!vm.preview.startDate) vm.changed({ stopPropagation() {} }, { startDate: today });
            if (!vm.preview.endDate) vm.endDateChanged(today.plusYears(1));
          });
        }
      }
      if (!prefilledLength.has(vm) && vm.preview.code) {
        prefilledLength.add(vm);
        const len = vm.preview.length;
        if (!len || (typeof len.seconds === 'function' && len.seconds() === 0)) {
          window.require(['@js-joda/core'], ({ Duration }) => vm.lengthChanged(Duration.ofSeconds(DEFAULT_LENGTH_SECONDS)));
        }
      }
    }
  };

  // ---- Audio screen: approve media automatically after a successful upload ----
  // Wraps Drive's StoreMediaCommand (UPLOAD MEDIA). If the upload completed, runs Drive's own
  // ApproveMediaCommand - same API call and store update as clicking the "Media Approved" button.
  // Only on the Audio workspace (#/audio/...); the Producer board uses the same command and is left alone.
  if (typeof window.require === 'function') {
    window.require([
      'drive-creative/dist/features/_shared/store-media-command',
      'drive-creative/dist/features/_shared/approve-media-command',
      'drive-creative/dist/features/_shared/actions',
    ], ({ StoreMediaCommand }, { ApproveMediaCommand }, { storeMedia }) => {
      const proto = StoreMediaCommand?.prototype;
      if (!proto || proto.__cfmAutoApprove) return;
      proto.__cfmAutoApprove = true;
      const orig = proto.execute;
      proto.execute = async function (audioId) {
        if (!location.hash.startsWith('#/audio/')) return orig.apply(this, arguments);
        // Run the upload against a per-call view of the store that notes the "completed" action
        // (the command swallows errors, so that action is the only success signal).
        const store = this._store;
        let stored = false;
        const spyStore = Object.create(store, { dispatch: { value: action => {
          if (storeMedia.completed.match(action) && action.payload?.audioId === audioId) stored = true;
          return store.dispatch(action);
        } } });
        const result = await orig.apply(Object.create(this, { _store: { value: spyStore } }), arguments);
        if (stored) await new ApproveMediaCommand(store, this._http).execute(audioId);
        return result;
      };
    }, () => {});
  }

  // ---- Contracts / Clients search: "Hide TRB" checkbox ----
  // TRB (The Radio Bureau) contracts and clients are the ones whose code starts with "T_".
  // Drive's searches return at most 200 rows, and most of those are TRB, so hiding them on screen alone
  // leaves few rows. While the box is ticked we also ask the server to leave TRB out:
  //  - Contracts: TRB contracts are exactly the TRB sales channel, so the search runs once per other
  //    sales channel (each with its own 200 cap) and the results are merged.
  //  - Clients: TRB clients have no branch, so the search is limited to the branch (Drive's own Advanced
  //    "Branch" filter, which the API takes as branchId). Only done when there is a single branch.
  // A filter the user picked under Advanced always wins. On top of that, drv-grid's dataChanged() copies
  // its bound data into dataInternal and sorts it; we drop any remaining TRB rows from that copy.
  // The checkbox is plain DOM shaped like Drive's <drv-checkbox> so it picks up the same styling.
  // Choice remembered per screen.
  const refData = store => store?.getState?.()?.['drive-controls/reference-data'] || {};

  const patchContractSearch = cmd => {
    const proto = Object.getPrototypeOf(cmd);
    if (proto.__cfmHideTrb || typeof proto.performSearch !== 'function') return;
    proto.__cfmHideTrb = true;
    const orig = proto.performSearch;
    proto.performSearch = function (params) {
      const channels = Object.values(refData(this._store).salesChannels || {}).filter(c => c?.code !== 'TRB');
      if (!hideTrb('contract-browse-grid') || params?.salesChannel || !channels.length) return orig.apply(this, arguments);
      const query = this.getQuery(params);
      const reqs = channels.map(c => this._http.post('/api/query/contracts/search', { ...query, salesChannelId: c.id }));
      const merged = Promise.all(reqs).then(rs => {
        const aborted = rs.find(r => r?.responseType === 'abort');
        if (aborted) return aborted;
        const seen = new Set();
        const content = rs.flatMap(r => r?.content || []).filter(x => !seen.has(x.id) && seen.add(x.id));
        return { ...rs[0], content };
      });
      merged.abort = () => reqs.forEach(r => r.abort?.()); // Drive aborts the previous search on a new one
      return merged;
    };
  };

  const patchClientSearch = cmd => {
    const proto = Object.getPrototypeOf(cmd);
    if (proto.__cfmHideTrb || typeof proto.getQuery !== 'function') return;
    proto.__cfmHideTrb = true;
    const orig = proto.getQuery;
    proto.getQuery = function () {
      const query = orig.apply(this, arguments);
      const branches = Object.values(refData(this._store).branches || {});
      if (hideTrb('client-browse-grid') && query && query.branchId == null && branches.length === 1) {
        query.branchId = branches[0].id;
      }
      return query;
    };
  };

  const TRB_GRIDS = {
    'contract-browse-grid': { // after "Include Finished Contracts"
      anchor: '.drv-checkbox-filters > drv-checkbox:last-of-type',
      patch: patchContractSearch, search: vm => vm.doSearch?.() },
    'client-browse-grid': {   // after "Include Inactive"
      // The search bar is a 3-column grid (button, search, checkbox), so a 4th item wraps onto a new row.
      // Group the checkboxes in a .drv-checkbox-filters box, as Contracts does (Drive styles
      // #client-browse .drv-checkbox-filters as flex already).
      anchor: '#client-browse .drv-search-section drv-checkbox:not(.cfm-hide-trb)', wrap: true,
      patch: patchClientSearch, search: vm => vm.executeSearch?.() },
  };
  const isTrb = row => typeof row?.code === 'string' && row.code.startsWith('T_');
  const trbKey = gridId => `cfm-hide-trb-${gridId}`;
  const hideTrb = gridId => { try { return localStorage.getItem(trbKey(gridId)) === '1'; } catch { return false; } };
  // The screen's VM (owns _searchCommand), reached through the grid's data binding.
  const screenVm = grid => (grid?.au?.controller?.boundProperties || [])
    .map(b => b.binding?.source?.bindingContext).find(c => c?._searchCommand);

  const patchGridProto = gvm => {
    const proto = Object.getPrototypeOf(gvm);
    if (proto.__cfmHideTrb) return;
    proto.__cfmHideTrb = true;
    const orig = proto.dataChanged;
    proto.dataChanged = function () {
      orig.apply(this, arguments);
      const id = this._element?.id;
      if (id in TRB_GRIDS && hideTrb(id) && Array.isArray(this.dataInternal)) {
        this.dataInternal = this.dataInternal.filter(r => !isTrb(r));
      }
    };
  };

  const addTrbCheckboxes = () => {
    for (const [gridId, screen] of Object.entries(TRB_GRIDS)) {
      const grid = document.getElementById(gridId);
      const gvm = grid?.au?.controller?.viewModel;
      if (!gvm || typeof gvm.dataChanged !== 'function') continue;
      if (!Object.getPrototypeOf(gvm).__cfmHideTrb) {
        patchGridProto(gvm);
        if (hideTrb(gridId) && Array.isArray(gvm.data)) gvm.dataChanged(); // results already on screen
      }
      const svm = screenVm(grid);
      if (svm && !Object.getPrototypeOf(svm._searchCommand).__cfmHideTrb) {
        screen.patch(svm._searchCommand);
        // the screen's first search ran before we were here; redo it without TRB
        if (hideTrb(gridId)) screen.search(svm);
      }
      const anchor = document.querySelector(screen.anchor);
      if (!anchor || anchor.parentElement.querySelector(':scope > .cfm-hide-trb')) continue;
      if (screen.wrap && !anchor.parentElement.classList.contains('drv-checkbox-filters')) {
        const group = document.createElement('div');
        group.className = 'drv-checkbox-filters';
        anchor.before(group);
        group.appendChild(anchor); // moving Drive's element keeps its bindings
      }
      const box = document.createElement('drv-checkbox');
      box.className = 'cfm-hide-trb';
      box.title = 'Hide TRB (The Radio Bureau) entries, i.e. codes starting with T_';
      box.innerHTML = '<label><input type="checkbox"><div class="checkbox-content">Hide TRB</div></label>';
      const input = box.querySelector('input');
      input.checked = hideTrb(gridId);
      input.addEventListener('change', () => {
        try { localStorage.setItem(trbKey(gridId), input.checked ? '1' : '0'); } catch {}
        const g = document.getElementById(gridId);
        const vm = g?.au?.controller?.viewModel;
        if (vm && Array.isArray(vm.data)) vm.dataChanged(); // instant, from what's loaded
        const svm = screenVm(g);
        if (svm) screen.search(svm); // then fetch again with/without TRB at the server
      });
      anchor.after(box);
    }
  };

  // ---- Contracts search: "Approve TRB Rates" button ----
  // Gives the rate approval on every TRB contract waiting for one - the same call Drive makes when you
  // tick the rate approval on a contract's header and SAVE. Only rate approvals; debtor / charge line
  // approvals are left for a person. Uses the same search the list does (cancelled excluded, finished
  // and proposals not included), filtered by Drive's own "rate approval required" flag.
  // The search bar is a 3-column grid, so the button shares NEW CONTRACT's cell in a flex row.
  const findTrbRatePending = async () => {
    const r = await fetch('/api/query/contracts/search', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ searchText: '', includeCancelledContracts: true, includeProposals: false,
                             recentLiveContracts: false, includeFinishedContracts: false,
                             accountManagerBranchIds: [], stationBranchIds: [], advertiser: null,
                             includeRateViolation: true }),
    });
    if (!r.ok) throw new Error(`search failed (HTTP ${r.status})`);
    return (await r.json()).filter(c => isTrb(c) && c.hasRateViolation && !c.cancelled && !c.isProposal);
  };

  // Progress panel: fixed card at the top of the page with a bar, count and current item.
  // Bar uses the button's own text colour (Drive's accent blue). When finished it shows the summary
  // and any failures, and stays until closed.
  // words: { title, allDone, someDone, summary(ok) }
  const progressPanel = (accent, total, words) => {
    const el = document.createElement('div');
    el.className = 'cfm-progress';
    el.style.cssText = 'position: fixed; top: 70px; left: 50%; transform: translateX(-50%); z-index: 10000;' +
      'width: 420px; max-width: calc(100vw - 32px); box-sizing: border-box; padding: 16px 18px;' +
      'background: #fff; color: #333; border-radius: 6px; box-shadow: 0 6px 24px rgba(0,0,0,.25); font-size: 14px;';
    el.innerHTML = `
      <div class="cfm-p-title" style="font-weight: 600; margin-bottom: 10px;">${words.title}</div>
      <div style="height: 10px; background: #e4e4e4; border-radius: 5px; overflow: hidden;">
        <div class="cfm-p-bar" style="height: 100%; width: 0; background: ${accent}; transition: width .2s;"></div>
      </div>
      <div class="cfm-p-count" style="margin-top: 8px;">0 of ${total}</div>
      <div class="cfm-p-now" style="margin-top: 2px; font-size: 12px; opacity: .75; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;"></div>
      <div class="cfm-p-failed" style="margin-top: 8px; font-size: 12px; color: #c62828; white-space: pre-line; max-height: 150px; overflow: auto;"></div>
      <div style="text-align: right; margin-top: 10px;">
        <button class="cfm-p-close" style="display: none; padding: 5px 14px; border: 1px solid ${accent}; color: ${accent};
          background: #fff; border-radius: 4px; cursor: pointer;">Close</button>
      </div>`;
    const $ = s => el.querySelector(s);
    $('.cfm-p-close').addEventListener('click', () => el.remove());
    document.body.appendChild(el);
    return {
      step(done, now = '') {
        $('.cfm-p-bar').style.width = `${(done / total) * 100}%`;
        $('.cfm-p-count').textContent = `${done} of ${total}`;
        $('.cfm-p-now').textContent = now;
      },
      fail(text) { $('.cfm-p-failed').textContent += `${$('.cfm-p-failed').textContent ? '\n' : 'Failed:\n'}${text}`; },
      finish(ok) {
        $('.cfm-p-title').textContent = ok === total ? words.allDone : words.someDone;
        $('.cfm-p-count').textContent = words.summary(ok);
        $('.cfm-p-now').textContent = '';
        $('.cfm-p-close').style.display = '';
      },
    };
  };

  const approveTrbRates = async btn => {
    const label = btn.querySelector('div');
    const setLabel = t => { label.textContent = t; };
    const accent = getComputedStyle(btn).color; // read before disabling, which greys it
    btn.disabled = true;
    try {
      setLabel('CHECKING…');
      const list = await findTrbRatePending();
      if (!list.length) { alert('No TRB contracts are waiting on a rate approval.'); return; }
      const names = list.slice(0, 15).map(c => `${c.code}  ${c.descriptionAdvertiser || ''}`).join('\n');
      const more = list.length > 15 ? `\n…and ${list.length - 15} more` : '';
      if (!confirm(`Give the rate approval on ${list.length} TRB contract${list.length > 1 ? 's' : ''}?\n\n${names}${more}`)) return;
      document.querySelector('.cfm-progress')?.remove(); // an earlier run's summary
      const panel = progressPanel(accent, list.length, {
        title: 'Approving TRB rates', allDone: 'TRB rates approved', someDone: 'TRB rate approvals finished',
        summary: ok => `Rate approved on ${ok} of ${list.length} contract${list.length > 1 ? 's' : ''}.`,
      });
      let failed = 0;
      for (const [i, c] of list.entries()) {
        setLabel(`APPROVING ${i + 1}/${list.length}`);
        panel.step(i, `${c.code}  ${c.descriptionAdvertiser || ''}`);
        try {
          const res = await fetch('/api/contract-approvals/approve', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ contractId: c.id, approveDebtorViolation: false, approveRateViolation: true,
                                   approveChargeLineViolation: false }),
          });
          if (!res.ok) { failed++; panel.fail(`${c.code} (HTTP ${res.status})`); }
        } catch (e) { failed++; panel.fail(`${c.code} (${e.message})`); }
      }
      panel.step(list.length);
      panel.finish(list.length - failed);
    } catch (e) {
      alert(`Approve TRB Rates: ${e.message}`);
    } finally {
      setLabel('APPROVE TRB RATES');
      btn.disabled = false;
      const svm = screenVm(document.getElementById('contract-browse-grid'));
      svm?.doSearch?.(); // refresh the list (approval flags)
    }
  };

  const addApproveTrbButton = () => {
    const newBtn = document.querySelector('#contract-browse .drv-search-section > drv-outline-button, ' +
                                          '#contract-browse .drv-search-section > .cfm-btn-row > drv-outline-button:not(.cfm-approve-trb)');
    if (!newBtn || newBtn.parentElement.querySelector(':scope > .cfm-approve-trb')) return;
    let row = newBtn.parentElement;
    if (!row.classList.contains('cfm-btn-row')) {
      row = document.createElement('div');
      row.className = 'cfm-btn-row';
      row.style.cssText = 'display: flex; gap: 10px; align-items: center;';
      newBtn.before(row);
      row.appendChild(newBtn); // moving Drive's element keeps its bindings
    }
    const wrap = document.createElement('drv-outline-button');
    wrap.className = 'cfm-approve-trb';
    wrap.title = 'Give the rate approval on every TRB (T_) contract waiting for one';
    wrap.innerHTML = '<button><span class="fa-sharp fa-light fa-check-double" aria-hidden="true"></span><div>APPROVE TRB RATES</div></button>';
    const btn = wrap.querySelector('button');
    btn.addEventListener('click', () => approveTrbRates(btn));
    row.appendChild(wrap);
  };

  // ---- Reconcile screen: "ADLIBs Did Air" button ----
  // ADLIB spots are read live, so playback never matches them and each needs a manual "Did Air". This
  // sends the same call as that button for every outstanding ADLIB, aired at its scheduled time.
  // Drive's DidAirCommand isn't used: if a call fails it leaves the screen marked busy. The rows
  // are updated with the same "completed" action it dispatches; loading the list again straight away
  // returns the old statuses (the server's list lags the save).
  const reconVm = () => document.querySelector('recon')?.au?.controller?.viewModel;

  const adlibsDidAir = async btn => {
    const label = btn.querySelector('div');
    const accent = getComputedStyle(btn).color; // read before disabling, which greys it
    const adLogId = reconVm()?._adLogId;
    const m = String(adLogId).match(/^(\d{4})(\d{2})(\d{2})-(\d+)$/);
    btn.disabled = true;
    try {
      if (!m) throw new Error(`unrecognised ad log id "${adLogId}"`);
      label.textContent = 'CHECKING…';
      const r = await fetch('/api/query/ad-logs/recon', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: `${m[1]}-${m[2]}-${m[3]}`, stationId: +m[4] }),
      });
      if (!r.ok) throw new Error(`loading the log failed (HTTP ${r.status})`);
      const list = (await r.json()).spots
        .filter(s => s.timezoneCode === 'ADLIB' && s.scheduleTime && !s.airedTime)
        .sort((a, b) => a.scheduleTime.localeCompare(b.scheduleTime));
      const day = dayLabel(new Date(+m[1], +m[2] - 1, +m[3]));
      if (!list.length) { alert(`No ADLIBs are waiting on ${day}.`); return; }
      const name = s => `${s.scheduleTime.slice(0, 5)}  ${s.advertiser || ''}`;
      const count = `${list.length} ADLIB${list.length > 1 ? 's' : ''}`;
      if (!confirm(`Mark ${count} on ${day} as aired at the scheduled time?\n\n${list.map(name).join('\n')}`)) return;
      document.querySelector('.cfm-progress')?.remove(); // an earlier run's summary
      const panel = progressPanel(accent, list.length, {
        title: 'Marking ADLIBs as aired', allDone: 'ADLIBs marked as aired', someDone: 'ADLIBs finished, some failed',
        summary: ok => `${ok} of ${count} marked as aired on ${day}.`,
      });
      const aired = [];
      for (const [i, s] of list.entries()) {
        label.textContent = `MARKING ${i + 1}/${list.length}`;
        panel.step(i, name(s));
        try {
          const res = await fetch('/api/scheduling/recon/did-air', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ spotId: s.spotId, airedTime: s.scheduleTime }),
          });
          if (res.ok) aired.push(s); else panel.fail(`${name(s)} (HTTP ${res.status})`);
        } catch (e) { panel.fail(`${name(s)} (${e.message})`); }
      }
      panel.step(list.length);
      panel.finish(aired.length);
      const vm = reconVm();
      if (vm?._adLogId !== adLogId) return; // moved to another log meanwhile
      vm.spotsSelectionChanged({ spotIds: aired.map(s => s.spotId), selected: false }); // Drive unticks spots it has handled too
      window.require(['@js-joda/core', 'drive-scheduling/dist/features/ad-logs/recon/workspace/actions'], ({ LocalTime }, { didAirCommand }) => {
        for (const { spotId, scheduleTime } of aired) {
          vm._store.dispatch(didAirCommand.completed({ adLogId, spotId,
            delta: { airedTime: LocalTime.parse(scheduleTime), airedStatus: `Played at ${scheduleTime}` } }));
        }
      });
    } catch (e) {
      alert(`ADLIBs Did Air: ${e.message}`);
    } finally {
      label.textContent = 'ADLIBS DID AIR';
      btn.disabled = false;
    }
  };

  const addAdlibsButton = () => {
    const reload = document.querySelector('#recon-workspace-footer drv-outline-button'); // ours goes before it
    if (!reload || reload.classList.contains('cfm-adlibs')) return;
    const wrap = document.createElement('drv-outline-button');
    wrap.className = 'cfm-adlibs';
    wrap.style.marginRight = '10px';
    wrap.title = 'Mark every outstanding ADLIB on this log as aired at its scheduled time';
    wrap.innerHTML = '<button><div>ADLIBS DID AIR</div></button>';
    const btn = wrap.querySelector('button');
    btn.addEventListener('click', () => adlibsDidAir(btn));
    reload.before(wrap);
  };

  // ---- Ad log screen: previous / next day arrows ----
  // Two icon buttons after the open log tabs in the section bar (same element Drive uses for the search
  // icon, so they pick up its styling). Opening another day the normal way adds a second tab, so the
  // arrows replace the current one: navigate to the same station's log for the day before/after (the
  // same as clicking it in the selector, which only navigates), then close the old tab through the
  // section's own close(), which also clears that log's state. Days with no log (the search API returns
  // nothing for the station) would open an empty log screen, so those just show a short note.
  const LOG_ROUTE = /^#\/ad-logs\/(\d{4})(\d{2})(\d{2})-(\d+)\/([\w-]+)/;
  const ymd = d => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const dayLabel = d => d.toLocaleDateString('en-NZ', { weekday: 'short', day: 'numeric', month: 'short' });
  const stepTarget = delta => {
    const m = location.hash.match(LOG_ROUTE);
    if (!m) return null;
    const date = new Date(+m[1], +m[2] - 1, +m[3] + delta);
    return { m, date, stationId: +m[4], route: m[5],
             oldUrl: `#/ad-logs/${m[1]}${m[2]}${m[3]}-${m[4]}/${m[5]}`,
             newUrl: `#/ad-logs/${ymd(date)}-${m[4]}/${m[5]}` };
  };
  const sectionVm = () => (document.querySelector('section-nav > shell-tabs')?.au?.controller?.boundProperties || [])
    .map(b => b.binding?.source?.bindingContext).find(c => typeof c?.close === 'function' && Array.isArray(c.tabs));

  let stepping = false;
  const stepDay = async (delta, box) => {
    const t = stepTarget(delta);
    if (!t || stepping) return;
    stepping = true;
    const msg = box.querySelector('.cfm-day-msg');
    try {
      const iso = `${t.date.getFullYear()}-${String(t.date.getMonth() + 1).padStart(2, '0')}-${String(t.date.getDate()).padStart(2, '0')}`;
      const logs = await fetch('/api/query/ad-logs/search', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: iso, branchIds: [] }),
      }).then(r => (r.ok ? r.json() : null)).catch(() => null);
      if (Array.isArray(logs) && !logs.some(l => l.stationId === t.stationId)) {
        msg.textContent = `No log for ${dayLabel(t.date)}`;
        clearTimeout(msg._t);
        msg._t = setTimeout(() => { msg.textContent = ''; }, 2500);
        return;
      }
      const vm = sectionVm();
      const oldTab = vm?.tabs.find(tab => tab.url === t.oldUrl);
      location.hash = t.newUrl;
      // wait for Drive to open (or switch to) the new day's tab, then close the old one
      for (let i = 0; i < 50 && !sectionVm()?.tabs.some(tab => tab.url === t.newUrl && tab.active); i++) {
        await new Promise(r => setTimeout(r, 100));
      }
      const vmNow = sectionVm();
      if (oldTab && vmNow?.tabs.some(tab => tab.url === t.newUrl && tab.active)) {
        const stillOpen = vmNow.tabs.find(tab => tab.id === oldTab.id);
        if (stillOpen) vmNow.close(stillOpen.id); // takes the tab id ("20261221-1_ad-log")
      }
    } finally {
      stepping = false;
    }
  };

  const addLogDayArrows = () => {
    const tabs = document.querySelector('section-nav > shell-tabs');
    const box = document.querySelector('section-nav > .cfm-day-arrows');
    if (!tabs || !LOG_ROUTE.test(location.hash)) { box?.remove(); return; }
    let el = box;
    if (!el) {
      el = document.createElement('div');
      el.className = 'cfm-day-arrows';
      el.style.cssText = 'display: flex; align-items: center; gap: 6px; margin-left: 10px; align-self: center;';
      const arrow = (delta, icon) => {
        const link = document.createElement('section-nav-icon-route-link');
        link.style.margin = '0'; // Drive's own margin is for the search icon's spacing; the box gap handles ours
        link.innerHTML = `<a role="button" tabindex="0" style="cursor: pointer;"><span class="fa-sharp fa-light ${icon}"></span></a>`;
        const a = link.firstChild;
        a.dataset.delta = delta;
        a.addEventListener('click', e => { e.preventDefault(); stepDay(delta, el); });
        a.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); stepDay(delta, el); } });
        return link;
      };
      const msg = document.createElement('span');
      msg.className = 'cfm-day-msg';
      msg.style.cssText = 'color: #f7f7f7; font-size: 13px; white-space: nowrap; margin-left: 4px;';
      el.append(arrow(-1, 'fa-chevron-left'), arrow(1, 'fa-chevron-right'), msg);
    }
    if (el.previousElementSibling !== tabs) tabs.after(el); // keep it right after the tabs
    for (const a of el.querySelectorAll('a[data-delta]')) {
      const t = stepTarget(+a.dataset.delta);
      const title = t ? `${+a.dataset.delta < 0 ? 'Previous' : 'Next'} day (${dayLabel(t.date)})` : '';
      if (a.title !== title) a.title = title;
    }
  };

  // ---- Ad log EXPORT: block underfilled STD breaks ----
  // If any break is underfilled (see MIN_BREAK_SECONDS above), EXPORT is blocked and Drive's own
  // confirmation dialog lists them, with a small "do it anyway" link that exports regardless. Checked against the saved log from the server (the same data
  // export uses), not the screen. If the check itself can't run, export is blocked too, so a short
  // break can't slip through on a network hiccup.

  const shortBreaks = async adLogId => {
    const m = String(adLogId).match(/^(\d{4})(\d{2})(\d{2})-(\d+)$/);
    if (!m) throw new Error(`unrecognised ad log id "${adLogId}"`);
    const r = await fetch('/api/query/ad-logs/load', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: `${m[1]}-${m[2]}-${m[3]}`, stationId: +m[4] }),
    });
    if (!r.ok) throw new Error(`loading the log failed (HTTP ${r.status})`);
    const { adBreaks = [], spots = [] } = await r.json();
    const seconds = new Map(); // breakTime -> total spot length
    for (const s of spots) seconds.set(s.scheduleTime, (seconds.get(s.scheduleTime) || 0) + (+s.length || 0));
    return adBreaks
      .filter(b => needsMinimum(b.breakTime, b.inventoryTypeCodes))
      .map(b => ({ time: String(b.breakTime).slice(0, 5), total: seconds.get(b.breakTime) || 0 }))
      .filter(b => b.total > 0 && b.total < MIN_BREAK_SECONDS);
  };

  // Drive's confirmation dialog (OK only). With `override`, a small "do it anyway" link is added to the
  // dialog's footer, left of OK; clicking it closes the dialog through OK and then runs override.run().
  const showDriveDialog = (store, title, message, override) => new Promise(done => {
    window.require(['drive-common/features/confirmation-dialog/actions'], async ({ actions }) => {
      store.dispatch(actions.openDialog({ title, message, confirmLabel: 'OK', buttons: 'Confirm' }));
      if (override) {
        let footer = null;
        for (let i = 0; i < 40 && !footer; i++) {
          await new Promise(r => setTimeout(r, 50));
          const d = document.querySelector('ux-dialog#confirmation-dialog');
          if (d?.querySelector('ux-dialog-header')?.textContent.includes(title)) footer = d.querySelector('ux-dialog-footer');
        }
        const ok = footer?.querySelector('drv-primary-button button');
        if (ok && !footer.querySelector('.cfm-override')) {
          const link = document.createElement('a');
          link.className = 'cfm-override';
          link.href = '#';
          link.textContent = override.label;
          link.style.cssText = 'font-size: 12px; color: #777; text-decoration: underline; cursor: pointer;' +
                               'margin-right: auto; align-self: center; white-space: nowrap;';
          link.addEventListener('click', e => {
            e.preventDefault();
            ok.click(); // close the dialog the normal way
            override.run();
          });
          footer.style.display = 'flex';
          footer.style.alignItems = 'center';
          footer.insertBefore(link, footer.firstChild);
        }
      }
      done();
    }, () => {
      // dialog module unavailable: fall back to native dialogs
      if (override) { if (confirm(`${title}\n\n${message}\n\nOK = ${override.label}`)) override.run(); } else alert(`${title}\n\n${message}`);
      done();
    });
  });

  const patchExport = () => {
    const btn = [...document.querySelectorAll('#ad-log-workspace-footer drv-outline-button')]
      .find(e => e.textContent.trim() === 'EXPORT');
    const vm = (btn?.au?.controller?.boundProperties || [])
      .map(b => b.binding?.source?.bindingContext).find(c => c?._exportAdLogCommand);
    if (!vm) return;
    const proto = Object.getPrototypeOf(vm);
    if (proto.__cfmExportCheck || typeof proto.export !== 'function') return;
    proto.__cfmExportCheck = true;
    const orig = proto.export;
    proto.export = async function () {
      const args = arguments;
      const anyway = { label: "I know what I'm doing, do it anyway!", run: () => orig.apply(this, args) };
      let short;
      try { short = await shortBreaks(this._adLogId); } catch (e) {
        await showDriveDialog(this._store, 'Export blocked',
          `Couldn't check the log for underfilled breaks (${e.message}), so it wasn't exported. Try again.`, anyway);
        return;
      }
      if (short.length) {
        const many = short.length > 1;
        await showDriveDialog(this._store, 'Export blocked',
          `${many ? 'These breaks are' : 'This break is'} underfilled and need${many ? '' : 's'} to be fixed before the log can be exported:\n\n` +
          short.map(b => `•  ${b.time}  –  ${b.total}s`).join('\n'), anyway);
        return;
      }
      return orig.apply(this, arguments);
    };
  };

  const fix = () => {
    fixHeaders(); fixSelector(); fixHeaderClocks(); fixSelectorClocks();
    patchClashes(); patchWarnings(); colourBreaks(); prefillNewAudio(); addTrbCheckboxes(); addApproveTrbButton();
    addLogDayArrows(); patchExport(); markUnderfilled(); addAdlibsButton();
  };
  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; fix(); });
  }).observe(document.body, { childList: true, subtree: true, characterData: true });
  fix();
})();
