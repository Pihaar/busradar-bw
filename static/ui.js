import { CONFIG } from './config.js';
import {
  state,
  settings,
  t,
  decodePolyline,
  formatTime,
  getDayOffset,
  parseHafasTimeToMin,
  calcDelay,
  serverNowMinRel,
  dateDiffDays,
  _pushHorizonLog,
  getDelayClass,
  getDelayText,
  extractHafasMessages,
  summarizeStopChanges,
  collapseReplacementStops,
  stopPlatforms,
  HAFAS_PARTIAL_CANCELLATION_CODE,
  SSE_BOARD_DUR,
  findVehicleEntry,
} from './state.js';
import { api, urlState, trackedFetch } from './api.js';
import { markers, stopsLayer } from './map.js';
import { announce } from './status.js';

function providerAllows(source) {
  if (!source || source === 'trains') return true;
  var enabled = settings._enabledSourceIds();
  return enabled === null || enabled.indexOf(source) >= 0;
}

function stopModeAllows(stop) {
  if (!stop || stop.mode !== 'rail') return true;
  return !!state.trainsEnabled;
}

function stopPlatformSuffix(stop) {
  if (!stop || !stop.platform) return '';
  var prefix = stop.mode === 'rail' ? t('track_prefix') : t('platform_prefix');
  return ' (' + prefix + ' ' + stop.platform + ')';
}

function _journeyStopPlatform(stop) {
  var p = stopPlatforms(stop);
  var arr = p.arrival;
  var dep = p.departure;
  var current = arr && dep && arr !== dep ? arr + ' / ' + dep : arr || dep;
  if (stop.platformFrom) {
    return { current: stop.platformTo, from: String(stop.platformFrom) };
  }
  return { current: current, from: '' };
}

function _isBusProduct(prod) {
  var ctx = prod.prodCtx || {};
  var text = [ctx.catOutL, ctx.catOut, ctx.catIn, prod.name].join(' ');
  if (/bus/i.test(text)) return true;
  if (text.trim()) return false;
  return prod.cls === 32 || prod.cls === 128;
}

function _journeyPlatformPrefix(data) {
  var common = data.common || {};
  var journey = data.journey || {};
  var prodL = common.prodL || [];
  var prod = prodL[journey.prodX] || {};
  return _isBusProduct(prod) ? t('platform_prefix') : t('track_prefix');
}

function boardSourceForStop(stop) {
  return stop.board_source || stop.source || '';
}

function subscribeStopBoard(stop, boardType) {
  var source = boardSourceForStop(stop);
  if (source) return api.subscribeBoard(stop.lid, boardType, source);
  return api.subscribeBoard(stop.lid, boardType);
}

function sourceLabel(source) {
  if (!source) return '';
  var providers = settings.providers;
  for (var i = 0; i < providers.length; i++) {
    if (providers[i].id === source) return providers[i].label || source;
  }
  if (source === 'trains') return t('source_trains');
  return String(source).toUpperCase();
}

var _stopSourceGroups = new WeakMap();

// === STATIONBOARD RECONCILE + PAGINATION (pure helpers) ===
// The full-day board is fetched once and paginated client-side; the 2h SSE push
// is merged into it here. These are pure (no DOM) so they unit-test directly.

// Whole-day offset (>= 0) a raw board time must be shifted by, from the entry
// date vs the board's base service date (sD). HAFAS also encodes an offset as a
// length>6 time-string prefix (already applied by parseHafasTimeToMin); callers
// add THIS only when getDayOffset(timeStr) === 0 to avoid double counting. The
// prefix, when present, is authoritative and assumed to equal the date offset.
// Clamped to [0,2]: the board spans 24h (HAFAS caps it at 50 entries), so a
// structurally-valid but corrupt far-future date can't shift an entry astronomically.
function entryDateShiftDays(jny, baseDate) {
  if (!jny || !jny.date || !baseDate) return 0;
  var d = dateDiffDays(baseDate, jny.date);
  return Math.min(2, d > 0 ? d : 0);
}

// Absolute minute of one board time in the board's service-date frame: the
// parsed minute plus the date-based day shift (only when the time string itself
// carried no prefix offset). Null when the time is absent/unparseable.
function _entryAbsMin(jny, timeStr, baseDate) {
  var m = parseHafasTimeToMin(timeStr);
  if (m == null) return null;
  return getDayOffset(timeStr) === 0 ? m + entryDateShiftDays(jny, baseDate) * 1440 : m;
}

// Effective (realtime-aware, day-offset-aware) minute — Ist over Soll, absolute
// in the board's sD-frame. Used for the display sort and the pagination horizon.
export function boardEntryEff(jny, baseDate) {
  var stb = (jny && jny.stbStop) || {};
  var sollAbs = _entryAbsMin(jny, stb.dTimeS || stb.aTimeS || '', baseDate);
  var istStr = stb.dTimeR || stb.aTimeR || '';
  var istAbs = _entryAbsMin(jny, istStr, baseDate);
  if (istAbs == null) return sollAbs;
  // An Ist that wrapped past midnight without its own offset (raw HH:MM far
  // below Soll on the same run) is a next-day Ist: lift it a day so eff stays
  // monotonic with Soll. sollAbs/istAbs are both in the sD-frame here, so the
  // comparison is frame-consistent.
  if (getDayOffset(istStr) === 0 && sollAbs != null && istAbs < sollAbs - 720) istAbs += 1440;
  return istAbs;
}

// Scheduled (Soll) minute, absolute in the sD-frame — HAFAS `dur` filters the
// board by Soll, so the SSE push authoritatively covers exactly Soll ≤ now+dur.
// Used for the reconcile window membership (which cache entries it may remove).
function _boardEntrySoll(jny, baseDate) {
  var stb = (jny && jny.stbStop) || {};
  return _entryAbsMin(jny, stb.dTimeS || stb.aTimeS || '', baseDate);
}

// Stable per-entry merge key: day-distinct (date + offset-prefixed times) and
// line/direction-distinct, so a 24h board never collides two entries.
export function boardEntryKey(jny) {
  var stb = (jny && jny.stbStop) || {};
  return (
    (jny.jid || '') +
    '|' +
    (jny.prodX != null ? jny.prodX : '') +
    '|' +
    (jny.dirTxt || '') +
    '|' +
    (jny.date || '') +
    '|' +
    (stb.dTimeS || stb.aTimeS || '')
  );
}

// Push change-detection signature: identity key PLUS realtime fields, so a
// delay-only change still triggers a re-render (unlike the identity-only key).
function _boardPushSig(jnyL) {
  return (jnyL || [])
    .map(function (j) {
      var stb = j.stbStop || {};
      return boardEntryKey(j) + '|' + (stb.dTimeR || '') + '|' + (stb.aTimeR || '');
    })
    .join(';');
}

function _findOrAppend(list, item, key) {
  for (var i = 0; i < list.length; i++) {
    if (_entityKey(list[i]) === key) return i;
  }
  list.push(item);
  return list.length - 1;
}
// loc keyed by extId (falls back to name/lid); prod keyed by its display fields.
// Good enough to dedupe the small locL/prodL when adopting a push entry.
function _entityKey(e) {
  if (!e) return '';
  if ('extId' in e || 'lid' in e) return 'L:' + (e.extId || e.name || e.lid || '');
  return 'P:' + ((e.name || '') + '|' + (e.nameS || '') + '|' + (e.cls != null ? e.cls : ''));
}

// Remap a push entry's stbStop.locX / prodX into the cache board's index space
// (find-or-append), since the two boards have independent locL/prodL. Only these
// two indices are read by the render path (extId filter + line label), so only
// they need remapping.
function _adoptEntry(jny, srcLocL, srcProdL, dstLocL, dstProdL) {
  var out = Object.assign({}, jny);
  /* v8 ignore next -- the `|| {}` arm is unreachable: reconcileBoard only adopts entries whose _boardEntrySoll is non-null, which requires a truthy stbStop with a Soll time */
  var stb = jny.stbStop || {};
  if (stb.locX != null && stb.locX >= 0 && stb.locX < srcLocL.length) {
    var loc = srcLocL[stb.locX];
    out.stbStop = Object.assign({}, stb, {
      locX: _findOrAppend(dstLocL, loc, _entityKey(loc)),
    });
  }
  if (jny.prodX != null && jny.prodX >= 0 && jny.prodX < srcProdL.length) {
    var prod = srcProdL[jny.prodX];
    out.prodX = _findOrAppend(dstProdL, prod, _entityKey(prod));
  }
  return out;
}

// Merge a 2h SSE push into the cached full-day board. Window (Soll-based, cap-
// aware): winTop = min(now+120, max Soll in push). In-window (Soll ≤ winTop) the
// push is authoritative — its entries (remapped into the cache index space)
// replace the cache's in-window entries; a cache entry absent from the push is
// dropped (HAFAS removed it = departed). The tail (Soll > winTop) is kept as-is.
// Merged list re-sorted by effective time. Returns a NEW board (pure).
export function reconcileBoard(cache, push, nowMin) {
  if (!cache || nowMin == null) return cache;
  var baseDate = cache.sD; // canonical day anchor; the merged board inherits it
  var pushJny = (push && push.jnyL) || [];
  var pushLocL = (push && push.common && push.common.locL) || [];
  var pushProdL = (push && push.common && push.common.prodL) || [];

  // Window top = min(now + the 2h SSE realtime window, max Soll the push
  // covers). SSE_BOARD_DUR is the SAME constant api.subscribeBoard uses, so the
  // reconcile's authoritative zone can never desync from what the server pushes.
  // now + Soll are both in the sD-frame (baseDate), so next-day entries (Soll
  // 1440+) fall in the tail instead of being wrongly dropped as departed.
  var winTop = nowMin + SSE_BOARD_DUR;
  var maxPushSoll = null;
  for (var i = 0; i < pushJny.length; i++) {
    var ps = _boardEntrySoll(pushJny[i], baseDate);
    if (ps != null && (maxPushSoll == null || ps > maxPushSoll)) maxPushSoll = ps;
  }
  if (maxPushSoll != null && maxPushSoll < winTop) winTop = maxPushSoll;

  // newLocL is append-only: _adoptEntry (via _findOrAppend) only appends new locs
  // to it, never removes. This is load-bearing for computeScopeActive, which
  // decides platform-scoping from locL geometry — within a reconcile the scope
  // decision can only go unfiltered->filtered, never flip back. (A TTL refetch in
  // _loadBoard replaces the board wholesale and re-evaluates scope from the fresh
  // locL; that path is self-healing, not covered by this append-only guarantee.)
  var newLocL = ((cache.common && cache.common.locL) || []).slice();
  var newProdL = ((cache.common && cache.common.prodL) || []).slice();

  var adopted = [];
  for (var j = 0; j < pushJny.length; j++) {
    var soll = _boardEntrySoll(pushJny[j], baseDate);
    if (soll == null || soll > winTop) continue; // only the authoritative zone
    adopted.push(_adoptEntry(pushJny[j], pushLocL, pushProdL, newLocL, newProdL));
  }

  var kept = [];
  var cacheJny = cache.jnyL || [];
  for (var k = 0; k < cacheJny.length; k++) {
    var cs = _boardEntrySoll(cacheJny[k], baseDate);
    if (cs == null || cs > winTop) kept.push(cacheJny[k]); // tail: untouched
    // in-window cache entries are dropped; `adopted` re-adds the ones still present
  }

  var merged = kept.concat(adopted);
  merged.sort(function (a, b) {
    var ea = boardEntryEff(a, baseDate);
    var eb = boardEntryEff(b, baseDate);
    if (ea == null) return eb == null ? 0 : 1;
    if (eb == null) return -1;
    return ea - eb;
  });
  return Object.assign({}, cache, {
    jnyL: merged,
    common: Object.assign({}, cache.common, { locL: newLocL, prodL: newProdL }),
  });
}

// Initial horizon: ~next hour, but at least the next upcoming departure so a
// sparse board never renders an empty slice while it has departures to show.
export function computeInitialHorizon(jnyL, nowMin, baseDate) {
  var h = nowMin + 60;
  var next = null;
  for (var i = 0; i < (jnyL || []).length; i++) {
    var e = boardEntryEff(jnyL[i], baseDate);
    if (e != null && e >= nowMin && (next == null || e < next)) next = e;
  }
  if (next != null && next > h) h = next;
  return h;
}

// Extend by 60 min, or jump to the next departure beyond the horizon if +60
// would reveal nothing new.
export function extendHorizon(jnyL, horizonMin, baseDate) {
  var h = horizonMin + 60;
  var next = null;
  for (var i = 0; i < (jnyL || []).length; i++) {
    var e = boardEntryEff(jnyL[i], baseDate);
    if (e != null && e > horizonMin && (next == null || e < next)) next = e;
  }
  if (next != null && next > h) h = next;
  return h;
}

// Any cached departure beyond the horizon? Drives the data-driven load-more end.
export function hasBeyondHorizon(jnyL, horizonMin, baseDate) {
  for (var i = 0; i < (jnyL || []).length; i++) {
    var e = boardEntryEff(jnyL[i], baseDate);
    if (e != null && e > horizonMin) return true;
  }
  return false;
}

// Shallow-copy the board with jnyL sliced to eff ≤ horizon (renderDepartures
// stays unchanged — it just receives the paginated slice).
export function sliceToHorizon(board, horizonMin, baseDate) {
  var jnyL = (board && board.jnyL) || [];
  return Object.assign({}, board, {
    jnyL: jnyL.filter(function (j) {
      var e = boardEntryEff(j, baseDate);
      return e != null && e <= horizonMin;
    }),
  });
}

// Should the board be scoped to a single platform (extId)? Decided purely from
// the common.locL geometry. locL reflects the station TOPOLOGY (equivalent
// platform locs), which HAFAS returns independent of the service level: a probe
// with a zero-departure window still lists the same-named sibling platforms. So
// the decision is stable across reconciles (locL is append-only there) AND across
// TTL refetches and quiet periods (weekends/nights) — reduced service thins jnyL,
// not locL. No frozen flag needed (the deliberate plan choice); only a HAFAS
// topology change could alter the decision, which self-heals on the next refetch.
// A platform stop (hasPlatform) always scopes. Otherwise: the chosen extId's loc
// ("self") must exist in the board AND a same-named sibling platform (self.name,
// different extId) must sit > 1 m away. Same-name is anchored to the board's own
// self-loc name (NOT the passed-in loc.name — that mismatch was the only real
// defect of the old inline logic): it separates sibling platforms (which share a
// name, e.g. all "Wiesloch-Walldorf Bahnhof") from unrelated stops that HAFAS
// also lists in locL. self absent from locL -> false (show all, never an empty
// board for a refetch board that carries a different loc representation).
export function computeScopeActive(board, hasPlatform, filterExtId) {
  if (!filterExtId) return false;
  if (hasPlatform) return true;
  var locL = ((board && board.common) || {}).locL || [];
  var self = null;
  for (var i = 0; i < locL.length; i++) {
    if (locL[i].extId === filterExtId) {
      self = locL[i];
      break;
    }
  }
  if (!self || !self.crd) return false;
  for (var k = 0; k < locL.length; k++) {
    var l = locL[k];
    if (l.extId === filterExtId || !l.crd || l.name !== self.name) continue;
    var dlat = (Math.abs((l.crd.y || 0) - (self.crd.y || 0)) / 1e6) * 111000;
    var dlon = (Math.abs((l.crd.x || 0) - (self.crd.x || 0)) / 1e6) * 111000 * 0.65;
    if (Math.sqrt(dlat * dlat + dlon * dlon) > 1) return true;
  }
  return false;
}

// Shallow-copy the board with jnyL filtered to the chosen platform (extId), or
// the original board when not scoping. Number.isInteger bounds: a manipulated or
// non-integer stbStop.locX from the HAFAS response would otherwise reach
// locL[idx].extId and throw a TypeError, aborting the board render.
export function scopedBoard(board, scopeActive, filterExtId) {
  if (!scopeActive || !filterExtId) return board;
  var jnyL = (board && board.jnyL) || [];
  var locL = ((board && board.common) || {}).locL || [];
  return Object.assign({}, board, {
    jnyL: jnyL.filter(function (j) {
      var stb = j.stbStop || {};
      var idx = stb.locX != null ? stb.locX : -1;
      return (
        Number.isInteger(idx) && idx >= 0 && idx < locL.length && locL[idx].extId === filterExtId
      );
    }),
  });
}

// Attach the server's per-row Steig tags (a `platforms` array aligned to jnyL)
// onto each jny as `_platformExtId`, so reconcile/dedup/line-filter carry the
// tag WITH the row (a fragile parallel array would desync when reconcileBoard
// rebuilds jnyL). Marks the board `_platformTagged` so platformScopedBoard
// knows to filter it. No-op for a board without `platforms` (ordinary stop) —
// the initial REST board is untagged; the first SSE push carries the tags.
export function annotatePlatforms(board) {
  if (!board || !Array.isArray(board.platforms)) return board;
  var jnyL = board.jnyL || [];
  for (var i = 0; i < jnyL.length; i++) {
    jnyL[i]._platformExtId = board.platforms[i] == null ? null : board.platforms[i];
  }
  board._platformTagged = true;
  return board;
}

// Filter the board to a single Steig using the server's per-row platformExtId
// tags (set only for multi-Steig "Drehscheibe" stops, where the HAFAS board is
// byte-identical for both Steige and locX-based scopedBoard can't separate
// them). Fail-open: a row tagged null/undefined (Steig not yet resolved) is
// kept on BOTH Steige — never hide a real departure. No-op for boards the
// server did not tag (`_platformTagged` falsy) so ordinary stops stay
// byte-identical.
export function platformScopedBoard(board, filterExtId) {
  if (!board || !board._platformTagged || !filterExtId) return board;
  var jnyL = board.jnyL || [];
  return Object.assign({}, board, {
    jnyL: jnyL.filter(function (j) {
      var p = j._platformExtId;
      return p == null || p === filterExtId;
    }),
  });
}

// True when a Steig-tagged board is open but NOT actually filtered to the opened
// Steig: the board carries platform tags (_platformTagged) yet no shown row is
// positively assigned to this Steig (every row fails open with _platformExtId
// null → shown on both Steige). Then the list mixes both Steige and the client
// surfaces a hint so the user knows the departures are not Steig-filtered, rather
// than trusting a silently no-op filter. Expects the SCOPED board (post
// platformScopedBoard), which keeps only null-tagged + own-Steig rows — so "no
// row === filterExtId" means every shown row is unresolved. No-op (false) for an
// untagged/ordinary board, without a filter extId, and for an empty board (a
// genuinely empty Steig is "no departures", not "unknown").
export function platformHintActive(board, filterExtId) {
  if (!board || !board._platformTagged || !filterExtId) return false;
  var jnyL = board.jnyL || [];
  if (jnyL.length === 0) return false;
  return !jnyL.some(function (j) {
    return j._platformExtId === filterExtId;
  });
}

// cause moved it. Single write path — every horizon mutation goes through here.
// The live value stays numeric (the dump serialises a non-finite horizon as a
// string sentinel at read time, not here).
function _setHorizon(isArr, val, cause) {
  var from = isArr ? state._stationArrHorizon : state._stationDepHorizon;
  if (isArr) state._stationArrHorizon = val;
  else state._stationDepHorizon = val;
  _pushHorizonLog({
    t: Date.now(),
    board: isArr ? 'arr' : 'dep',
    from: from,
    to: val,
    cause: cause,
  });
}

// === UI MODULE ===

function _createStateItem(cls, text, ariaLabel) {
  var li = document.createElement('li');
  li.className = cls;
  if (ariaLabel) li.setAttribute('aria-label', ariaLabel);
  if (text) li.textContent = text;
  return li;
}

export var ui = {
  panel: null,
  detailLine: null,
  detailDir: null,
  detailDelay: null,
  stopList: null,
  departureList: null,

  init: function () {
    this.panel = document.getElementById('detail-panel');
    this.detailLine = document.getElementById('detail-line');
    this.detailDir = document.getElementById('detail-direction');
    this.detailDelay = document.getElementById('detail-delay');
    this.stopList = document.getElementById('stop-list');
    this.departureList = document.getElementById('departure-list');

    document.getElementById('detail-back').addEventListener('click', function () {
      state._userInteractionSeq++;
      if (urlState._pushCount > 0) {
        history.back();
      } else {
        ui.closePanel();
      }
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        var aboutDlg = document.getElementById('about-dialog');
        if (aboutDlg && aboutDlg.open) return;
        if (state.panelState !== 'hidden') {
          state._userInteractionSeq++;
          ui.closePanel();
        }
      }
    });

    document.getElementById('tab-stops').addEventListener('click', function () {
      state._userInteractionSeq++;
      ui.switchTab('stops');
    });
    document.getElementById('tab-departures').addEventListener('click', function () {
      state._userInteractionSeq++;
      ui.switchTab('departures');
    });
    document.getElementById('tab-arrivals').addEventListener('click', function () {
      state._userInteractionSeq++;
      ui.switchTab('arrivals');
    });

    this.initBottomSheet();
    this.initJourneyActions();
    this.initSwipeTabs();

    document.getElementById('detail-share').addEventListener('click', function (e) {
      e.stopPropagation();
      if (state._cancelMapClick) state._cancelMapClick();
      ui.share();
    });
  },

  _disableFollow: function () {
    state.followBus = false;
    state._followPanning = false;
    clearTimeout(state._followPanTimeout);
    var btn = document.getElementById('btn-follow');
    if (btn) {
      btn.classList.remove('action-btn--active');
      btn.setAttribute('aria-pressed', 'false');
    }
    ui._updateFollowUrl();
  },

  _updateFollowUrl: function () {
    var params = urlState.parse();
    if (state.followBus) {
      params.follow = '1';
    } else {
      delete params.follow;
    }
    urlState.replace(params);
  },

  _updateFollowButton: function () {
    var btn = document.getElementById('btn-follow');
    if (btn) {
      btn.classList.toggle('action-btn--active', state.followBus);
      btn.setAttribute('aria-pressed', String(state.followBus));
    }
  },

  showVersionUpdateBanner: function () {
    var banner = document.getElementById('version-banner');
    if (!banner || !banner.hidden) return;
    banner.hidden = false;
    var reloadBtn = banner.querySelector('.version-banner__reload');
    var dismissBtn = banner.querySelector('.version-banner__dismiss');
    // Idempotent onclick assignment (not addEventListener): a dismissed banner
    // can be re-shown when a further deploy arrives — more so since a bf-cache
    // restore re-arms the prompt — and stacking listeners would fire the
    // handler once per prior show. Reassigning replaces.
    if (reloadBtn) {
      reloadBtn.onclick = function () {
        location.reload();
      };
    }
    if (dismissBtn) {
      dismissBtn.onclick = function () {
        banner.hidden = true;
      };
    }
  },

  showTerminalBanner: function () {
    var banner = document.getElementById('terminal-banner');
    if (!banner || !banner.hidden) return;
    banner.hidden = false;
    var reloadBtn = banner.querySelector('.version-banner__reload');
    if (reloadBtn) {
      // Idempotent assignment: the banner is now re-showable (hideTerminalBanner
      // dismisses it on reconnect), so a stacking addEventListener would
      // accumulate one reload handler per show. Reassigning onclick replaces.
      reloadBtn.onclick = function () {
        location.reload();
      };
    }
  },

  hideTerminalBanner: function () {
    var b = document.getElementById('terminal-banner');
    if (b) b.hidden = true;
  },

  updateSseState: function (s) {
    var el = document.getElementById('sse-state-indicator');
    if (el) el.setAttribute('data-state', s);
  },

  initJourneyActions: function () {
    document.getElementById('btn-follow').addEventListener('click', function () {
      state.followBus = !state.followBus;
      ui._updateFollowButton();
      ui._updateFollowUrl();
      announce(state.followBus ? t('follow_active') : t('follow_inactive'));
      if (state.followBus && state.selectedJid) {
        if (state._notStartedJid) {
          var jData = state.selectedJourneyData;
          if (jData) {
            var jStopL = (jData.journey || {}).stopL || [];
            var jLocL = (jData.common || {}).locL || [];
            if (jStopL.length > 0) {
              var fLoc = jLocL[jStopL[0].locX] || {};
              if (fLoc.crd && fLoc.crd.y && fLoc.crd.x) {
                state.map.panTo([fLoc.crd.y / 1e6, fLoc.crd.x / 1e6], { duration: 1 });
              }
            }
          }
        } else {
          var entry = findVehicleEntry(state.selectedJid);
          if (entry) {
            var target = L.latLng(entry.data.lat, entry.data.lon);
            var dist = state.map.getCenter().distanceTo(target);
            if (dist > 5) {
              state._followPanning = true;
              if (dist > 3000) {
                state.map.setView(target, state.map.getZoom(), { animate: false });
                state._followPanning = false;
              } else {
                state.map.panTo(target, { duration: Math.min(dist / 500, 2) });
                state.map.once('moveend', function () {
                  state._followPanning = false;
                });
                clearTimeout(state._followPanTimeout);
                state._followPanTimeout = setTimeout(function () {
                  state._followPanning = false;
                }, 2500);
              }
            }
          }
        }
      }
    });

    document.getElementById('btn-fitroute').addEventListener('click', function () {
      if (!state.routeCoords || state.routeCoords.length < 2) return;
      ui._disableFollow();

      var panelRect = document.getElementById('detail-panel').getBoundingClientRect();
      var isDesktop = window.innerWidth >= 1024;
      var opts = { maxZoom: 16 };
      if (isDesktop) {
        opts.paddingBottomRight = [panelRect.width + 30, 30];
        opts.paddingTopLeft = [30, 30];
      } else {
        var bottomPad = Math.max(
          30,
          Math.min(window.innerHeight * 0.55, window.innerHeight - panelRect.top + 30),
        );
        opts.paddingBottomRight = [30, bottomPad];
        opts.paddingTopLeft = [30, 80];
      }

      state._navigating = true;
      state.map.fitBounds(L.latLngBounds(state.routeCoords), opts);
      state.map.once('moveend', function () {
        state._navigating = false;
      });
      setTimeout(function () {
        state._navigating = false;
      }, 3000);
    });
  },

  initSwipeTabs: function () {
    var content = document.getElementById('detail-content');
    if (!content) return;
    var startX = 0,
      startY = 0,
      active = false,
      captured = false;

    content.addEventListener('pointerdown', function (e) {
      if (!e.isPrimary || state._tabMode !== 'station') {
        active = false;
        captured = false;
        return;
      }
      startX = e.clientX;
      startY = e.clientY;
      active = true;
      captured = false;
    });

    content.addEventListener('pointermove', function (e) {
      if (!active || !e.isPrimary) return;
      var absDx = Math.abs(e.clientX - startX),
        absDy = Math.abs(e.clientY - startY);
      if (!captured) {
        if (absDx < 10 && absDy < 10) return;
        if (absDx <= absDy * 1.5) {
          active = false;
          return;
        }
        captured = true;
        try {
          content.setPointerCapture(e.pointerId);
        } catch (_) {}
      }
    });

    content.addEventListener('pointerup', function (e) {
      if (!active || !e.isPrimary) {
        active = false;
        captured = false;
        return;
      }
      var dx = e.clientX - startX;
      active = false;
      captured = false;
      try {
        content.releasePointerCapture(e.pointerId);
      } catch (_) {}
      if (state._tabMode !== 'station') return;
      if (Math.abs(dx) < 30) return;
      state._userInteractionSeq++;
      if (dx < 0 && state._activeTab === 'departures') ui.switchTab('arrivals');
      else if (dx > 0 && state._activeTab === 'arrivals') ui.switchTab('departures');
    });

    content.addEventListener('pointercancel', function (e) {
      active = false;
      captured = false;
      try {
        content.releasePointerCapture(e.pointerId);
      } catch (_) {}
    });
    content.addEventListener('lostpointercapture', function () {
      active = false;
      captured = false;
    });
  },

  initBottomSheet: function () {
    var handle = this.panel.querySelector('.detail-handle');
    var header = this.panel.querySelector('.detail-header');
    var startY = 0,
      startX = 0,
      startHeight = 0,
      isDown = false,
      isDragging = false;

    function onDown(e) {
      if (!e.isPrimary) return;
      if (e.target.closest('button, a')) return;
      isDown = true;
      startY = e.clientY;
      startX = e.clientX;
      startHeight = ui.panel.offsetHeight;
      isDragging = false;
      e.currentTarget.setPointerCapture(e.pointerId);
      if (state._cancelMapClick) state._cancelMapClick();
    }
    function onMove(e) {
      if (!e.isPrimary || !isDown) return;
      var dy = e.clientY - startY;
      var absDy = Math.abs(dy);
      var absDx = Math.abs(e.clientX - startX);

      if (!isDragging) {
        if (absDy < 10) return;
        if (absDx > absDy) return;
        var content = document.getElementById('detail-content');
        if (content && content.contains(e.target)) {
          if (content.scrollTop > 0) return;
          if (dy < 0) return;
        }
        isDragging = true;
        ui.panel.classList.remove(
          'detail-panel--collapsed',
          'detail-panel--half',
          'detail-panel--open',
        );
        ui.panel.style.height = startHeight + 'px';
        ui.panel.style.transition = 'none';
      }
      var dragDy = startY - e.clientY;
      var newHeight = Math.max(72, Math.min(window.innerHeight * 0.9, startHeight + dragDy));
      ui.panel.style.height = newHeight + 'px';
    }
    function onUp(e) {
      if (!e.isPrimary || !isDragging) {
        isDown = false;
        return;
      }
      isDown = false;
      isDragging = false;
      ui.panel.style.transition = '';
      var currentHeight = ui.panel.offsetHeight;
      var viewH = window.innerHeight;
      var ratio = currentHeight / viewH;

      if (ratio < 0.25) {
        ui.setPanelState('collapsed');
      } else if (ratio < 0.75) {
        ui.setPanelState('half');
      } else {
        ui.setPanelState('open');
      }
    }
    function onCancel(e) {
      if (!e.isPrimary) return;
      isDown = false;
      isDragging = false;
      ui.panel.style.transition = '';
    }

    handle.addEventListener('pointerdown', onDown);
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onCancel);
    handle.addEventListener('lostpointercapture', onCancel);
    header.addEventListener('pointerdown', onDown);
    header.addEventListener('pointermove', onMove);
    header.addEventListener('pointerup', onUp);
    header.addEventListener('pointercancel', onCancel);
    header.addEventListener('lostpointercapture', onCancel);
  },

  setPanelState: function (newState) {
    state.panelState = newState;
    this.panel.classList.remove(
      'detail-panel--collapsed',
      'detail-panel--half',
      'detail-panel--open',
    );
    this.panel.setAttribute('aria-expanded', newState === 'open' ? 'true' : 'false');
    this.panel.style.height = '';

    if (newState === 'hidden') {
      if (state.followBus) ui._disableFollow();
    }

    if (newState === 'hidden') {
      this.panel.inert = true;
    } else {
      this.panel.inert = false;
      if (newState === 'collapsed') {
        this.panel.classList.add('detail-panel--collapsed');
      } else if (newState === 'half') {
        this.panel.classList.add('detail-panel--half');
      } else if (newState === 'open') {
        this.panel.classList.add('detail-panel--open');
      }
    }
  },

  _hideStopSources: function () {
    var el = document.getElementById('stop-sources');
    if (!el) return;
    el.hidden = true;
    el.replaceChildren();
  },

  _renderStopSources: function (loc) {
    var el = document.getElementById('stop-sources');
    if (!el) return;
    var group = (loc && _stopSourceGroups.get(loc)) || [];
    if (!group.length && loc && loc.alternates && loc.alternates.length) {
      group = [loc].concat(loc.alternates);
    }
    if (group.length < 2) {
      el.hidden = true;
      el.replaceChildren();
      return;
    }
    _stopSourceGroups.set(loc, group);
    el.replaceChildren();
    var self = this;
    var activeSource = String(loc.source || '');
    group.forEach(function (entry) {
      var entrySource = String(entry.source || '');
      var active = entry.lid === loc.lid && entrySource === activeSource;
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'stop-source-btn' + (active ? ' stop-source-btn--active' : '');
      btn.textContent = sourceLabel(entry.source) + stopPlatformSuffix(entry);
      btn.title = entry.name || '';
      btn.addEventListener('click', function () {
        if (active) return;
        _stopSourceGroups.set(entry, group);
        self.showStationBoard(entry, true);
      });
      el.appendChild(btn);
    });
    el.hidden = false;
  },

  closePanel: function () {
    this.setPanelState('hidden');
    this._hideStopSources();
    clearTimeout(state._stopProgressTimer);
    state._stopProgressTimer = null;
    state.selectedJid = null;
    state.selectedJourneyData = null;
    state.selectedStop = null;
    state._notStartedJid = null;
    state._notStartedSince = 0;
    state._notStartedLastPoll = 0;
    state._selectedHadPosJid = null;
    state._endedJid = null;
    // Tear down the stationboard cache so the TTL ticker can't refetch a closed
    // panel (its guard requires _stationDepData/selectedStop) and a late fetch
    // .then discards via the capturedLid guard. data=null resets the "loaded" flag.
    state._stationDepData = null;
    state._stationArrData = null;
    state._stationDepFetchedAt = null;
    state._stationArrFetchedAt = null;
    state._stationDepRetryAt = 0;
    state._stationArrRetryAt = 0;
    _setHorizon(false, 0, 'close');
    _setHorizon(true, 0, 'close');
    state._lastDepSig = null;
    state._lastArrSig = null;
    // Tell the SSE stream we no longer have a selection, so the
    // server stops shipping journey/stationboard events for this subscriber.
    api.selectStream('none').catch(function () {});
    if (state._selectedStopMarker) {
      state._selectedStopMarker.remove();
      state._selectedStopMarker = null;
    }
    markers.highlightSelected(null);
    this.clearRoute();
    document.getElementById('journey-actions').hidden = true;
    urlState.saveMapPosition();
  },

  clearRoute: function () {
    if (state.routeLayer) {
      state.routeLayer.remove();
      state.routeLayer = null;
    }
    state.routeStopMarkers.forEach(function (m) {
      m.remove();
    });
    state.routeStopMarkers = [];
    state.routeCoords = null;
  },

  selectJourney: function (vehicle, skipHistory) {
    if (state._cancelMapClick) state._cancelMapClick();
    state._navigating = true;
    ui._disableFollow();
    ui._hideStopSources();
    state._notStartedJid = null;
    state._notStartedSince = 0;
    state._notStartedLastPoll = 0;
    state._selectedHadPosJid = null;
    state._endedJid = null;
    state.selectedJid = vehicle.jid;
    state.selectedStop = null;
    if (state._selectedStopMarker) {
      state._selectedStopMarker.remove();
      state._selectedStopMarker = null;
    }
    // Subscribe the SSE stream up front, independent of the one-shot getJourney
    // below. If that fetch rejects (HAFAS blip / rate-limit) its .catch used to
    // leave the journey unsubscribed, so no per-tick push ever arrived and the
    // panel never transitioned to live/ended until a reconnect. Subscribing
    // here lets _applyJourneyPayload recover regardless of the fetch outcome.
    api.selectStream('journey', vehicle.jid).catch(function () {});
    markers.highlightSelected(vehicle.jid);
    if (!skipHistory) {
      var center = state.map.getCenter();
      var zoom = state.map.getZoom();
      urlState.push({
        jid: vehicle.jid,
        lat: center.lat.toFixed(5),
        lon: center.lng.toFixed(5),
        z: zoom,
      });
    }
    setTimeout(function () {
      state._navigating = false;
    }, 600);

    document.getElementById('journey-actions').hidden = true;

    this.detailLine.textContent = vehicle.lineFull || vehicle.line;
    this.detailDir.textContent = vehicle.direction;

    var cls = getDelayClass(vehicle.delay);
    this.detailDelay.textContent = getDelayText(vehicle.delay);
    this.detailDelay.className = 'detail-delay-badge detail-delay-badge--' + cls;

    this.setTabMode('journey');
    this.stopList.replaceChildren(_createStateItem('loading-spinner', '', t('loading_stops')));
    this.switchTab('stops');
    if (state.panelState === 'hidden' || state.panelState === 'collapsed') {
      this.setPanelState('half');
    }

    api
      .getJourney(vehicle.jid, { userInitiated: true })
      .then(function (data) {
        state.selectedJourneyData = data;
        ui.renderJourneyStops(data);
        ui.drawRoute(data, vehicle);
        announce(t('route_loaded', { line: vehicle.line }));
      })
      .catch(function (err) {
        if (err.name === 'AbortError') return;
        ui.stopList.replaceChildren(_createStateItem('empty-state', t('route_unavailable')));
      });
  },

  // Build the stop time display inside `timesEl`. Handles three cases:
  //   start stop (only departure), end stop (only arrival), intermediate.
  // For intermediate stops with realtime dwell >= 1 min the arrival and
  // departure are stacked on two lines (each with its own planned/real and
  // delay badge); otherwise a single time row is shown.
  _populateStopTimes: function (timesEl, stop) {
    timesEl.replaceChildren();

    var hasArr = !!(stop.aTimeS || stop.aTimeR);
    var hasDep = !!(stop.dTimeS || stop.dTimeR);
    var aDelay = calcDelay(stop.aTimeS, stop.aTimeR);
    var dDelay = calcDelay(stop.dTimeS, stop.dTimeR);

    // Detect realtime dwell (>= 1 min between real arrival and real departure).
    var dwell = null;
    if (hasArr && hasDep && stop.aTimeR && stop.dTimeR) {
      var aR = parseHafasTimeToMin(stop.aTimeR);
      var dR = parseHafasTimeToMin(stop.dTimeR);
      if (aR !== null && dR !== null) {
        var diff = dR - aR;
        if (diff < -720) diff += 1440;
        else if (diff > 720) diff -= 1440;
        if (diff >= 1) dwell = diff;
      }
    }

    if (hasArr && hasDep && dwell !== null) {
      // Two-line layout: arrival above, departure below, both with their own delay.
      timesEl.classList.add('stop-times--split');
      var arrRow = ui._buildStopTimeRow(stop.aTimeS, stop.aTimeR, aDelay, t('stop_arrival_label'));
      arrRow.classList.add('stop-time-row--arrival');
      timesEl.appendChild(arrRow);
      var depRow = ui._buildStopTimeRow(
        stop.dTimeS,
        stop.dTimeR,
        dDelay,
        t('stop_departure_label'),
      );
      depRow.classList.add('stop-time-row--departure');
      depRow.setAttribute('aria-label', t('stop_dwell_aria', { n: dwell }));
      timesEl.appendChild(depRow);
    } else {
      // Single row: prefer departure side for intermediates and starts; fall
      // back to arrival side for end stops or when only arrival is set.
      timesEl.classList.remove('stop-times--split');
      var timeS, timeR, rowDelay;
      if (hasDep) {
        timeS = stop.dTimeS;
        timeR = stop.dTimeR;
        rowDelay = dDelay !== null ? dDelay : aDelay;
      } else {
        timeS = stop.aTimeS;
        timeR = stop.aTimeR;
        rowDelay = aDelay;
      }
      if (timeS || timeR) {
        var row = ui._buildStopTimeRow(timeS, timeR, rowDelay, null);
        row.classList.add('stop-time-row--single');
        timesEl.appendChild(row);
      }
    }
  },

  // Build one time-row element: planned/real times plus an optional delay badge.
  // `label` (when given) is rendered as a small prefix for split rows.
  _buildStopTimeRow: function (timeS, timeR, delay, label) {
    var row = document.createElement('span');
    row.className = 'stop-time-row';

    if (label) {
      var lbl = document.createElement('span');
      lbl.className = 'stop-time-label';
      lbl.textContent = label;
      row.appendChild(lbl);
    }

    if (timeR && timeS && timeR !== timeS) {
      var planned = document.createElement('span');
      planned.className = 'stop-time-planned';
      planned.textContent = formatTime(timeS);
      row.appendChild(planned);
      var real = document.createElement('span');
      real.className = 'stop-time-real';
      real.textContent = formatTime(timeR);
      row.appendChild(real);
    } else if (timeS || timeR) {
      var only = document.createElement('span');
      only.className = 'stop-time-only';
      only.textContent = formatTime(timeR || timeS);
      row.appendChild(only);
    }

    if (delay !== null && delay !== undefined && delay !== 0) {
      var badge = document.createElement('span');
      badge.className = 'stop-delay stop-delay--' + getDelayClass(delay);
      badge.textContent = getDelayText(delay);
      row.appendChild(badge);
    }

    return row;
  },

  // Server "now" in fractional minutes-of-day: the last HAFAS server time plus
  // the wall-clock elapsed since. Shared by every stop time comparison
  // (rendered "passed" dots, per-tick delay patch, progress line) so the
  // initial render and the per-tick updates agree — a rounded vs fractional
  // "now" used to flip a boundary stop's passed state between the two.
  _nowMin: function () {
    var elapsedMs = state.serverTimeStamp ? Date.now() - state.serverTimeStamp : 0;
    return (state.serverTimeMin || 0) + elapsedMs / 60000;
  },

  renderJourneyStops: function (data) {
    var journey = data.journey || {};
    var rawStopL = journey.stopL || [];
    var common = data.common || {};
    var locL = common.locL || [];
    var stopL = collapseReplacementStops(common, rawStopL);

    var oldMsgContainer = this.stopList.parentNode.querySelector('.journey-msg-container');
    if (oldMsgContainer) oldMsgContainer.remove();

    var progressEl = document.getElementById('stop-progress');
    while (this.stopList.firstChild) {
      if (this.stopList.firstChild === progressEl) break;
      this.stopList.removeChild(this.stopList.firstChild);
    }
    if (!progressEl) {
      progressEl = document.createElement('div');
      progressEl.className = 'stop-list-progress';
      progressEl.id = 'stop-progress';
      this.stopList.appendChild(progressEl);
    }

    var platformLabel = _journeyPlatformPrefix(data);
    var msgs = extractHafasMessages(common, journey.msgL, rawStopL);
    var stopChanges = summarizeStopChanges(common, rawStopL);
    var replacedSet = Object.create(null);
    stopChanges.replaced.forEach(function (name) {
      replacedSet[name] = true;
    });
    var omittedStops = stopChanges.cancelled.filter(function (name) {
      return !replacedSet[name];
    });
    var hasOmittedStops = omittedStops.length > 0;
    var banners = msgs.journeyLevel.filter(function (m) {
      return m.code !== HAFAS_PARTIAL_CANCELLATION_CODE || hasOmittedStops;
    });
    if (omittedStops.length > 0) {
      banners.push({
        text: t('journey_cancelled_stops', { stops: omittedStops.join(', ') }),
        kind: 'cancelled',
      });
    }
    if (stopChanges.changed.length > 0) {
      banners.push({
        text: t('journey_changed_stops', { stops: stopChanges.changed.join(', ') }),
        kind: 'changed',
      });
    }
    if (banners.length > 0) {
      var msgContainer = document.createElement('div');
      msgContainer.className = 'journey-msg-container';
      banners.forEach(function (m) {
        var div = document.createElement('div');
        div.className = 'journey-msg-banner' + (m.kind ? ' journey-msg-banner--' + m.kind : '');
        var span = document.createElement('span');
        span.className = 'journey-msg-text';
        span.textContent = m.text;
        div.appendChild(span);
        msgContainer.appendChild(div);
      });
      ui.stopList.parentNode.insertBefore(msgContainer, ui.stopList);
    }

    var cumulativeDayOffset = 0;
    var prevStopMin = null;
    var shownMsgLocX = Object.create(null);

    stopL.forEach(function (stop, idx) {
      var locIdx = stop.locX != null ? stop.locX : -1;
      var loc = locIdx >= 0 && locIdx < locL.length ? locL[locIdx] : {};

      var isChanged = !!stop.isChanged;
      var isCancelled = !!(stop.dCncl || stop.aCncl || stop.isCncl);
      var isAdditional = !!stop.isAdd && !isChanged && !stop.isReplacement;

      var li = document.createElement('li');
      li.className =
        'stop-item' +
        (isChanged ? ' stop-item--changed' : '') +
        (isCancelled ? ' stop-item--cancelled' : '') +
        (isAdditional ? ' stop-item--additional' : '');

      var dot = document.createElement('div');
      dot.className = 'stop-dot';
      var depTime = stop.dTimeR || stop.dTimeS || stop.aTimeR || stop.aTimeS;
      if (depTime && state.serverTimeMin !== null) {
        var stopMin = parseHafasTimeToMin(depTime);
        var nowMin = ui._nowMin();
        if (stopMin !== null) {
          if (nowMin > 1080 && stopMin < 360) stopMin += 1440;
          if (nowMin < 360 && stopMin > 1080) stopMin -= 1440;
          if (stopMin <= nowMin) {
            dot.classList.add('stop-dot--passed');
          }
        }
      }

      var info = document.createElement('div');
      info.className = 'stop-info';

      var nameEl = document.createElement('div');
      nameEl.className = 'stop-name';
      nameEl.textContent = loc.name || t('stop_fallback', { idx: idx + 1 });

      var platform = _journeyStopPlatform(stop);
      if (platform.current) {
        var platformEl = document.createElement('div');
        platformEl.className = 'stop-platform';
        if (platform.from) {
          platformEl.classList.add('stop-platform--changed');
          platformEl.textContent = platformLabel + ' ' + platform.from + ' → ' + platform.current;
        } else {
          platformEl.textContent = platformLabel + ' ' + platform.current;
        }
        info.appendChild(platformEl);
      }

      var timesEl = document.createElement('div');
      timesEl.className = 'stop-times';
      ui._populateStopTimes(timesEl, stop);

      var badgeTime = stop.dTimeS || stop.dTimeR || stop.aTimeS || stop.aTimeR || '';
      var dayOffset = getDayOffset(badgeTime);
      if (dayOffset > 0) {
        cumulativeDayOffset = dayOffset;
      } else if (cumulativeDayOffset === 0 && idx > 0 && badgeTime) {
        var curStopMin = parseHafasTimeToMin(badgeTime);
        if (prevStopMin !== null && curStopMin !== null && prevStopMin > 720 && curStopMin < 360) {
          cumulativeDayOffset = 1;
        }
      }
      if (badgeTime) {
        var curMin = parseHafasTimeToMin(badgeTime);
        if (curMin !== null) prevStopMin = curMin;
      }
      if (cumulativeDayOffset > 0) {
        var badge = document.createElement('span');
        badge.className = 'departure-day-badge';
        badge.textContent = t('day_offset_badge', { n: cumulativeDayOffset });
        badge.setAttribute('aria-label', t('day_offset_aria'));
        timesEl.appendChild(badge);
      }

      info.appendChild(nameEl);
      info.appendChild(timesEl);

      if (isChanged || isCancelled || isAdditional) {
        var statusEl = document.createElement('div');
        var statusClass = isChanged
          ? 'stop-status--changed'
          : isCancelled
            ? 'stop-status--cancelled'
            : 'stop-status--additional';
        statusEl.className = 'stop-status ' + statusClass;
        statusEl.textContent = isChanged
          ? t('stop_changed')
          : isCancelled
            ? t('stop_cancelled')
            : t('stop_additional');
        info.appendChild(statusEl);
      }

      var stopLocX = stop.locX != null ? stop.locX : -1;
      if (!shownMsgLocX[stopLocX]) {
        var stopMsgs = msgs.perStopByLocX[stopLocX] || [];
        stopMsgs.forEach(function (m) {
          var msgEl = document.createElement('div');
          msgEl.className = 'stop-msg';
          msgEl.textContent = m.text;
          info.appendChild(msgEl);
        });
        if (stopMsgs.length) shownMsgLocX[stopLocX] = true;
      }

      li.appendChild(dot);
      li.appendChild(info);

      if (loc.lid) {
        nameEl.style.cursor = 'pointer';
        nameEl.style.textDecoration = 'underline';
        nameEl.style.textDecorationColor = 'var(--color-ontime)';
        nameEl.style.textUnderlineOffset = '2px';
        nameEl.addEventListener('click', function (e) {
          e.stopPropagation();
          state._navigating = true;
          state.map.setView([loc.crd.y / 1e6, loc.crd.x / 1e6], 16);

          var cachedStop = null;
          var locExtId = loc.extId || '';
          var locLat = loc.crd.y / 1e6;
          var locLon = loc.crd.x / 1e6;
          if (locExtId) {
            state.allStops.forEach(function (entry) {
              if (!cachedStop && entry.data.extId === locExtId) cachedStop = entry.data;
            });
          }
          if (!cachedStop) {
            state.allStops.forEach(function (entry) {
              var s = entry.data;
              if (
                s.name === loc.name ||
                (Math.abs(s.lat - locLat) < 0.002 &&
                  Math.abs(s.lon - locLon) < 0.002 &&
                  s.name.indexOf(loc.name.split(',')[0]) >= 0)
              ) {
                if (!cachedStop || !cachedStop.platform) cachedStop = s;
              }
            });
          }

          if (cachedStop) {
            ui.showStationBoard(cachedStop);
          } else {
            ui.showStationBoard({
              name: loc.name || '?',
              lid: loc.lid,
              lat: locLat,
              lon: locLon,
              extId: '',
              platform: '',
            });
          }
        });
      }

      ui.stopList.insertBefore(li, document.getElementById('stop-progress'));
    });

    state._currentStopL = stopL;
    state._renderedStopSig = ui._stopSig(stopL);
    // Re-arm a single deferred progress paint. Store + clear the handle so a
    // rapid re-render can't stack timers and so closePanel can cancel a pending
    // one; the selectedJid guard is the backstop for any other teardown path.
    clearTimeout(state._stopProgressTimer);
    state._stopProgressTimer = setTimeout(function () {
      state._stopProgressTimer = null;
      // Read the current stop list at fire time, not the captured `stopL`: a
      // rebuild within this 100 ms window (a front-prune tick) would otherwise
      // measure the freshly-built DOM rows against the previous stop set.
      if (state.selectedJid) ui.updateStopProgress(state._currentStopL);
    }, 100);
  },

  buildLineFilter: function (data) {
    var filterEl = document.getElementById('line-filter');
    var common = data.common || {};
    var prodL = common.prodL || [];
    var jnyL = data.jnyL || [];

    var lines = new Set();
    jnyL.forEach(function (jny) {
      var prod = prodL[jny.prodX] || {};
      if (prod.nameS) lines.add(prod.nameS);
    });

    if (lines.size <= 1) {
      filterEl.hidden = true;
      return;
    }

    filterEl.replaceChildren();
    filterEl.hidden = false;

    var activeFilter = state._activeTab === 'arrivals' ? state._arrFilter : state._depFilter;

    var allBtn = document.createElement('button');
    allBtn.className = 'filter-chip' + (activeFilter === null ? ' filter-chip--active' : '');
    allBtn.textContent = t('filter_all');
    allBtn.dataset.line = '';
    allBtn.addEventListener('click', function () {
      ui.applyLineFilter(null);
    });
    filterEl.appendChild(allBtn);

    var lang = (settings.current && settings.current.lang) || 'de';
    Array.from(lines)
      .sort(function (a, b) {
        return a.localeCompare(b, lang, { numeric: true });
      })
      .forEach(function (line) {
        var btn = document.createElement('button');
        btn.className = 'filter-chip' + (line === activeFilter ? ' filter-chip--active' : '');
        btn.textContent = line;
        btn.dataset.line = line;
        btn.addEventListener('click', function () {
          ui.applyLineFilter(line);
        });
        filterEl.appendChild(btn);
      });
  },

  hideLineFilter: function () {
    var filterEl = document.getElementById('line-filter');
    filterEl.hidden = true;
    filterEl.replaceChildren();
  },

  applyLineFilter: function (line) {
    var isArr = state._activeTab === 'arrivals';
    if (isArr) {
      state._arrFilter = line;
    } else {
      state._depFilter = line;
    }

    var filterEl = document.getElementById('line-filter');
    filterEl.querySelectorAll('.filter-chip').forEach(function (btn) {
      var isActive = (line === null && btn.dataset.line === '') || btn.dataset.line === line;
      btn.classList.toggle('filter-chip--active', isActive);
    });

    // Re-render through the shared path (scoped + sliced) so a filter click shows
    // exactly what the initial view showed (bug B). skipFilterRebuild keeps the
    // chip strip intact (no flicker / focus loss). _renderBoard's own `!data`
    // guard covers a tab whose board isn't loaded yet.
    ui._renderBoard(isArr ? 'ARR' : 'DEP', state._stationLoc, state._stationExtId, true);
  },

  _stopSig: function (stopL) {
    // Structural signature of the stop sequence, keyed on each stop's location
    // index plus its SCHEDULED time (fixed per stop; real/delay times are
    // excluded so a delay update never forces a rebuild). Detects when HAFAS
    // changes the set — e.g. prunes an already-passed stop from the front, or
    // swaps a stop on a reroute — which would otherwise misalign the positional
    // delay/passed patch in updateJourneyStopDelays against the DOM rows and
    // make two clients that first rendered at different times show the same stop
    // with different times / wrong passed dots.
    var parts = [];
    for (var i = 0; i < stopL.length; i++) {
      var s = stopL[i];
      var p = stopPlatforms(s);
      parts.push(
        (s.locX != null ? s.locX : '') +
          '@' +
          (s.dTimeS || s.aTimeS || '') +
          '@' +
          [
            p.arrivalScheduled,
            p.arrivalRealtime,
            p.departureScheduled,
            p.departureRealtime,
            s.platformFrom,
            s.platformTo,
            s.isChanged,
            s.isReplacement,
          ].join('/'),
      );
    }
    return stopL.length + '#' + parts.join('|');
  },

  updateJourneyStopDelays: function (data) {
    var journey = data.journey || {};
    var common = data.common || {};
    var stopL = collapseReplacementStops(common, journey.stopL || []);

    // If the stop set changed structurally since the DOM was built, the
    // positional patch below would write times/passed-state into misaligned
    // rows. Rebuild the rows to re-sync (renderJourneyStops resets the
    // signature); the next tick then patches the aligned list.
    if (ui._stopSig(stopL) !== state._renderedStopSig) {
      ui.renderJourneyStops(data);
      return;
    }

    var items = ui.stopList.querySelectorAll('.stop-item');

    var nowMin = ui._nowMin();

    for (var idx = 0; idx < Math.min(stopL.length, items.length); idx++) {
      var stop = stopL[idx];
      var item = items[idx];

      var dot = item.querySelector('.stop-dot');
      if (dot) {
        var depTime = stop.dTimeR || stop.dTimeS || stop.aTimeR || stop.aTimeS;
        if (depTime) {
          var stopMin = parseHafasTimeToMin(depTime);
          if (stopMin !== null) {
            if (nowMin > 1080 && stopMin < 360) stopMin += 1440;
            if (nowMin < 360 && stopMin > 1080) stopMin -= 1440;
            dot.classList.toggle('stop-dot--passed', stopMin <= nowMin);
          }
        }
      }

      var timesEl = item.querySelector('.stop-times');
      if (timesEl) {
        // Preserve any day-offset badge that was appended after the time rows
        // (it isn't time-dependent and would otherwise be lost on rebuild).
        var dayBadge = timesEl.querySelector('.departure-day-badge');
        ui._populateStopTimes(timesEl, stop);
        if (dayBadge) timesEl.appendChild(dayBadge);
      }

      // Delay badges are now rendered inside each time row by
      // `_populateStopTimes`. Remove any leftover stop-delay element that
      // sits as a direct child of stop-info from a previous render.
      var legacyDelay = item.querySelector('.stop-info > .stop-delay');
      if (legacyDelay) legacyDelay.remove();
    }
  },

  _clearStopTrack: function () {
    // Remove the connecting-line geometry so a stale route's line can't linger
    // behind an empty-state body (journey ended / cancelled / loading). The 1s
    // ticker keeps calling updateStopProgress with the previous _currentStopL
    // after such a transition, so this runs once the .stop-item list is gone.
    ui.stopList.style.removeProperty('--stop-track-top');
    ui.stopList.style.removeProperty('--stop-track-height');
  },

  updateStopProgress: function (stopL) {
    var progressEl = document.getElementById('stop-progress');
    if (!progressEl || !stopL || stopL.length < 2) {
      ui._clearStopTrack();
      return;
    }

    var items = ui.stopList.querySelectorAll('.stop-item');
    if (items.length === 0) {
      ui._clearStopTrack();
      return;
    }

    var listRect = ui.stopList.getBoundingClientRect();
    // Anchor the connecting line to the actual stop-dot centres instead of to
    // fixed pixel constants. A stop-item's height varies with its content
    // (single- vs two-row times, terminus, font size), so hardcoded offsets
    // drift and the line stops short of the final stop.
    var dotCenterY = function (item) {
      var dot = item.querySelector('.stop-dot') || item;
      var r = dot.getBoundingClientRect();
      return r.top - listRect.top + r.height / 2;
    };
    var firstY = dotCenterY(items[0]);
    var lastY = dotCenterY(items[items.length - 1]);

    var nowMin = ui._nowMin();

    var times = [];
    for (var i = 0; i < stopL.length; i++) {
      var s = stopL[i];
      var timeVal = s.dTimeR || s.dTimeS || s.aTimeR || s.aTimeS;
      var min = timeVal ? parseHafasTimeToMin(timeVal) : null;
      if (min !== null) {
        if (nowMin > 1080 && min < 360) min += 1440;
        if (nowMin < 360 && min > 1080) min -= 1440;
      }
      times.push(min);
    }

    var lastPassedIdx = -1;
    for (i = 0; i < times.length; i++) {
      if (times[i] !== null && times[i] <= nowMin) {
        lastPassedIdx = i;
      }
    }

    var currentY;
    if (lastPassedIdx < 0) {
      currentY = firstY;
    } else if (lastPassedIdx >= items.length - 1) {
      currentY = lastY;
    } else {
      var nextIdx = lastPassedIdx + 1;
      var lastTime = times[lastPassedIdx];
      var nextTime = times[nextIdx];
      var timeDiff = nextTime !== null && lastTime !== null ? nextTime - lastTime : 0;
      var progress = timeDiff > 0 ? (nowMin - lastTime) / timeDiff : 0;
      progress = Math.max(0, Math.min(1, progress));

      var lastDotY = dotCenterY(items[lastPassedIdx]);
      var nextDotY = dotCenterY(items[nextIdx]);
      currentY = lastDotY + (nextDotY - lastDotY) * progress;
    }

    // All measurements done; apply geometry last so no getBoundingClientRect
    // read follows a style write (avoids an extra forced layout on the 1s tick).
    // Grey track (.stop-list::before) spans first→last dot; the coloured bar
    // shares --stop-track-top and fills first dot → current position.
    ui.stopList.style.setProperty('--stop-track-top', firstY + 'px');
    ui.stopList.style.setProperty('--stop-track-height', Math.max(0, lastY - firstY) + 'px');
    progressEl.style.height = Math.max(0, currentY - firstY) + 'px';
  },

  drawRoute: function (data, vehicle) {
    this.clearRoute();
    var common = data.common || {};
    var polyL = common.polyL || [];
    var journey = data.journey || {};
    var locL = common.locL || [];
    var stopL = journey.stopL || [];

    if (polyL.length > 0 && polyL[0].crdEncYX) {
      var coords = decodePolyline(polyL[0].crdEncYX, 1e5);
      if (coords.length > 0) {
        var firstStop = stopL[0];
        if (firstStop) {
          var firstLoc = locL[firstStop.locX] || {};
          var expectedLat = firstLoc.crd && firstLoc.crd.y ? firstLoc.crd.y / 1e6 : null;
          var decodedLat = coords[0][0];
          if (expectedLat && Math.abs(decodedLat - expectedLat) > 1) {
            coords = decodePolyline(polyL[0].crdEncYX, 1e6);
          }
        }

        state.routeCoords = coords;
        state.routeLayer = L.layerGroup();
        if (state.selectedJid && vehicle && vehicle.lat && vehicle.lon) {
          document.getElementById('journey-actions').hidden = false;
        }

        var splitIdx = 0;
        if (vehicle && vehicle.lat && vehicle.lon) {
          var busLat = vehicle.lat;
          var busLon = vehicle.lon;
          var ppLocRefL = polyL[0].ppLocRefL || [];

          var nowMin = ui._nowMin();

          var lastPassedPolyIdx = 0;

          if (ppLocRefL.length > 0) {
            for (var si = 0; si < stopL.length; si++) {
              var s = stopL[si];
              var depTime = s.dTimeR || s.dTimeS || s.aTimeR || s.aTimeS;
              if (!depTime) continue;
              var stopMin = parseHafasTimeToMin(depTime);
              if (stopMin === null) continue;
              if (nowMin > 1080 && stopMin < 360) stopMin += 1440;
              if (nowMin < 360 && stopMin > 1080) stopMin -= 1440;
              if (stopMin <= nowMin) {
                for (var pi = 0; pi < ppLocRefL.length; pi++) {
                  if (ppLocRefL[pi].locX === s.locX) {
                    var candidateIdx = ppLocRefL[pi].ppIdx;
                    if (
                      typeof candidateIdx === 'number' &&
                      isFinite(candidateIdx) &&
                      candidateIdx >= 0 &&
                      candidateIdx < coords.length
                    ) {
                      lastPassedPolyIdx = candidateIdx;
                    }
                    break;
                  }
                }
              }
            }
          } else {
            for (var si2 = 0; si2 < stopL.length; si2++) {
              var s2 = stopL[si2];
              var depTime2 = s2.dTimeR || s2.dTimeS || s2.aTimeR || s2.aTimeS;
              if (!depTime2) continue;
              var stopMin2 = parseHafasTimeToMin(depTime2);
              if (stopMin2 === null) continue;
              if (nowMin > 1080 && stopMin2 < 360) stopMin2 += 1440;
              if (nowMin < 360 && stopMin2 > 1080) stopMin2 -= 1440;
              if (stopMin2 <= nowMin) {
                var stopLoc = locL[s2.locX] || {};
                var stopCrd = stopLoc.crd || {};
                if (stopCrd.y && stopCrd.x) {
                  var sLat = stopCrd.y / 1e6;
                  var sLon = stopCrd.x / 1e6;
                  var bestD = Infinity;
                  for (var pj = lastPassedPolyIdx; pj < coords.length; pj++) {
                    var d =
                      (coords[pj][0] - sLat) * (coords[pj][0] - sLat) +
                      (coords[pj][1] - sLon) * (coords[pj][1] - sLon);
                    if (d < bestD) {
                      bestD = d;
                      lastPassedPolyIdx = pj;
                    }
                  }
                }
              }
            }
          }

          var minDist = Infinity;
          for (var ci = lastPassedPolyIdx; ci < coords.length; ci++) {
            var dLat = coords[ci][0] - busLat;
            var dLon = coords[ci][1] - busLon;
            var dist = dLat * dLat + dLon * dLon;
            if (dist < minDist) {
              minDist = dist;
              splitIdx = ci;
            }
          }
          /* v8 ignore next -- unreachable: the minDist loop from lastPassedPolyIdx sets splitIdx on its first iteration (dist < Infinity), so splitIdx >= lastPassedPolyIdx always */
          if (splitIdx < lastPassedPolyIdx) splitIdx = lastPassedPolyIdx;
        }

        var passedCoords = coords.slice(0, splitIdx + 1);
        var remainCoords = coords.slice(splitIdx);

        if (passedCoords.length > 1) {
          L.polyline(passedCoords, {
            weight: 3,
            opacity: 0.5,
            className: 'route-passed',
          }).addTo(state.routeLayer);
        }
        if (remainCoords.length > 1) {
          L.polyline(remainCoords, {
            weight: 4,
            opacity: 0.7,
            dashArray: '8 5',
            className: 'route-remain',
          }).addTo(state.routeLayer);
        }
        state.routeLayer.addTo(state.map);
      }
    } else if (stopL.length >= 2) {
      var fallbackCoords = [];
      stopL.forEach(function (s) {
        var loc = s.locX >= 0 && s.locX < locL.length ? locL[s.locX] : {};
        if (loc.crd && loc.crd.y && loc.crd.x) {
          fallbackCoords.push([loc.crd.y / 1e6, loc.crd.x / 1e6]);
        }
      });
      if (fallbackCoords.length >= 2) {
        state.routeCoords = fallbackCoords;
        state.routeLayer = L.layerGroup();
        if (state.selectedJid && vehicle && vehicle.lat && vehicle.lon) {
          document.getElementById('journey-actions').hidden = false;
        }
        L.polyline(fallbackCoords, {
          color: '#00f5d4',
          weight: 3,
          opacity: 0.7,
          dashArray: '8 5',
          className: 'route-remain',
        }).addTo(state.routeLayer);
        state.routeLayer.addTo(state.map);
      }
    }

    stopL.forEach(function (stop) {
      var locIdx = stop.locX != null ? stop.locX : -1;
      var loc = locIdx >= 0 && locIdx < locL.length ? locL[locIdx] : {};
      if (!loc.crd) return;

      var lat = loc.crd.y / 1e6;
      var lon = loc.crd.x / 1e6;
      if (lat === 0 && lon === 0) return;

      var m = L.circleMarker([lat, lon], {
        radius: 7,
        fillOpacity: 1,
        weight: 2,
        interactive: true,
        className: 'route-stop-dot',
      }).addTo(state.map);

      m.bindTooltip(loc.name || '', {
        className: 'route-tooltip',
        direction: 'top',
        offset: [0, -8],
      });

      m.on('click', function () {
        if (!loc.lid) return;
        var cachedStop = null;
        var locExtId = loc.extId || '';
        if (locExtId) {
          state.allStops.forEach(function (entry) {
            if (!cachedStop && entry.data.extId === locExtId) {
              cachedStop = entry.data;
            }
          });
        }
        ui.showStationBoard(cachedStop || loc);
      });

      state.routeStopMarkers.push(m);
    });
  },

  // Restore a stop from a shared link. The share hash carries only the extId,
  // so the stop may lie outside the viewport-loaded stops cache. Resolve it
  // from the server-wide cache, then show the board and center the map.
  // `zoom` is the URL's zoom when the link carries a viewport; otherwise the
  // stop is shown close-in.
  showStopFromUrl: function (extId, tab, zoom) {
    if (!extId) return Promise.resolve();
    var seq = state._userInteractionSeq;
    var z = zoom || 16;
    var apply = function (stop) {
      if (state._userInteractionSeq !== seq) return;
      this.showStationBoard(stop, true);
      if (stop.lat && stop.lon) {
        state.map.setView([stop.lat, stop.lon], z);
        stopsLayer.loadAll(stop.lat, stop.lon, 5000);
      }
      if (tab === 'arr') this.switchTab('arrivals');
    }.bind(this);

    var found = null;
    state.allStops.forEach(function (s) {
      if (s.data.extId === extId) found = s.data;
    });
    if (found) {
      apply(found);
      return Promise.resolve();
    }
    // SEC-100: only a digits-only extId may become a synthetic LID.
    if (!/^\d+$/.test(extId)) return Promise.resolve();

    var synthetic = {
      name: '',
      lid: 'A=1@L=' + extId + '@',
      lat: 0,
      lon: 0,
      extId: extId,
      platform: '',
    };
    return api
      .searchStops(extId)
      .then(function (data) {
        var results = (data && data.results) || [];
        var match = null;
        for (var i = 0; i < results.length; i++) {
          if (String(results[i].extId) === extId) {
            match = results[i];
            break;
          }
        }
        apply(match || synthetic);
      })
      .catch(function () {
        apply(synthetic);
      });
  },

  showStationBoard: function (loc, skipHistory) {
    if (state._cancelMapClick) state._cancelMapClick();
    state._navigating = true;
    ui._disableFollow();
    this.clearRoute();
    state._notStartedJid = null;
    state._notStartedSince = 0;
    state._notStartedLastPoll = 0;
    state._selectedHadPosJid = null;
    state._endedJid = null;
    state.selectedJid = null;
    state.selectedJourneyData = null;
    state.selectedStop = loc;
    if (state._selectedStopMarker) {
      state._selectedStopMarker.remove();
      state._selectedStopMarker = null;
    }
    if (loc.lat && loc.lon) {
      state._selectedStopMarker = L.circleMarker([loc.lat, loc.lon], {
        radius: 9,
        fillOpacity: 1,
        weight: 2.5,
        interactive: false,
        className: 'stop-marker-selected',
      }).addTo(state.map);
    }
    markers.highlightSelected(null);
    if (!skipHistory && loc.extId) {
      var center = state.map.getCenter();
      var zoom = state.map.getZoom();
      urlState.push({
        stop: loc.extId,
        lat: center.lat.toFixed(5),
        lon: center.lng.toFixed(5),
        z: zoom,
      });
    }
    setTimeout(function () {
      state._navigating = false;
    }, 600);

    var displayName = loc.name || t('stop_fallback', { idx: '' });
    displayName += stopPlatformSuffix(loc);
    this._renderStopSources(loc);

    this.detailLine.textContent = '';
    this.detailDir.textContent = displayName;
    this.detailDelay.textContent = '';
    this.detailDelay.className = 'detail-delay-badge';

    this.setTabMode('station');
    this.switchTab('departures');
    if (state.panelState === 'hidden' || state.panelState === 'collapsed') {
      this.setPanelState('half');
    }
    this.departureList.replaceChildren(
      _createStateItem('loading-spinner', '', t('loading_departures')),
    );
    document.getElementById('arrival-list').replaceChildren();
    state._depFilter = null;
    state._arrFilter = null;
    this.hideLineFilter();

    var stopExtId = '';
    if (loc.extId) {
      stopExtId = loc.extId;
    } else if (loc.lid) {
      var match = loc.lid.match(/@L=(\d+)@/);
      if (match) stopExtId = match[1];
    }

    state._stationLoc = loc;
    state._stationExtId = stopExtId;
    // Reset per-board state on open. data=null is the "not loaded" flag; a
    // successful fetch sets it. Horizon=0 → the first load sets the initial one.
    state._stationDepData = null;
    state._stationArrData = null;
    state._stationDepFetchedAt = null;
    state._stationArrFetchedAt = null;
    state._stationDepFetching = false;
    state._stationArrFetching = false;
    state._stationDepRetryAt = 0;
    state._stationArrRetryAt = 0;
    _setHorizon(false, 0, 'open');
    _setHorizon(true, 0, 'open');
    state._stationDepDur = 1440;
    state._stationArrDur = 1440;
    state._lastDepSig = null;
    state._lastArrSig = null;

    // Only DEP is fetched on open; ARR is lazy (loaded on the first switch to
    // the arrivals tab). Each board is one plain full-window fetch, paginated
    // client-side — no cascade.
    ui.loadDepartures(loc, stopExtId, true);
    if (loc && loc.lid) {
      state._activeStationBoardType = 'DEP';
    }
  },

  // Shared board loader: ONE plain full-window fetch (dur=1440, HAFAS-capped at
  // 50), cached + paginated client-side; the 2h SSE reconcile keeps it fresh.
  // Owns the per-board flag lifecycle so the 1s TTL ticker (refresh.js) can gate
  // on it. isInitial=true (or a first load, horizon===0) sets the paging horizon;
  // a TTL refetch preserves whatever the user has paged to.
  _loadBoard: function (type, loc, stopExtId, isInitial) {
    var isArr = type === 'ARR';
    var capturedLid = loc.lid;
    var capturedSource = boardSourceForStop(loc);
    if (isArr) {
      state._stationArrFetching = true;
    } else {
      state._stationDepFetching = true;
    }
    var boardRequest = capturedSource
      ? api.getStationBoard(loc.lid, type, 1440, capturedSource)
      : api.getStationBoard(loc.lid, type, 1440);
    return boardRequest
      .then(function (data) {
        // Null-safe guard: discard a late result if the panel closed or the
        // selected stop/source changed (mirrors the capturedLid pattern).
        if (
          !state.selectedStop ||
          state.selectedStop.lid !== capturedLid ||
          boardSourceForStop(state.selectedStop) !== capturedSource
        ) {
          return;
        }
        annotatePlatforms(data);
        if (isArr) {
          state._stationArrData = data;
          state._stationArrFetchedAt = Date.now();
          state._stationArrRetryAt = 0;
          state._stationArrDur = 1440; // renderArrivals empty-label → honest "24h"
          // Fresh full board → let the first (possibly byte-identical) push
          // reconcile onto it instead of being dropped as a stale duplicate.
          state._lastArrSig = null;
        } else {
          state._stationDepData = data;
          state._stationDepFetchedAt = Date.now();
          state._stationDepRetryAt = 0;
          state._stationDepDur = 1440;
          state._lastDepSig = null;
        }
        ui.discoverPlatforms(data);
        var nowMin = serverNowMinRel(data.sD);
        var curH = isArr ? state._stationArrHorizon : state._stationDepHorizon;
        if (isInitial || curH === 0) {
          // No server clock yet → Infinity shows everything until the next tick
          // narrows it (avoids a blank board on a cold open). The initial horizon
          // is computed on the PLATFORM-SCOPED jnyL so a sparse own-platform board
          // isn't left empty by a nearer other-platform departure (bug C).
          var h =
            nowMin == null
              ? Infinity
              : computeInitialHorizon(ui._scopedStationBoard(type).jnyL || [], nowMin, data.sD);
          _setHorizon(isArr, h, isInitial ? 'open' : 'ttl-refetch');
        }
        ui._renderBoard(type, loc, stopExtId);
        // Subscribe the SSE realtime window ONLY for the active board.
        if (state._activeStationBoardType === type) {
          subscribeStopBoard(loc, type).catch(function () {});
        }
        if (isInitial && !isArr) {
          announce(t('departures_loaded', { name: loc.name || t('stop_fallback', { idx: '' }) }));
        }
      })
      .catch(function (err) {
        if (
          !state.selectedStop ||
          state.selectedStop.lid !== capturedLid ||
          boardSourceForStop(state.selectedStop) !== capturedSource
        ) {
          return;
        }
        if (err && err.name === 'AbortError') return;
        // Backoff so the 1s TTL ticker can't hammer a failing HAFAS every second
        // (also gates the initial-fetch retry so a cold failure isn't permanent).
        var retryAt = Date.now() + 30000;
        if (isArr) state._stationArrRetryAt = retryAt;
        else state._stationDepRetryAt = retryAt;
        // Subscribe anyway so the server's cached per-tick push can recover the board.
        if (state._activeStationBoardType === type) {
          subscribeStopBoard(loc, type).catch(function () {});
        }
        // Keep an already-shown list on a transient error; only show the empty
        // state when nothing was displayed yet.
        var listEl = document.getElementById(isArr ? 'arrival-list' : 'departure-list');
        if (listEl && listEl.querySelector('.departure-item')) return;
        if (listEl) {
          listEl.replaceChildren(
            _createStateItem(
              'empty-state',
              t(isArr ? 'arrivals_unavailable' : 'departures_unavailable'),
            ),
          );
        }
      })
      .finally(function () {
        // Unconditional: even a discarded (guard-failed) result must clear the
        // in-flight flag, or the board sticks in-flight and the TTL never refetches.
        if (isArr) {
          state._stationArrFetching = false;
        } else {
          state._stationDepFetching = false;
        }
      });
  },

  // The single scoping derivation. Reads the full cache board + the stable stop
  // loc/extId from state, returns the platform-scoped-or-full board. Every render/
  // paging consumer goes through here so slice, horizon, pagination and the line
  // filter can never diverge. Deterministic in (state._stationXData,
  // state._stationLoc.platform, state._stationExtId) → repeated calls in one cycle
  // agree; board null (ARR not yet loaded) passes through scopedBoard unharmed.
  _scopedStationBoard: function (type) {
    var board = type === 'ARR' ? state._stationArrData : state._stationDepData;
    var hasPlatform = !!(state._stationLoc && state._stationLoc.platform);
    var scoped = scopedBoard(
      board,
      computeScopeActive(board, hasPlatform, state._stationExtId),
      state._stationExtId,
    );
    // Steig-tag filter (Drehscheibe stops): applied after the geometric scope,
    // fail-open, no-op for untagged boards. state._stationExtId is the opened
    // Steig marker's extId.
    return platformScopedBoard(scoped, state._stationExtId);
  },

  // Render the platform-scoped board sliced to the current paging horizon
  // (renderDepartures / renderArrivals receive the scoped + paginated slice).
  // Rebuilds the line filter from the scoped board and the load-more button.
  // skipFilterRebuild=true (applyLineFilter path) re-renders the slice without
  // rebuilding the chip strip, so a filter click doesn't recreate chip DOM.
  _renderBoard: function (type, loc, stopExtId, skipFilterRebuild) {
    var isArr = type === 'ARR';
    var data = isArr ? state._stationArrData : state._stationDepData;
    if (!data) return;
    var view = ui._scopedStationBoard(type);
    var horizon = isArr ? state._stationArrHorizon : state._stationDepHorizon;
    // Keep the paging horizon from lagging the wall clock. The horizon is an
    // absolute minute-of-day; on a long-open board "now" climbs toward it and
    // the eff≤horizon slice would drift into the past and empty out (and a cold
    // open with no server clock yet leaves it Infinity → full 24h, no
    // pagination). Re-base to the next-hour window whenever it has fallen behind
    // now (or is non-finite); a user's load-more extension (horizon > now+60) is
    // preserved. Computed on the SCOPED view so the rebased horizon covers the
    // own platform's next departure, not a nearer other-platform one (bug C).
    var nowMin = serverNowMinRel(data.sD);
    if (nowMin != null && (!isFinite(horizon) || horizon < nowMin + 60)) {
      horizon = computeInitialHorizon(view.jnyL || [], nowMin, data.sD);
      _setHorizon(isArr, horizon, 'rebase');
    }
    var sliced = sliceToHorizon(view, horizon, data.sD);
    var filterLine = (isArr ? state._arrFilter : state._depFilter) || null;
    if (isArr) ui.renderArrivals(sliced, filterLine);
    else ui.renderDepartures(sliced, filterLine);
    if (
      !skipFilterRebuild &&
      (state._activeTab === (isArr ? 'arrivals' : 'departures') || (!isArr && !state._activeTab))
    ) {
      ui.buildLineFilter(view);
    }
    ui.addLoadMoreButton(isArr ? 'arrival-list' : 'departure-list', loc, stopExtId, type);
    // Steig-Drehscheibe: the board is platform-tagged but no shown row resolved
    // to the opened Steig, so every row falls open to both Steige — surface a
    // hint that the list is NOT Steig-filtered (instead of a silent no-op
    // filter). Prepended AFTER addLoadMoreButton so its .empty-state class can't
    // suppress the 24h/50-cap hints, yet it renders above the departures.
    if (platformHintActive(view, state._stationExtId)) {
      var hintList = document.getElementById(isArr ? 'arrival-list' : 'departure-list');
      // Idempotent across re-renders: renderDepartures/renderArrivals normally
      // clear the list (replaceChildren), but the cascade-keep path returns early
      // WITHOUT clearing (a mid-fetch empty push keeps the shown rows). Drop any
      // prior hint before prepending so repeated ticks don't stack duplicates.
      var priorHint = hintList.querySelector('.platform-unknown-hint');
      if (priorHint) priorHint.remove();
      var phLi = document.createElement('li');
      phLi.className = 'empty-state platform-unknown-hint';
      phLi.style.fontSize = '11px';
      phLi.textContent = t('platform_unknown_hint');
      hintList.insertBefore(phLi, hintList.firstChild);
    }
  },

  loadDepartures: function (loc, stopExtId, isInitial) {
    return ui._loadBoard('DEP', loc, stopExtId, !!isInitial);
  },

  loadArrivals: function (loc, stopExtId) {
    return ui._loadBoard('ARR', loc, stopExtId, false);
  },

  addLoadMoreButton: function (listId, loc, stopExtId, type) {
    var list = document.getElementById(listId);
    var existing = list.querySelector('.load-more-item');
    if (existing) existing.remove();

    var isArr = type === 'ARR';
    var view = ui._scopedStationBoard(type);
    var horizon = isArr ? state._stationArrHorizon : state._stationDepHorizon;
    // Show load-more iff the CHOSEN platform has cached departures beyond the
    // current horizon (pure client-side pagination — no fetch). Evaluated on the
    // SCOPED view so an other-platform entry can't show a button that reveals
    // nothing on the own platform. Deliberately independent of the HAFAS 50-cap
    // hint: that hint is about entries HAFAS never returned, whereas load-more
    // pages the already-loaded ones — suppressing the button on its presence
    // would strand the user at a busy stop whose board hit the 50 cap.
    if (view && hasBeyondHorizon(view.jnyL || [], horizon, view.sD)) {
      var li = document.createElement('li');
      li.className = 'load-more-item';
      var btn = document.createElement('button');
      btn.className = 'load-more-btn';
      btn.textContent = isArr ? t('load_more_arr') : t('load_more_dep');
      btn.addEventListener('click', function () {
        // Pure client-side pagination from the already-cached board — NO fetch.
        // Extend the horizon by ≥60 min (or to the next departure if empty), then
        // re-render the wider slice. The old server-cascade re-fetch is gone.
        // extendHorizon runs on the SCOPED view so it widens to the own platform's
        // next departure, not a nearer other-platform one.
        var d = ui._scopedStationBoard(type);
        if (!d) return;
        var curH = isArr ? state._stationArrHorizon : state._stationDepHorizon;
        var newH = extendHorizon(d.jnyL || [], curH, d.sD);
        _setHorizon(isArr, newH, 'load-more');
        ui._renderBoard(type, loc, stopExtId);
      });
      li.appendChild(btn);
      list.appendChild(li);
      return;
    }

    // End of the scoped board. Don't stack another marker if the list already
    // carries one (a genuine empty-state, or the 50-cap hafas-hint — both use the
    // .empty-state class); otherwise note the 24h paging limit.
    if (!list.querySelector('.empty-state')) {
      var hintLi = document.createElement('li');
      hintLi.className = 'load-more-item empty-state';
      hintLi.style.fontSize = '11px';
      hintLi.textContent = t('max_timeframe_hint');
      list.appendChild(hintLi);
    }
  },

  discoverPlatforms: function (data) {
    var common = data.common || {};
    var locL = common.locL || [];
    var added = false;

    locL.forEach(function (loc) {
      if (!loc.lid || !loc.crd) return;
      if (state.allStops.has(loc.lid)) return;
      var lat = loc.crd.y / 1e6;
      var lon = loc.crd.x / 1e6;
      if (lat === 0 && lon === 0) return;

      var gidL = loc.gidL || [];
      var hasPhysicalStop = gidL.some(function (g) {
        return g.indexOf('b×') === 0;
      });
      if (!hasPhysicalStop) return;

      var platform = '';
      for (var i = 0; i < gidL.length; i++) {
        if (gidL[i].indexOf('A×') === 0) {
          var parts = gidL[i].split(':');
          if (parts.length >= 5 && parts[4]) {
            platform = parts[4];
          }
          break;
        }
      }

      var stopData = {
        name: loc.name || '?',
        lid: loc.lid,
        lat: lat,
        lon: lon,
        extId: loc.extId || '',
        platform: platform,
        _discovered: true,
      };
      stopsLayer.addStopMarker(stopData);
      added = true;
    });
    if (added) stopsLayer.saveToCache();
  },

  renderArrivals: function (data, filterLine) {
    var jnyL = data.jnyL || [];
    var common = data.common || {};
    var prodL = common.prodL || [];
    var arrList = document.getElementById('arrival-list');

    if (filterLine) {
      jnyL = jnyL.filter(function (jny) {
        var prod = prodL[jny.prodX] || {};
        return prod.nameS === filterLine;
      });
    }

    var seenKeys = {};
    jnyL = jnyL.filter(function (jny) {
      var stb = jny.stbStop || {};
      var time = stb.aTimeS || stb.dTimeS || '';
      // JID is the journey identity: distinct buses can share line, time, and
      // direction (e.g. five simultaneous school services). Only exact
      // duplicate pushes collapse; rows without a JID keep the legacy key.
      var key = jny.jid
        ? 'J:' + jny.jid + '|' + time
        : (jny.prodX || 0) + '|' + time + '|' + (jny.dirTxt || '');
      if (seenKeys[key]) return false;
      seenKeys[key] = true;
      return true;
    });

    var frag = document.createDocumentFragment();

    if (jnyL.length === 0) {
      var arrDurMin = state._stationArrDur || 60;
      // Keep only while a full-board (re)fetch is in flight (see renderDepartures).
      if (state._stationArrFetching && arrList.querySelector('.departure-item')) {
        return;
      }
      var arrEmptyText =
        arrDurMin >= 1440
          ? t('arr_empty_24h')
          : arrDurMin >= 120
            ? t('arr_empty_hours', { n: Math.round(arrDurMin / 60) })
            : t('arr_empty_minutes', { n: arrDurMin });
      arrList.replaceChildren(_createStateItem('empty-state', arrEmptyText));
      return;
    }

    jnyL.forEach(function (jny) {
      var prodIdx = jny.prodX != null ? jny.prodX : -1;
      var prod = prodIdx >= 0 && prodIdx < prodL.length ? prodL[prodIdx] : {};
      var stbStop = jny.stbStop || {};
      var timeS = stbStop.aTimeS || stbStop.dTimeS || '';
      var timeR = stbStop.aTimeR || stbStop.dTimeR || '';
      var delay = calcDelay(timeS, timeR);
      var jid = jny.jid || '';

      var li = document.createElement('li');
      li.className = 'departure-item';

      var vehicleOnMap = jid ? state.vehicles.get(jid) : null;
      if (jid) {
        li.style.cursor = 'pointer';
        li.addEventListener('click', function () {
          state._userInteractionSeq++;
          if (vehicleOnMap) {
            state._navigating = true;
            state.map.setView([vehicleOnMap.data.lat, vehicleOnMap.data.lon], 16);
            ui.selectJourney(vehicleOnMap.data);
          } else {
            ui.focusJourneyById(jid, prod);
          }
        });
      }

      var lineEl = document.createElement('span');
      lineEl.className = 'departure-line';
      lineEl.textContent = prod.nameS || prod.name || '?';

      var destEl = document.createElement('span');
      destEl.className = 'departure-dest';
      destEl.textContent = t('arr_from_prefix') + ' ' + (jny.dirTxt || '?');

      var timeEl = document.createElement('span');
      timeEl.className = 'departure-time';
      if (timeR && timeS && timeR !== timeS) {
        var plannedSpan = document.createElement('span');
        plannedSpan.className = 'stop-time-planned';
        plannedSpan.textContent = formatTime(timeS);
        var realSpan = document.createElement('span');
        realSpan.className = 'stop-time-real';
        realSpan.textContent = ' ' + formatTime(timeR);
        timeEl.appendChild(plannedSpan);
        timeEl.appendChild(realSpan);
      } else {
        timeEl.textContent = formatTime(timeR || timeS);
      }
      // Shared day-offset rule (also drives the board sort/horizon): time-string
      // prefix, else the entry-date-vs-sD fallback. max(0) keeps it non-negative.
      var dayOffset = Math.max(0, getDayOffset(timeR || timeS) || entryDateShiftDays(jny, data.sD));
      if (dayOffset > 0) {
        var dayBadge = document.createElement('span');
        dayBadge.className = 'departure-day-badge';
        dayBadge.textContent = t('day_offset_badge', { n: dayOffset });
        dayBadge.setAttribute('aria-label', t('day_offset_aria'));
        timeEl.appendChild(dayBadge);
      }

      var delayEl = document.createElement('span');
      delayEl.className = 'departure-delay';
      var delayCls = getDelayClass(delay);
      if (delayCls === 'ontime') delayEl.style.color = 'var(--color-ontime)';
      else if (delayCls === 'delayed') delayEl.style.color = 'var(--color-delayed)';
      else if (delayCls === 'major-delay') delayEl.style.color = 'var(--color-major-delay)';
      else if (delayCls === 'early') delayEl.style.color = 'var(--color-early)';
      else delayEl.style.color = 'var(--text-secondary)';
      delayEl.textContent = delay !== null ? getDelayText(delay) : '';

      li.appendChild(lineEl);
      li.appendChild(destEl);
      li.appendChild(timeEl);
      li.appendChild(delayEl);
      frag.appendChild(li);
    });
    /* v8 ignore next -- state._stationArrData carries a jnyL array whenever a render runs (set in _loadBoard before _renderBoard's guarded call), so the `|| []` fallback is unreachable */
    if ((state._stationArrData.jnyL || []).length >= CONFIG.hafasStationboardLimit) {
      var hintLi = document.createElement('li');
      hintLi.className = 'empty-state hafas-hint';
      hintLi.style.fontSize = '11px';
      hintLi.textContent = t('hafas_limit_hint');
      frag.appendChild(hintLi);
    }
    arrList.replaceChildren(frag);
  },

  renderDepartures: function (data, filterLine) {
    var jnyL = data.jnyL || [];
    var common = data.common || {};
    var prodL = common.prodL || [];

    if (filterLine) {
      jnyL = jnyL.filter(function (jny) {
        var prod = prodL[jny.prodX] || {};
        return prod.nameS === filterLine;
      });
    }

    // Build into a fragment and only commit it below when there is something
    // to show. Clearing the live list up-front (old behavior) meant any empty
    // or errored render wiped the departures already on screen — e.g. pressing
    // "load more" past the last bus into a service gap replaced the list with
    // an empty-state.
    var frag = document.createDocumentFragment();

    var seenKeys = {};
    jnyL = jnyL.filter(function (jny) {
      var stb = jny.stbStop || {};
      var time = stb.dTimeS || stb.aTimeS || '';
      // See renderArrivals: JID keeps simultaneous same-line journeys apart.
      var key = jny.jid
        ? 'J:' + jny.jid + '|' + time
        : (jny.prodX || 0) + '|' + time + '|' + (jny.dirTxt || '');
      if (seenKeys[key]) return false;
      seenKeys[key] = true;
      return true;
    });

    if (jnyL.length === 0) {
      var depDurMin = state._stationDepDur || 60;
      // Keep the shown departures ONLY while a full-board (re)fetch is in flight
      // (_stationDepFetching): a mid-fetch SSE empty-push must not wipe the list.
      // A normal SSE push or a filter change that empties the board is NOT
      // fetching, so it still clears to the empty-state (otherwise a board that
      // legitimately empties at end-of-service would show departed buses frozen
      // forever, since the dup-signature check suppresses the next identical
      // empty push).
      if (state._stationDepFetching && ui.departureList.querySelector('.departure-item')) {
        return;
      }
      var depEmptyText =
        depDurMin >= 1440
          ? t('dep_empty_24h')
          : depDurMin >= 120
            ? t('dep_empty_hours', { n: Math.round(depDurMin / 60) })
            : t('dep_empty_minutes', { n: depDurMin });
      this.departureList.replaceChildren(_createStateItem('empty-state', depEmptyText));
      return;
    }

    jnyL.forEach(function (jny) {
      var prodIdx = jny.prodX != null ? jny.prodX : -1;
      var prod = prodIdx >= 0 && prodIdx < prodL.length ? prodL[prodIdx] : {};
      var stbStop = jny.stbStop || {};
      var timeS = stbStop.dTimeS || stbStop.aTimeS || '';
      var timeR = stbStop.dTimeR || stbStop.aTimeR || '';
      var delay = calcDelay(timeS, timeR);
      var jid = jny.jid || '';

      var li = document.createElement('li');
      li.className = 'departure-item';

      var vehicleOnMap = jid ? state.vehicles.get(jid) : null;
      if (jid) {
        li.style.cursor = 'pointer';
        li.addEventListener('click', function () {
          state._userInteractionSeq++;
          if (vehicleOnMap) {
            state._navigating = true;
            state.map.setView([vehicleOnMap.data.lat, vehicleOnMap.data.lon], 16);
            ui.selectJourney(vehicleOnMap.data);
          } else {
            ui.focusJourneyById(jid, prod);
          }
        });
      }

      var lineEl = document.createElement('span');
      lineEl.className = 'departure-line';
      lineEl.textContent = prod.nameS || prod.name || '?';

      var destEl = document.createElement('span');
      destEl.className = 'departure-dest';
      destEl.textContent = jny.dirTxt || '?';

      var timeEl = document.createElement('span');
      timeEl.className = 'departure-time';
      if (timeR && timeS && timeR !== timeS) {
        var plannedSpan = document.createElement('span');
        plannedSpan.className = 'stop-time-planned';
        plannedSpan.textContent = formatTime(timeS);
        var realSpan = document.createElement('span');
        realSpan.className = 'stop-time-real';
        realSpan.textContent = ' ' + formatTime(timeR);
        timeEl.appendChild(plannedSpan);
        timeEl.appendChild(realSpan);
      } else {
        timeEl.textContent = formatTime(timeR || timeS);
      }
      // Shared day-offset rule (also drives the board sort/horizon): time-string
      // prefix, else the entry-date-vs-sD fallback. max(0) keeps it non-negative.
      var dayOffset = Math.max(0, getDayOffset(timeR || timeS) || entryDateShiftDays(jny, data.sD));
      if (dayOffset > 0) {
        var dayBadge = document.createElement('span');
        dayBadge.className = 'departure-day-badge';
        dayBadge.textContent = t('day_offset_badge', { n: dayOffset });
        dayBadge.setAttribute('aria-label', t('day_offset_aria'));
        timeEl.appendChild(dayBadge);
      }

      var delayEl = document.createElement('span');
      delayEl.className = 'departure-delay';
      var delayCls = getDelayClass(delay);
      if (delayCls === 'ontime') delayEl.style.color = 'var(--color-ontime)';
      else if (delayCls === 'delayed') delayEl.style.color = 'var(--color-delayed)';
      else if (delayCls === 'major-delay') delayEl.style.color = 'var(--color-major-delay)';
      else if (delayCls === 'early') delayEl.style.color = 'var(--color-early)';
      else delayEl.style.color = 'var(--text-secondary)';
      delayEl.textContent = delay !== null ? getDelayText(delay) : '';

      li.appendChild(lineEl);
      li.appendChild(destEl);
      li.appendChild(timeEl);
      li.appendChild(delayEl);
      frag.appendChild(li);
    });
    /* v8 ignore next -- state._stationDepData carries a jnyL array whenever a render runs (set in _loadBoard before _renderBoard's guarded call), so the `|| []` fallback is unreachable */
    if ((state._stationDepData.jnyL || []).length >= CONFIG.hafasStationboardLimit) {
      var hintLi = document.createElement('li');
      hintLi.className = 'empty-state hafas-hint';
      hintLi.style.fontSize = '11px';
      hintLi.textContent = t('hafas_limit_hint');
      frag.appendChild(hintLi);
    }
    this.departureList.replaceChildren(frag);
  },

  switchTab: function (tab) {
    var tabStops = document.getElementById('tab-stops');
    var tabDep = document.getElementById('tab-departures');
    var tabArr = document.getElementById('tab-arrivals');
    var panelStops = document.getElementById('tabpanel-stops');
    var panelDep = document.getElementById('tabpanel-departures');
    var panelArr = document.getElementById('tabpanel-arrivals');

    [tabStops, tabDep, tabArr].forEach(function (tab) {
      tab.classList.remove('detail-tab--active');
      tab.setAttribute('aria-selected', 'false');
    });
    panelStops.hidden = true;
    panelDep.hidden = true;
    panelArr.hidden = true;

    if (tab === 'stops') {
      tabStops.classList.add('detail-tab--active');
      tabStops.setAttribute('aria-selected', 'true');
      panelStops.hidden = false;
    } else if (tab === 'departures') {
      tabDep.classList.add('detail-tab--active');
      tabDep.setAttribute('aria-selected', 'true');
      panelDep.hidden = false;
    } else if (tab === 'arrivals') {
      tabArr.classList.add('detail-tab--active');
      tabArr.setAttribute('aria-selected', 'true');
      panelArr.hidden = false;
    }

    state._activeTab = tab;
    // Switch the SSE board-type push when the user moves between DEP/ARR tabs of
    // the same stop, and lazy-load ARR on its first view (ARR is not fetched on
    // open). subscribeBoard always uses the fixed 2h realtime window.
    if (state.selectedStop && (tab === 'departures' || tab === 'arrivals')) {
      var newBoardType = tab === 'arrivals' ? 'ARR' : 'DEP';
      if (state._activeStationBoardType !== newBoardType) {
        state._activeStationBoardType = newBoardType;
        subscribeStopBoard(state.selectedStop, newBoardType).catch(function () {});
      }
      // Lazy ARR: fetch the full board the first time the arrivals tab is opened.
      if (newBoardType === 'ARR' && !state._stationArrData && !state._stationArrFetching) {
        ui.loadArrivals(state.selectedStop, state._stationExtId);
      }
    }
    if (tab === 'departures' && state._stationDepData) {
      ui.buildLineFilter(ui._scopedStationBoard('DEP'));
    } else if (tab === 'arrivals' && state._stationArrData) {
      ui.buildLineFilter(ui._scopedStationBoard('ARR'));
    } else if (tab === 'stops') {
      ui.hideLineFilter();
    }
  },

  setTabMode: function (mode) {
    var tabStops = document.getElementById('tab-stops');
    var tabDep = document.getElementById('tab-departures');
    var tabArr = document.getElementById('tab-arrivals');

    if (mode === 'journey') {
      tabStops.style.display = '';
      tabDep.style.display = 'none';
      tabArr.style.display = 'none';
      this.hideLineFilter();
    } else if (mode === 'station') {
      tabStops.style.display = 'none';
      tabDep.style.display = '';
      tabArr.style.display = '';
      document.getElementById('journey-actions').hidden = true;
      ui._disableFollow();
    }
    state._tabMode = mode;
  },

  showJourneyEnded: function () {
    this.stopList.replaceChildren(_createStateItem('empty-state', t('journey_ended')));
    // The bus completed its run — remove its now-stale marker so it doesn't
    // linger on the map. The selected bus is exempt from the normal removal in
    // markers.updateAll (map.js), so nothing else clears it; do it here. Cancel
    // any in-flight glide first so a pending animation frame can't touch a
    // removed marker. The vehicles handler then drops the follow state on its
    // next tick (followEntry becomes null → _disableFollow).
    var entry = state.selectedJid && state.vehicles.get(state.selectedJid);
    if (entry) {
      if (entry._animFrame) cancelAnimationFrame(entry._animFrame);
      if (entry.marker) entry.marker.remove();
      state.vehicles.delete(state.selectedJid);
    }
    // Suppress re-adding this bus from a still-interpolated vehicles payload
    // (CALC) until the user selects something else — otherwise updateAll
    // resurrects the marker we just removed (a race that made the ended marker
    // flicker back, mode-dependent on timing). Cleared on selection change.
    state._endedJid = state.selectedJid;
  },

  _showJourneyCancelled: function () {
    state._notStartedJid = null;
    state._notStartedSince = 0;
    state._notStartedLastPoll = 0;
    state._selectedHadPosJid = null;
    state._endedJid = null;
    state.selectedJourneyData = null;
    this.stopList.replaceChildren(_createStateItem('empty-state', t('journey_cancelled')));
  },

  // Consume server-pushed stationboard from the SSE `stationboard` event.
  // Renders into either the DEP or the ARR list depending on the boardType
  // the server included in the payload (matches the StationSelection
  // board_type field). A de-dup signature skips re-rendering when an
  // identical push arrives, so the DOM doesn't flicker.
  // Merges the 2h SSE realtime push into the cached full-day board (via the pure
  // reconcileBoard) and re-renders the current horizon slice. A de-dup signature
  // (identity + realtime) skips a no-op push so the DOM doesn't flicker.
  applyPushedStationboard: function (loc, data, boardType) {
    // Don't reconcile while a full (re)fetch is in flight — it owns the render.
    if (state._stationDepFetching || state._stationArrFetching) return;
    var capturedLid = loc.lid;
    if (!state.selectedStop || state.selectedStop.lid !== capturedLid) return;
    var isArr = boardType === 'ARR';
    // Board not loaded yet (initial fetch pending, or ARR never opened) → drop
    // this push; the next tick reconciles once the base board is present.
    var cache = isArr ? state._stationArrData : state._stationDepData;
    if (!cache) return;
    // Server clock gate FIRST — before touching the dedup signature. If we
    // committed the sig here and then bailed on a null clock, the next
    // (identical) push after the clock arrives would match the stored sig and
    // be dropped forever, so the first real reconcile would never run.
    var nowMin = serverNowMinRel(cache.sD);
    if (nowMin == null) return; // no server clock yet → skip (avoid a NaN window)
    var sig = _boardPushSig(data.jnyL);
    if (isArr) {
      if (sig === state._lastArrSig) return;
      state._lastArrSig = sig;
    } else {
      if (sig === state._lastDepSig) return;
      state._lastDepSig = sig;
    }
    var keptBefore = (cache.jnyL || []).length;
    annotatePlatforms(data);
    var merged = reconcileBoard(cache, data, nowMin);
    // Record the reconcile in the debug ring: a drop (keptAfter < keptBefore with
    // no matching departure) is the signature of the day-offset deletion bug.
    // merged always carries jnyL here (cache is truthy and nowMin non-null, so
    // reconcileBoard cannot early-return the cache).
    _pushHorizonLog({
      t: Date.now(),
      board: isArr ? 'arr' : 'dep',
      cause: 'reconcile',
      keptBefore: keptBefore,
      keptAfter: merged.jnyL.length,
    });
    if (isArr) state._stationArrData = merged;
    else state._stationDepData = merged;
    // The merged board inherits cache's fields; propagate the Steig-tag flag
    // from the push so it turns on once the first tagged push arrives (the
    // initial REST board is untagged).
    if (data._platformTagged) merged._platformTagged = true;
    ui._renderBoard(boardType, loc, state._stationExtId);
  },

  focusJourneyById: function (jid, prod, skipHistory) {
    if (state._cancelMapClick) state._cancelMapClick();
    state._navigating = true;
    ui._disableFollow();
    // Reset the selection-tracking flags up front (as selectJourney does).
    // Since we now subscribe SSE synchronously below, a journey push for this
    // jid can arrive before the one-shot getJourney resolves; without this
    // reset _applyJourneyPayload would run against stale flags from the
    // previous selection (e.g. a leftover _endedJid suppressing the marker).
    state._notStartedJid = null;
    state._notStartedSince = 0;
    state._notStartedLastPoll = 0;
    state._selectedHadPosJid = null;
    state._endedJid = null;
    state.selectedJid = jid;
    state.selectedStop = null;
    if (state._selectedStopMarker) {
      state._selectedStopMarker.remove();
      state._selectedStopMarker = null;
    }
    // Subscribe the SSE stream so the server pushes this journey every tick.
    // Unlike focusVehicle (map-marker click), this id-based path (URL restore,
    // search results) otherwise never received per-tick pushes, so the journey
    // stayed frozen on the one-shot render below and never transitioned to
    // live/ended. Subscribing here (independent of the fetch outcome) lets
    // _applyJourneyPayload drive every subsequent transition.
    api.selectStream('journey', jid).catch(function () {});
    if (!skipHistory) {
      var center = state.map.getCenter();
      var zoom = state.map.getZoom();
      urlState.push({ jid: jid, lat: center.lat.toFixed(5), lon: center.lng.toFixed(5), z: zoom });
    }
    setTimeout(function () {
      state._navigating = false;
    }, 600);
    this.setTabMode('journey');
    this.switchTab('stops');
    if (state.panelState === 'hidden' || state.panelState === 'collapsed') {
      this.setPanelState('half');
    }
    this.detailLine.textContent = prod && prod.nameS ? prod.nameS : t('loading');
    this.detailDir.textContent = t('loading');
    this.detailDelay.textContent = '';
    this.detailDelay.className = 'detail-delay-badge';
    this.stopList.replaceChildren(_createStateItem('loading-spinner', '', t('loading_route')));

    api
      .getJourney(jid, { userInitiated: true })
      .then(function (data) {
        var journey = data.journey || {};
        var common = data.common || {};
        var prodL = common.prodL || [];
        var journeyProd = prodL[journey.prodX] || prod || {};

        var pos = journey.pos || {};
        var lat = pos.y ? pos.y / 1e6 : null;
        var lon = pos.x ? pos.x / 1e6 : null;

        if (!lat || !lon) {
          var stopL = journey.stopL || [];
          var curMin = ui._nowMin();

          var lastStop = stopL.length > 0 ? stopL[stopL.length - 1] : null;
          var lastArrTime = lastStop
            ? lastStop.aTimeR || lastStop.aTimeS || lastStop.dTimeR || lastStop.dTimeS || ''
            : '';
          var lastMin = 0;
          if (lastArrTime) {
            lastMin = parseHafasTimeToMin(lastArrTime);
            if (lastMin === null) lastMin = 0;
            if (curMin > 1080 && lastMin < 360) lastMin += 1440;
            if (curMin < 360 && lastMin > 1080) lastMin -= 1440;
          }

          var journeyAlreadyEnded = lastArrTime && lastMin + 5 <= curMin;

          if (journeyAlreadyEnded) {
            ui.detailLine.textContent = journeyProd.nameS || journeyProd.name || '?';
            ui.detailDir.textContent = journey.dirTxt || '?';
            ui.stopList.replaceChildren(_createStateItem('empty-state', t('journey_ended')));
            return;
          }

          ui.detailLine.textContent = journeyProd.nameS || journeyProd.name || '?';
          ui.detailDir.textContent = (journey.dirTxt || '?') + ' ' + t('not_started_suffix');
          ui.detailDelay.textContent = '';
          ui.detailDelay.className = 'detail-delay-badge';
          state.selectedJourneyData = data;

          if (state._notStartedJid !== jid) {
            state._notStartedJid = jid;
            state._notStartedSince = Date.now();
            state._notStartedLastPoll = 0;
          }

          stopL = journey.stopL || [];
          if (stopL.length > 0) {
            var pendingVehicle = {
              jid: jid,
              line: journeyProd.nameS || journeyProd.name || '?',
              direction: journey.dirTxt || '?',
              lat: null,
              lon: null,
              delay: null,
              dirGeo: null,
              progress: null,
              stops: [],
            };
            ui.renderJourneyStops(data);
            ui.drawRoute(data, pendingVehicle);
            document.getElementById('journey-actions').hidden = false;
            if (
              state._notStartedLastPoll === 0 &&
              state.routeCoords &&
              state.routeCoords.length >= 2
            ) {
              state._navigating = true;
              var panelRect = document.getElementById('detail-panel').getBoundingClientRect();
              var isDesktop = window.innerWidth >= 1024;
              var fitOpts = { maxZoom: 16 };
              if (isDesktop) {
                fitOpts.paddingBottomRight = [panelRect.width + 30, 30];
                fitOpts.paddingTopLeft = [30, 30];
              } else {
                var initBottomPad = Math.max(
                  30,
                  Math.min(window.innerHeight * 0.55, window.innerHeight - panelRect.top + 30),
                );
                fitOpts.paddingBottomRight = [30, initBottomPad];
                fitOpts.paddingTopLeft = [30, 80];
              }
              state.map.fitBounds(L.latLngBounds(state.routeCoords), fitOpts);
              setTimeout(function () {
                state._navigating = false;
              }, 1500);
            }
          } else {
            ui.stopList.replaceChildren(_createStateItem('empty-state', t('journey_not_started')));
          }
          return;
        }

        state._notStartedJid = null;
        state._notStartedSince = 0;
        state._notStartedLastPoll = 0;
        // The journey has a live position at this moment, so record it as
        // seen-live (mirrors _applyJourneyPayload's has-pos branch). Leaving
        // this null let a bus that ends before the first pos-bearing SSE tick
        // fall into the never-live branch and show "not started" instead of
        // "Fahrt beendet" — and off-map it never self-heals.
        state._selectedHadPosJid = jid;
        state._endedJid = null;
        state.selectedJourneyData = data;

        var vehicle = {
          jid: jid,
          line: journeyProd.nameS || journeyProd.name || '?',
          lineFull: journeyProd.name || '?',
          direction: journey.dirTxt || '?',
          lat: lat,
          lon: lon,
          delay: null,
          dirGeo: null,
          progress: null,
          stops: [],
        };

        stopL = journey.stopL || [];
        for (var i = 0; i < stopL.length; i++) {
          var s = stopL[i];
          var d = null;
          if (s.dTimeS && s.dTimeR) d = calcDelay(s.dTimeS, s.dTimeR);
          else if (s.aTimeS && s.aTimeR) d = calcDelay(s.aTimeS, s.aTimeR);
          if (d !== null) vehicle.delay = d;
        }

        ui.detailLine.textContent = vehicle.lineFull;
        ui.detailDir.textContent = vehicle.direction;
        var cls = getDelayClass(vehicle.delay);
        ui.detailDelay.textContent = getDelayText(vehicle.delay);
        ui.detailDelay.className = 'detail-delay-badge detail-delay-badge--' + cls;

        state.map.setView([lat, lon], 15);

        ui.renderJourneyStops(data);
        ui.drawRoute(data, vehicle);
        announce(t('route_loaded', { line: vehicle.line }));
      })
      .catch(function (err) {
        if (err.name === 'AbortError') return;
        ui.stopList.replaceChildren(_createStateItem('empty-state', t('journey_not_found')));
      });
  },

  share: function () {
    var isJourney = state._tabMode === 'journey' && state.selectedJid;
    var isStation = state._tabMode === 'station' && state.selectedStop;
    if (!isJourney && !isStation) return;

    var hashOpts = {};
    if (isJourney) {
      hashOpts.jid = state.selectedJid;
    } else {
      var extId = state.selectedStop.extId || '';
      if (!extId && state.selectedStop.lid) {
        var m = state.selectedStop.lid.match(/@L=(\d+)@/);
        if (m) extId = m[1];
      }
      if (!extId) return;
      hashOpts.stop = extId;
      if (state._activeTab === 'arrivals') hashOpts.tab = 'arr';
      else hashOpts.tab = 'dep';
    }
    var url = location.origin + location.pathname + urlState.buildShareHash(hashOpts);

    var title;
    if (isJourney) {
      title = t('share_title_journey', {
        line: (ui.detailLine.textContent || '').trim(),
        dir: (ui.detailDir.textContent || '').trim(),
      });
    } else {
      title = t('share_title_stop', { name: state.selectedStop.name || '' });
    }

    if (navigator.share) {
      try {
        navigator.share({ title: title, text: title, url: url }).catch(function (err) {
          if (err && err.name === 'AbortError') return;
          ui._copyAndToast(url);
        });
      } catch (e) {
        ui._copyAndToast(url);
      }
    } else {
      ui._copyAndToast(url);
    }
  },

  _copyAndToast: function (url) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard
        .writeText(url)
        .then(function () {
          ui._showToast(t('share_copied'));
        })
        .catch(function () {
          ui._showToast(t('share_failed'));
        });
    } else {
      try {
        var ta = document.createElement('textarea');
        ta.value = url;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        ui._showToast(t('share_copied'));
      } catch (e) {
        ui._showToast(t('share_failed'));
      }
    }
  },

  _showToast: function (msg) {
    var el = document.getElementById('toast');
    if (!el) {
      el = document.createElement('div');
      el.className = 'toast';
      el.id = 'toast';
      el.setAttribute('role', 'status');
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.add('toast--visible');
    clearTimeout(ui._toastTimer);
    ui._toastTimer = setTimeout(function () {
      el.classList.remove('toast--visible');
    }, 2000);
    announce(msg);
  },
};

// === SEARCH ===
export var search = {
  input: null,
  results: null,
  debounceTimer: null,

  init: function () {
    this.input = document.getElementById('search-input');
    this.results = document.getElementById('search-results');

    var self = this;
    this.input.addEventListener('input', function () {
      clearTimeout(self.debounceTimer);
      self.debounceTimer = setTimeout(function () {
        self.doSearch(self.input.value.trim());
      }, 300);
    });

    this.input.addEventListener('focus', function () {
      if (self.input.value.trim().length >= 2) {
        self.results.hidden = false;
      }
    });

    document.addEventListener('click', function (e) {
      if (!self.input.contains(e.target) && !self.results.contains(e.target)) {
        self.results.hidden = true;
      }
    });

    this.input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        self.results.hidden = true;
        self.input.blur();
      }
    });
  },

  doSearch: function (query) {
    if (query.length < 2) {
      this.results.hidden = true;
      return;
    }

    var self = this;
    var queryLower = query.toLowerCase();
    var queryWords = queryLower.split(/\s+/).filter(function (w) {
      return w.length > 0;
    });
    var searchId = ++this._searchSeq;

    var matchesQuery = function (text) {
      var textLower = text.toLowerCase();
      return queryWords.every(function (w) {
        return textLower.indexOf(w) >= 0;
      });
    };

    var matchScore = function (text) {
      var textLower = text.toLowerCase();
      var count = 0;
      queryWords.forEach(function (w) {
        /* v8 ignore next -- unreachable: matchScore only runs on names that already passed matchesQuery (every word present), so indexOf is always >= 0 */
        if (textLower.indexOf(w) >= 0) count++;
      });
      return count;
    };

    var localLines = [];
    state.vehicles.forEach(function (entry) {
      var v = entry.data;
      if (!providerAllows(v.source)) return;
      if (v.line.toLowerCase() === queryLower || matchesQuery(v.lineFull) || matchesQuery(v.line)) {
        localLines.push({ type: 'line', vehicle: v });
      }
    });

    var localStops = [];
    state.allStops.forEach(function (entry) {
      var s = entry.data;
      if (!providerAllows(s.source)) return;
      if (!stopModeAllows(s)) return;
      if (matchesQuery(s.name)) {
        localStops.push({ type: 'stop', stop: s, score: matchScore(s.name) });
      }
    });
    localStops.sort(function (a, b) {
      /* v8 ignore next -- unreachable: matchesQuery requires every query word present, so all localStops entries score queryWords.length; scores are always equal */
      if (b.score !== a.score) return b.score - a.score;
      var center = state.map.getCenter();
      var da = Math.abs(a.stop.lat - center.lat) + Math.abs(a.stop.lon - center.lng);
      var db = Math.abs(b.stop.lat - center.lat) + Math.abs(b.stop.lon - center.lng);
      return da - db;
    });

    var nameCount = {};
    localStops.forEach(function (r) {
      var n = r.stop.name;
      nameCount[n] = (nameCount[n] || 0) + 1;
    });
    var nameSeen = {};
    localStops = localStops.filter(function (r) {
      if (nameCount[r.stop.name] > 1 && !r.stop.platform) {
        var key = r.stop.name + '|' + r.stop.lat + '|' + r.stop.lon;
        if (nameSeen[key]) return false;
        nameSeen[key] = true;
      }
      return true;
    });
    localStops.forEach(function (r) {
      if (nameCount[r.stop.name] > 1) {
        r.stop._disambig = true;
      }
    });

    this._asyncLines = [];
    this._asyncStops = [];
    this._localLines = localLines;
    this._localStops = localStops.slice(0, 10);
    this._queryWords = queryWords;

    this._renderCombined();

    var center = state.map.getCenter();
    var isLineQuery = /^[a-z0-9]{1,6}$/i.test(query.trim());

    if (isLineQuery && localLines.length === 0) {
      trackedFetch(CONFIG.apiBase + '/line_search?q=' + encodeURIComponent(query.trim()))
        .then(function (r) {
          return r.ok ? r.json() : null;
        })
        .then(function (data) {
          if (!data || self._searchSeq !== searchId) return;
          self._asyncLines = (data.vehicles || [])
            .filter(function (v) {
              return providerAllows(v.source);
            })
            .map(function (v) {
              return { type: 'line', vehicle: v, remote: true };
            });
          self._renderCombined();
        })
        .catch(function () {});
    }

    var enabledSources = settings._enabledSourceIds();
    var sourcesQuery =
      enabledSources === null ? '' : '&sources=' + encodeURIComponent(enabledSources.join(','));
    var modesQuery =
      '&modes=' + encodeURIComponent(state.trainsEnabled ? 'bus,sev,rail' : 'bus,sev');
    trackedFetch(
      CONFIG.apiBase +
        '/search?q=' +
        encodeURIComponent(query) +
        '&lat=' +
        center.lat.toFixed(5) +
        '&lon=' +
        center.lng.toFixed(5) +
        sourcesQuery +
        modesQuery,
    )
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (data) {
        if (!data || self._searchSeq !== searchId) return;
        var seen = new Set();
        var seenCoords = new Set();
        self._localStops.forEach(function (r) {
          if (r.stop) {
            seen.add(r.stop.extId);
            seenCoords.add(r.stop.name + '|' + r.stop.lat + '|' + r.stop.lon);
          }
        });
        self._asyncStops = (data.results || [])
          .filter(function (s) {
            if (!providerAllows(s.source)) return false;
            if (!stopModeAllows(s)) return false;
            if (seen.has(s.extId)) return false;
            var coordKey = s.name + '|' + s.lat + '|' + s.lon;
            if (seenCoords.has(coordKey)) return false;
            return true;
          })
          .map(function (s) {
            return { type: 'stop', stop: s };
          });
        self._asyncStops.forEach(function (r) {
          var sameName = self._localStops.some(function (l) {
            return l.stop && l.stop.name === r.stop.name;
          });
          if (sameName) r.stop._disambig = true;
        });
        self._renderCombined();
      })
      .catch(function () {});
  },

  _searchSeq: 0,
  _asyncLines: [],
  _asyncStops: [],
  _localLines: [],
  _localStops: [],

  _renderCombined: function () {
    var lines = this._asyncLines.length > 0 ? this._asyncLines : this._localLines;
    var qw = this._queryWords || [];
    var asyncWithScore = this._asyncStops.map(function (r) {
      var textLower = (r.stop.name || '').toLowerCase();
      var score = 0;
      qw.forEach(function (w) {
        if (textLower.indexOf(w) >= 0) score++;
      });
      return { type: r.type, stop: r.stop, score: score };
    });
    var stops = this._localStops.concat(asyncWithScore);
    stops.sort(function (a, b) {
      var sa = a.score || 0;
      var sb = b.score || 0;
      return sb - sa;
    });
    var combined = lines.concat(stops.slice(0, 15));
    this.renderResults(combined);
  },

  renderResults: function (results) {
    this.results.replaceChildren();
    if (results.length === 0) {
      var emptyItem = document.createElement('div');
      emptyItem.className = 'search-result-item';
      var emptyInfo = document.createElement('span');
      emptyInfo.className = 'search-result-info';
      var emptyName = document.createElement('span');
      emptyName.className = 'search-result-name';
      emptyName.textContent = t('no_results');
      emptyInfo.appendChild(emptyName);
      emptyItem.appendChild(emptyInfo);
      this.results.appendChild(emptyItem);
      this.results.hidden = false;
      return;
    }

    var self = this;
    results.forEach(function (r) {
      var item = document.createElement('div');
      item.className = 'search-result-item';

      if (r.type === 'line') {
        var v = r.vehicle;
        var icon = document.createElement('span');
        icon.className = 'search-result-icon search-result-icon--line';
        icon.textContent = v.line;

        var info = document.createElement('span');
        info.className = 'search-result-info';
        var name = document.createElement('div');
        name.className = 'search-result-name';
        name.textContent = v.direction;
        var detail = document.createElement('div');
        detail.className = 'search-result-detail';
        var nextStop = v.stops && v.stops[0] ? v.stops[0].name : '';
        detail.textContent = nextStop ? '→ ' + nextStop : '';
        info.appendChild(name);
        info.appendChild(detail);

        item.appendChild(icon);
        item.appendChild(info);

        if (v.delay !== null) {
          var delay = document.createElement('span');
          delay.className = 'search-result-delay';
          var cls = getDelayClass(v.delay);
          if (cls === 'ontime') delay.style.color = 'var(--color-ontime)';
          else if (cls === 'delayed') delay.style.color = 'var(--color-delayed)';
          else if (cls === 'major-delay') delay.style.color = 'var(--color-major-delay)';
          else if (cls === 'early') delay.style.color = 'var(--color-early)';
          delay.textContent = getDelayText(v.delay);
          item.appendChild(delay);
        }

        item.addEventListener('click', function () {
          self.results.hidden = true;
          self.input.value = '';
          state._navigating = true;
          var localEntry = state.vehicles.get(v.jid);
          if (localEntry) {
            state.map.setView([v.lat, v.lon], 16);
            ui.selectJourney(localEntry.data);
          } else {
            state.map.setView([v.lat, v.lon], 15);
            ui.focusJourneyById(v.jid, { nameS: v.line, name: v.lineFull });
          }
        });
      } else if (r.type === 'stop') {
        var s = r.stop;
        var icon2 = document.createElement('span');
        icon2.className = 'search-result-icon search-result-icon--stop';
        icon2.textContent = 'H';

        var info2 = document.createElement('span');
        info2.className = 'search-result-info';
        var name2 = document.createElement('div');
        name2.className = 'search-result-name';
        name2.textContent = s.name + stopPlatformSuffix(s);
        info2.appendChild(name2);

        if (s._disambig) {
          var detail2 = document.createElement('div');
          detail2.className = 'search-result-detail';
          detail2.textContent = s.lat.toFixed(5) + ', ' + s.lon.toFixed(5) + ' · ID ' + s.extId;
          info2.appendChild(detail2);
        }

        item.appendChild(icon2);
        item.appendChild(info2);

        item.addEventListener('click', function () {
          self.results.hidden = true;
          self.input.value = '';
          state._navigating = true;
          state.map.setView([s.lat, s.lon], 17);
          ui.showStationBoard(s);
        });
      }

      self.results.appendChild(item);
    });

    this.results.hidden = false;
  },
};
