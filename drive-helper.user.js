// ==UserScript==
// @name         Drive Helper
// @namespace    cfm
// @version      1.8
// @description  Drive tweaks: weekdays on dates, ad clock names, STD-only fill/clash warnings, TRB-VOICE clash exception, break/spot colouring, New Audio date/length defaults, auto-approve uploaded media, Hide TRB filter on Contracts/Clients, Approve TRB Rates button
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
  const cache = new WeakMap(); // selector output -> filtered output, so we hand back stable arrays

  const filterBreaks = vm => {
    const list = vm.adBreaks;
    if (!Array.isArray(list)) return list;
    if (cache.has(list)) return cache.get(list);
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
      .filter(b => b && (wid === WARN.empty ? b.underBookedStatus
                 : wid === WARN.clashes ? b.clashStatus
                 : wid === WARN.overAllocated ? b.overBookedStatus
                 : true));
    cache.set(list, out);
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
      try { this.adBreaks = filterBreaks(this); } catch (e) { console.warn('[Drive userscript] warning filter failed', e); }
    };
    vm.sync(); // re-run for the instance already on screen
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

  // Progress panel: fixed card at the top of the page with a bar, count and current contract.
  // Bar uses the button's own text colour (Drive's accent blue). When finished it shows the summary
  // and any failures, and stays until closed.
  const progressPanel = (accent, total) => {
    const el = document.createElement('div');
    el.className = 'cfm-progress';
    el.style.cssText = 'position: fixed; top: 70px; left: 50%; transform: translateX(-50%); z-index: 10000;' +
      'width: 420px; max-width: calc(100vw - 32px); box-sizing: border-box; padding: 16px 18px;' +
      'background: #fff; color: #333; border-radius: 6px; box-shadow: 0 6px 24px rgba(0,0,0,.25); font-size: 14px;';
    el.innerHTML = `
      <div class="cfm-p-title" style="font-weight: 600; margin-bottom: 10px;">Approving TRB rates</div>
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
      step(done, contract) {
        $('.cfm-p-bar').style.width = `${(done / total) * 100}%`;
        $('.cfm-p-count').textContent = `${done} of ${total}`;
        $('.cfm-p-now').textContent = contract ? `${contract.code}  ${contract.descriptionAdvertiser || ''}` : '';
      },
      fail(text) { $('.cfm-p-failed').textContent += `${$('.cfm-p-failed').textContent ? '\n' : 'Failed:\n'}${text}`; },
      finish(ok) {
        $('.cfm-p-title').textContent = ok === total ? 'TRB rates approved' : 'TRB rate approvals finished';
        $('.cfm-p-count').textContent = `Rate approved on ${ok} of ${total} contract${total > 1 ? 's' : ''}.`;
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
      const panel = progressPanel(accent, list.length);
      let failed = 0;
      for (const [i, c] of list.entries()) {
        setLabel(`APPROVING ${i + 1}/${list.length}`);
        panel.step(i, c);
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

  const fix = () => {
    fixHeaders(); fixSelector(); fixHeaderClocks(); fixSelectorClocks();
    patchClashes(); patchWarnings(); colourBreaks(); prefillNewAudio(); addTrbCheckboxes(); addApproveTrbButton();
  };
  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; fix(); });
  }).observe(document.body, { childList: true, subtree: true, characterData: true });
  fix();
})();
