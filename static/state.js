import { CONFIG } from './config.js';

// SSE realtime window for a subscribed stationboard (minutes). The full board is
// fetched at dur=1440 and paginated client-side; the per-tick SSE push only keeps
// the next 2h current. Single source of truth: api.subscribeBoard subscribes at
// this window AND ui.reconcileBoard uses it for the authoritative-zone top, so the
// two can never desync. Lives here (shared low-level module, no import cycle).
export var SSE_BOARD_DUR = 120;

// === STATE ===
export var state = {
  map: null,
  vehicles: new Map(),
  trains: new Map(),
  trainsEnabled: false,
  trainsUntil: 0,
  trainLayer: null,
  allStops: new Map(),
  stopLayer: null,
  selectedJid: null,
  selectedJourneyData: null,
  selectedStop: null,
  _activeStationBoardType: 'DEP', // mirrors StationSelection.board_type server-side
  // Stationboard cache (per board type). The full-day board is fetched once
  // (dur=1440, capped by HAFAS at 50), realtime is kept fresh by the 2h SSE
  // reconcile, and a 1h TTL refetches. `data != null` is the "loaded" flag
  // (no separate boolean). Horizon = how far the user has paged (load-more),
  // independent of data coverage. RetryAt = backoff gate after a failed fetch.
  // Fetching = in-flight guard so the 1s TTL ticker can't stack refetches.
  _stationDepData: null,
  _stationArrData: null,
  _stationDepFetchedAt: null,
  _stationArrFetchedAt: null,
  _stationDepFetching: false,
  _stationArrFetching: false,
  _stationDepHorizon: 0,
  _stationArrHorizon: 0,
  _stationDepRetryAt: 0,
  _stationArrRetryAt: 0,
  _stationDepDur: 60,
  _stationArrDur: 60,
  // Rolling ring of paging-horizon changes (per board) for the debug dump, so a
  // "board resets to default" report is diagnosable: which cause moved the
  // horizon, and whether a reconcile dropped entries. Bounded (see _pushHorizonLog).
  _boardHorizonLog: [],
  routeLayer: null,
  routeStopMarkers: [],
  routeCoords: null,
  consecutiveErrors: 0,
  lastUpdate: null,
  serverTimeMin: null,
  serverTimeStamp: null,
  // Server calendar date (YYYYMMDD) from the same tick as serverTimeMin, so the
  // stationboard math can anchor "now" to the board's service date across a
  // local-midnight rollover (see serverNowMinRel). Null until the first tick.
  serverDate: null,
  panelState: 'hidden',
  followBus: false,
  _followPanning: false,
  _followPanTimeout: null,
  // Ring buffer of follow-pan decisions for the debug dump (see refresh._flog).
  _followLog: [],
  _notStartedJid: null,
  _notStartedSince: 0,
  _notStartedLastPoll: 0,
  // Journey-ended detection: the jid for which we've seen a LIVE position this
  // selection. A journey that was live and then loses its position has ended
  // once its (delay-aware) last stop time passes; the schedule "last stop +
  // 5 min" rule alone misses buses that lose GPS before their final stop and
  // misclassifies them as not-started. Reset on selection change. See refresh.js.
  _selectedHadPosJid: null,
  // jid of a journey that has ENDED while selected. markers.updateAll must not
  // re-add its marker from a still-interpolated vehicles payload (CALC keeps
  // the bus in the ring past the real end), which would otherwise resurrect
  // the marker showJourneyEnded just removed. Cleared on selection change.
  _endedJid: null,
  _journeyReqSeq: 0,
  // geolocation watchPosition id for the live user-location dot; null when
  // no watch is active. Replaces the old per-tick getCurrentPosition poll.
  _geoWatchId: null,
  // Last geolocation fix {lat, lon, accuracy, ts}, set in the watchPosition
  // success callback (map.js). NOT cleared by stopLocationWatch — the debug
  // dump surfaces its age so a stale fix is visible.
  _geoLastFix: null,
  _stopProgressTimer: null,
  _pendingRestore: null,
  _restoreInProgress: false,
  _errorUntil: 0,
  _lastBusCount: 0,
  // increment on user gesture; async handlers compare captured-vs-current to detect interruption
  _userInteractionSeq: 0,
  _appVersion: null,
  _appVersionFetch: null,
  _lastConnectedClients: undefined,
  // Debug-dump ring buffers (bounded, mirror the _followLog pattern). Only read
  // by busradarDump; the JS-error ring lives on window.__busradarErrors instead
  // because debug-console.js is import-free and must not import state.
  _fetchLog: [],
  _sseLog: [],
  // Last viewport payload actually POSTed to /stream/viewport (carries the
  // follow-widened bbox); captured in _sendCurrentViewport.
  _lastViewportPayload: null,
  // Service-worker registration + cached-version, captured in init.js (prod https
  // only, so null in dev/http/tests).
  _swRegistration: null,
  _swCacheVersion: null,
  // SSE connection state. 'connecting' | 'open' | 'reconnecting' | 'failed-terminal'.
  _sseState: 'connecting',
  // One-shot latch for the version-update banner. Once set, stays set for the
  // rest of the session even after dismissal; reload of the page resets it.
  // Intent: don't pester the user with the same banner across multiple polls.
  _versionUpdateBannerShown: false,
};

// Buses and trains have separate marker maps but share selection/follow
// lookups by JID.
export function findVehicleEntry(jid) {
  if (!jid) return null;
  return state.vehicles.get(jid) || state.trains.get(jid) || null;
}

// === I18N ===
export function t(key, params) {
  var lang = (settings.current && settings.current.lang) || 'de';
  var table = window.I18N[lang] || window.I18N.de;
  if (!table[key]) table = window.I18N.de;
  var str = table[key] || key;
  if (params) {
    Object.keys(params).forEach(function (k) {
      str = str.split('{' + k + '}').join(String(params[k]));
    });
  }
  return str;
}

export function applyI18n(root) {
  root.querySelectorAll('[data-i18n]').forEach(function (el) {
    el.textContent = t(el.getAttribute('data-i18n'));
  });
  root.querySelectorAll('[data-i18n-placeholder]').forEach(function (el) {
    el.placeholder = t(el.getAttribute('data-i18n-placeholder'));
  });
  root.querySelectorAll('[data-i18n-aria]').forEach(function (el) {
    el.setAttribute('aria-label', t(el.getAttribute('data-i18n-aria')));
  });
  document.documentElement.lang = (settings.current && settings.current.lang) || 'de';
}

// === DEBUG ===
// Low-level verbose logger, gated on window.__busradarVerbose (set by the
// debug menu's Verbose toggle, or directly from the console/Playwright). Lives
// here — the shared low-level module — so refresh.js and others can import it
// without an import cycle. Call sites additionally guard on the flag so the
// argument string is never built when verbose is off; this self-guard makes a
// direct debugLog() call a no-op too. Routes through console.log so the output
// lands in the always-on console ring (debug-console.js) and the dump.
export function debugLog() {
  if (!window.__busradarVerbose) return;
  var args = Array.prototype.slice.call(arguments);
  args.unshift('[verbose]');
  try {
    console.log.apply(console, args);
  } catch (e) {}
}

// === UTILITIES ===

export function decodePolyline(encoded, precision) {
  precision = precision || 1e5;
  var points = [];
  var index = 0,
    lat = 0,
    lng = 0;
  while (index < encoded.length) {
    var shift = 0,
      result = 0,
      byte;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    lat += result & 1 ? ~(result >> 1) : result >> 1;

    shift = 0;
    result = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    lng += result & 1 ? ~(result >> 1) : result >> 1;

    points.push([lat / precision, lng / precision]);
  }
  return points;
}

export function formatTime(hafasTime) {
  if (!hafasTime || hafasTime.length < 4) return '';
  var offset = 0;
  if (hafasTime.length > 6) {
    offset = parseInt(hafasTime.slice(0, hafasTime.length - 6), 10);
    if (isNaN(offset)) return '';
    hafasTime = hafasTime.slice(hafasTime.length - 6);
  }
  var h = parseInt(hafasTime.slice(0, 2), 10) + offset * 24;
  var m = hafasTime.slice(2, 4);
  if (!isFinite(h)) return '';
  h = h % 24;
  return h + ':' + m;
}

export function getDayOffset(hafasTime) {
  if (!hafasTime) return 0;
  if (hafasTime.length > 6) {
    var n = parseInt(hafasTime.slice(0, hafasTime.length - 6), 10);
    return isNaN(n) || n < 0 ? 0 : n;
  }
  var h = parseInt(hafasTime.slice(0, 2), 10);
  return !isNaN(h) && h >= 24 ? Math.floor(h / 24) : 0;
}

export function parseHafasTimeToMin(t) {
  if (!t || t.length < 4) return null;
  if (!/^\d+$/.test(t)) return null;
  var offset = 0;
  if (t.length > 6) {
    offset = parseInt(t.slice(0, t.length - 6), 10);
    t = t.slice(t.length - 6);
  }
  var h = parseInt(t.slice(0, 2), 10);
  var m = parseInt(t.slice(2, 4), 10);
  return (h + offset * 24) * 60 + m;
}

export function calcDelay(timeS, timeR) {
  if (!timeS || !timeR) return null;
  var plan = parseHafasTimeToMin(timeS);
  var real = parseHafasTimeToMin(timeR);
  if (plan === null || real === null) return null;
  var delay = real - plan;
  if (delay < -720) delay += 1440;
  else if (delay > 720) delay -= 1440;
  return delay;
}

// Server clock extrapolated to "now" (minutes-of-day, fractional) from the last
// serverTime tick + wall-clock elapsed. Returns null when no server time has
// arrived yet. Lives here (shared low-level module) so both refresh.js (journey
// end-detection, debug dump) and ui.js (stationboard reconcile window) can use
// it without an import cycle. serverTimeMin/serverTimeStamp are set together, so
// a null serverTimeMin implies elMs 0 — behaviour matches the old inline form.
export function derivedServerNowMin() {
  if (state.serverTimeMin == null) return null;
  var elMs = state.serverTimeStamp ? Date.now() - state.serverTimeStamp : 0;
  return state.serverTimeMin + elMs / 60000;
}

// Whole-day difference (to - from) between two HAFAS YYYYMMDD date strings.
// Both are structurally validated first (8 digits, plausible year, month 1-12,
// day 1-31); anything else returns 0 so a corrupt/missing upstream date can
// never produce a huge or NaN day shift (Date.UTC silently normalises overflow
// like "99999999" into a finite far-future date). Month is 0-indexed for Date.UTC.
export function dateDiffDays(from, to) {
  var parse = function (s) {
    if (typeof s !== 'string' || !/^\d{8}$/.test(s)) return null;
    var y = parseInt(s.slice(0, 4), 10);
    var mo = parseInt(s.slice(4, 6), 10);
    var d = parseInt(s.slice(6, 8), 10);
    if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    return Date.UTC(y, mo - 1, d);
  };
  var a = parse(from);
  var b = parse(to);
  if (a == null || b == null) return 0;
  return Math.round((b - a) / 86400000);
}

// "Now" as an absolute minute in the board's service-date frame: minute-of-day
// plus the whole-day gap between the board's base date (sD) and the current
// server date. This keeps "now" in the SAME frame as the day-shifted board
// entry times, so a comparison stays correct across local midnight (until the
// hourly refetch renews sD). Null when no server clock yet; falls back to plain
// minute-of-day when serverDate is unknown (sD-frame assumed to be today).
export function serverNowMinRel(baseDate) {
  var now = derivedServerNowMin();
  if (now == null) return null;
  if (!state.serverDate || !baseDate) return now;
  // Clamp the day gap to [0,2] like entryDateShiftDays: normal staleness is 0-1
  // day (the board is refetched hourly), so a corrupt/far-off sD can't throw the
  // anchor astronomically off. Bounds the whole-board "now" the same way entries
  // are bounded, keeping both sides of the comparison in a sane range.
  var days = Math.min(2, Math.max(0, dateDiffDays(baseDate, state.serverDate)));
  return now + days * 1440;
}

// Append a paging-horizon change to the bounded debug ring (dep/arr board).
// Kept small; the debug dump serialises non-finite from/to as a string sentinel
// (this stores the raw numeric values — the live horizon stays numeric).
export function _pushHorizonLog(entry) {
  var log = state._boardHorizonLog;
  log.push(entry);
  if (log.length > 30) log.shift();
}

export function getDelayClass(delay) {
  if (delay === null || delay === undefined) return 'nodata';
  if (delay <= -2) return 'early';
  if (delay <= 2) return 'ontime';
  if (delay <= 5) return 'delayed';
  return 'major-delay';
}

export function getDelayText(delay) {
  if (delay === null || delay === undefined) return t('no_realtime');
  if (delay === 0) return '±0';
  return (delay > 0 ? '+' : '') + delay + ' min';
}

export function parseCoord(val, min, max) {
  if (!val || !val.trim()) return null;
  var n = Number(val);
  return isFinite(n) && n >= min && n <= max ? n : null;
}

export function parseZoom(val) {
  if (!val || !val.trim()) return null;
  if (!/^\d+(\.\d+)?$/.test(val.trim())) return null;
  var n = Number(val);
  return Number.isInteger(n) && n >= 1 && n <= 19 ? n : null;
}

var STOP_DEDUP_NEAR_M = 15;
var STOP_DEDUP_NAME_M = 75;
var STOP_NAME_IGNORE = new Set(['steig', 'bus', 'bf']);

function stopDistanceM(a, b) {
  var lat1 = Number(a.lat);
  var lon1 = Number(a.lon);
  var lat2 = Number(b.lat);
  var lon2 = Number(b.lon);
  if (!isFinite(lat1 + lon1 + lat2 + lon2)) return Infinity;
  var midLat = ((lat1 + lat2) / 2) * (Math.PI / 180);
  var dlat = (lat2 - lat1) * 111000;
  var dlon = (lon2 - lon1) * 111000 * Math.cos(midLat);
  return Math.sqrt(dlat * dlat + dlon * dlon);
}

function stopNameTokens(name) {
  var normalized = String(name || '')
    .toLowerCase()
    .replace(/ß/g, 'ss');
  normalized = normalized.replace(/\([^)]*\)/g, ' ');
  normalized = normalized.replace(/[^0-9a-zäöü]+/g, ' ');
  var tokens = new Set();
  normalized.split(/\s+/).forEach(function (tok) {
    if (tok === 'hauptbahnhof' || tok === 'hbf') tok = 'bahnhof';
    if (tok.length > 1 && !STOP_NAME_IGNORE.has(tok)) tokens.add(tok);
  });
  return tokens;
}

function isSubset(setA, setB) {
  var subset = true;
  setA.forEach(function (tok) {
    if (!setB.has(tok)) subset = false;
  });
  return subset;
}

function stopNamesMatch(nameA, nameB) {
  var ta = stopNameTokens(nameA);
  var tb = stopNameTokens(nameB);
  if (ta.size === 0 || tb.size === 0) return false;
  if (isSubset(ta, tb) || isSubset(tb, ta)) return true;
  var shared = 0;
  ta.forEach(function (tok) {
    if (tb.has(tok)) shared++;
  });
  return shared * 4 >= (ta.size + tb.size - shared) * 3;
}

// Same physical platform from two providers. Same-source stops stay separate;
// DHID parent/platform/mode decides when both sides expose hierarchy metadata.
// Sources without DHID (RMV/Saar) fall back to proximity + name within one mode.
export function stopsAreDuplicates(a, b) {
  if (String(a.source || '') === String(b.source || '')) return false;
  var modeA = a.mode || 'bus';
  var modeB = b.mode || 'bus';
  if (modeA !== modeB) return false;
  var parentA = a.parent_id || '';
  var parentB = b.parent_id || '';
  if (parentA && parentB) {
    if (parentA !== parentB) return false;
    var platformA = a.platform_id || '';
    var platformB = b.platform_id || '';
    if (platformA && platformB) return platformA === platformB;
    return true;
  }
  var distance = stopDistanceM(a, b);
  if (distance <= STOP_DEDUP_NEAR_M) return true;
  if (distance > STOP_DEDUP_NAME_M) return false;
  return stopNamesMatch(a.name, b.name);
}

// === HAFAS MESSAGES ===
// HAFAS reuses two-letter codes for vehicle/fleet annotations, but the
// mapping isn't stable — what was `ae` last year is `ad` this year, and
// the technical-spec codes (`ib`/`ic` ↔ `ii`/`ij`) rotate similarly. The
// memory note says: "Codes are NOT standardised — gleicher Code hat
// verschiedene Bedeutung je nach HAFAS-Installation." So match on the
// txtN payload instead: internal fleet/vehicle annotations always start
// with "Fahrtart " (classification) or contain "in mm" (dimension specs)
// or end in measurement units we don't want users to see. The set of
// codes stays here as a fast-path fallback for legacy categories we
// already know about — `Set` for O(1) lookup so the list can grow with
// future HAFAS rotations without slowing the per-message check.
var HAFAS_IGNORE_CODES = new Set([
  'ae',
  'au',
  'az',
  'ai',
  'ac',
  'ib',
  'ic',
  'ad',
  'ii',
  'ij',
  // Internal course-section metadata ("0;0;0;0;0;0 (start - end)"); no user-facing information.
  'ka',
]);
// HAFAS type "I" is internal metadata, not a disruption message. These two
// codes carry data worth showing to the user; prefixing them with their
// meaning keeps the raw value out of the banner as an unexplained number.
var HAFAS_INTERNAL_LABELS = {
  rt: 'hafas_train_number',
  fd: 'hafas_vehicle_run',
};
// Generic journey message HAFAS attaches to any partially cancelled journey,
// including one where every cancelled stop has an added replacement at the
// same station. The UI keeps it only when a stop is actually omitted.
export var HAFAS_PARTIAL_CANCELLATION_CODE =
  'text.realtime.journey.partially.cancelled.unspecified';
var HAFAS_IGNORE_TEXT_PATTERNS = [
  /^Fahrtart\s/i, // Internal classification codes (L, X, LS, LM, …)
  /\bin\s*mm\b/i, // Vehicle dimensions in millimetres
  /^Ohne\s+Einstiegshilfe\b/i, // Negative accessibility info — DB itself hides this
];

function _hafasShouldIgnoreText(text) {
  for (var i = 0; i < HAFAS_IGNORE_TEXT_PATTERNS.length; i++) {
    if (HAFAS_IGNORE_TEXT_PATTERNS[i].test(text)) return true;
  }
  return false;
}

export function extractHafasMessages(common, msgL, stopL) {
  var remL = (common && common.remL) || [];
  var journeyLevel = [];
  var perStopByLocX = Object.create(null);
  if (!msgL || !msgL.length) return { journeyLevel: journeyLevel, perStopByLocX: perStopByLocX };

  var firstLocX = stopL && stopL.length > 0 && stopL[0].locX != null ? stopL[0].locX : -1;
  var lastLocX =
    stopL && stopL.length > 1 && stopL[stopL.length - 1].locX != null
      ? stopL[stopL.length - 1].locX
      : -1;

  var seen = Object.create(null);
  for (var i = 0; i < msgL.length; i++) {
    var msg = msgL[i];
    if (msg.type !== 'REM' && msg.type !== 'HIM') continue;
    var rem = msg.type === 'REM' ? remL[msg.remX] : null;
    var text = '';
    var code = '';
    if (msg.type === 'REM' && rem) {
      if (!rem.txtN) continue;
      code = (rem.code || '').trim().toLowerCase();
      if (HAFAS_IGNORE_CODES.has(code)) continue;
      // Intentionally matches C0/C1 control chars to strip them from untrusted HAFAS text.
      text = String(rem.txtN)
        .replace(/[\x00-\x1F\x7F]/g, ' ') // eslint-disable-line no-control-regex
        .trim()
        .slice(0, 500);
      if (_hafasShouldIgnoreText(text)) continue;
      var internalLabel = HAFAS_INTERNAL_LABELS[code];
      if (internalLabel) {
        text = t(internalLabel) + ': ' + text;
      } else if (String(rem.type || '').toUpperCase() === 'I') {
        // Other internal metadata has no user-facing meaning.
        continue;
      }
    } else if (msg.type === 'HIM') {
      var himL = (common && common.himL) || [];
      var him = himL[msg.himX];
      if (!him || !him.head) continue;
      // Intentionally matches C0/C1 control chars to strip them from untrusted HAFAS text.
      text = String(him.head)
        .replace(/[\x00-\x1F\x7F]/g, ' ') // eslint-disable-line no-control-regex
        .trim()
        .slice(0, 500);
    }
    if (!text) continue;

    var key = (rem ? rem.code || '' : 'HIM:' + (msg.himX || 0)) + '|' + text;

    var hasScopedRange =
      msg.fLocX != null && msg.tLocX != null && msg.fLocX >= 0 && msg.tLocX >= msg.fLocX;
    var isJourneyWide;
    if (!hasScopedRange) {
      isJourneyWide = true;
    } else if (firstLocX === lastLocX) {
      isJourneyWide = msg.fLocX === firstLocX && msg.tLocX === lastLocX;
    } else {
      isJourneyWide = msg.fLocX <= firstLocX && msg.tLocX >= lastLocX;
    }

    if (hasScopedRange && !isJourneyWide) {
      var startIdx = msg.fLocX;
      var stopKey = startIdx + ':' + key;
      if (!seen[stopKey]) {
        seen[stopKey] = true;
        if (!perStopByLocX[startIdx]) perStopByLocX[startIdx] = [];
        perStopByLocX[startIdx].push({ text: text, code: code });
      }
    } else {
      if (seen['j:' + key]) continue;
      seen['j:' + key] = true;
      journeyLevel.push({ text: text, code: code });
    }
  }
  return { journeyLevel: journeyLevel, perStopByLocX: perStopByLocX };
}

function _stopLocName(locL, stop) {
  var loc = stop.locX != null && stop.locX >= 0 && stop.locX < locL.length ? locL[stop.locX] : null;
  return loc && loc.name ? String(loc.name).trim() : '';
}

// Names of stops HAFAS marks as cancelled or added, deduplicated in journey
// order. HAFAS models a changed stop as a cancelled scheduled stop plus an
// added replacement, so the same name can appear in both lists. A paired
// replacement only counts as changed when the scheduled time or platform
// differs; a realtime-only replacement leaves it a normal stop.
function _rawPlatform(value) {
  if (value == null) return '';
  if (typeof value === 'object') return String(value.txt || '').trim();
  return String(value).trim();
}

// HAFAS rail stops use `aPlatfS`/`dPlatfR`; bus stops use the shorter
// `aPltfS`/`dPltfR` (often an object with the platform in `txt`).
function _platformValue(stop, side, kind) {
  var raw = stop[side + 'Platf' + kind];
  if (raw == null) raw = stop[side + 'Pltf' + kind];
  return _rawPlatform(raw);
}

export function stopPlatforms(stop) {
  var arrS = _platformValue(stop, 'a', 'S');
  var arrR = _platformValue(stop, 'a', 'R');
  var depS = _platformValue(stop, 'd', 'S');
  var depR = _platformValue(stop, 'd', 'R');
  return {
    arrival: arrR || arrS,
    departure: depR || depS,
    arrivalScheduled: arrS,
    arrivalRealtime: arrR,
    departureScheduled: depS,
    departureRealtime: depR,
  };
}

function _stopPlatform(stop, side) {
  var p = stopPlatforms(stop);
  return side === 'a' ? p.arrival : p.departure;
}

function _normalStopPlatformChange(stop) {
  var p = stopPlatforms(stop);
  if (p.arrivalRealtime && p.arrivalScheduled && p.arrivalRealtime !== p.arrivalScheduled) {
    return { from: p.arrivalScheduled, to: p.arrivalRealtime };
  }
  if (p.departureRealtime && p.departureScheduled && p.departureRealtime !== p.departureScheduled) {
    return { from: p.departureScheduled, to: p.departureRealtime };
  }
  return null;
}

function _planTimeChanged(oldTime, newTime) {
  return !!oldTime && !!newTime && String(oldTime) !== String(newTime);
}

function _replacementPlatformChange(can, add) {
  var arrOld = _stopPlatform(can, 'a');
  var arrNew = _stopPlatform(add, 'a');
  if (arrOld && arrNew && arrOld !== arrNew) {
    return { from: arrOld, to: arrNew };
  }
  var depOld = _stopPlatform(can, 'd');
  var depNew = _stopPlatform(add, 'd');
  if (depOld && depNew && depOld !== depNew) {
    return { from: depOld, to: depNew };
  }
  return null;
}

function _classifyReplacement(can, add) {
  var platform = _replacementPlatformChange(can, add);
  var timeChanged =
    _planTimeChanged(can.aTimeS, add.aTimeS) || _planTimeChanged(can.dTimeS, add.dTimeS);
  return {
    changed: !!platform || timeChanged,
    platformFrom: platform ? platform.from : '',
    platformTo: platform ? platform.to : '',
  };
}

function _pairStopChanges(locL, stops) {
  var cancelled = [];
  var added = [];
  stops.forEach(function (stop, idx) {
    if (!stop) return;
    var name = _stopLocName(locL, stop);
    if (!name) return;
    if (stop.isAdd) {
      added.push({ idx: idx, name: name, stop: stop });
    } else if (stop.dCncl || stop.aCncl || stop.isCncl) {
      cancelled.push({ idx: idx, name: name, stop: stop });
    }
  });
  var usedAdded = Object.create(null);
  var pairs = [];
  cancelled.forEach(function (can) {
    var best = null;
    var bestDist = Infinity;
    added.forEach(function (add) {
      if (usedAdded[add.idx] || add.name !== can.name) return;
      var dist = Math.abs(add.idx - can.idx);
      if (dist < bestDist) {
        bestDist = dist;
        best = add;
      }
    });
    if (best) {
      usedAdded[best.idx] = true;
      pairs.push({ can: can, add: best });
    }
  });
  return pairs;
}

export function summarizeStopChanges(common, stopL) {
  var locL = (common && common.locL) || [];
  var stops = stopL || [];
  var cancelled = [];
  var additional = [];
  var replaced = [];
  var changed = [];
  var seenCancelled = Object.create(null);
  var seenAdditional = Object.create(null);
  var seenReplaced = Object.create(null);
  var seenChanged = Object.create(null);
  stops.forEach(function (stop) {
    if (!stop) return;
    var name = _stopLocName(locL, stop);
    if (!name) return;
    if ((stop.dCncl || stop.aCncl || stop.isCncl) && !seenCancelled[name]) {
      seenCancelled[name] = true;
      cancelled.push(name);
    }
    if (stop.isAdd && !seenAdditional[name]) {
      seenAdditional[name] = true;
      additional.push(name);
    }
  });
  _pairStopChanges(locL, stops).forEach(function (pair) {
    var name = pair.can.name;
    if (!seenReplaced[name]) {
      seenReplaced[name] = true;
      replaced.push(name);
    }
    if (_classifyReplacement(pair.can.stop, pair.add.stop).changed && !seenChanged[name]) {
      seenChanged[name] = true;
      changed.push(name);
    }
  });
  stops.forEach(function (stop) {
    if (!stop || stop.isAdd || stop.dCncl || stop.aCncl || stop.isCncl) return;
    var name = _stopLocName(locL, stop);
    if (!name || seenChanged[name]) return;
    if (_normalStopPlatformChange(stop)) {
      seenChanged[name] = true;
      changed.push(name);
    }
  });
  return { cancelled: cancelled, additional: additional, replaced: replaced, changed: changed };
}

// Collapse HAFAS's cancelled-original + added-replacement stop pair into one
// row. The original is hidden; the replacement is marked changed only for a
// platform or scheduled-time difference. Real-time-only replacements stay
// plain stops. Unpaired cancellations and additions keep their own status.
export function collapseReplacementStops(common, stopL) {
  var locL = (common && common.locL) || [];
  var stops = stopL || [];
  var hide = Object.create(null);
  var replacementInfo = Object.create(null);
  _pairStopChanges(locL, stops).forEach(function (pair) {
    hide[pair.can.idx] = true;
    replacementInfo[pair.add.idx] = _classifyReplacement(pair.can.stop, pair.add.stop);
  });
  var out = [];
  stops.forEach(function (stop, idx) {
    if (hide[idx]) return;
    var info = replacementInfo[idx];
    if (info) {
      var copy = {};
      Object.keys(stop).forEach(function (key) {
        copy[key] = stop[key];
      });
      copy.isReplacement = true;
      if (info.changed) {
        copy.isChanged = true;
        if (info.platformFrom) {
          copy.platformFrom = info.platformFrom;
          copy.platformTo = info.platformTo;
        }
      }
      out.push(copy);
    } else if (stop && !stop.isAdd && !stop.dCncl && !stop.aCncl && !stop.isCncl) {
      var normal = _normalStopPlatformChange(stop);
      if (normal) {
        var normalCopy = {};
        Object.keys(stop).forEach(function (key) {
          normalCopy[key] = stop[key];
        });
        normalCopy.isChanged = true;
        normalCopy.platformFrom = normal.from;
        normalCopy.platformTo = normal.to;
        out.push(normalCopy);
      } else {
        out.push(stop);
      }
    } else {
      out.push(stop);
    }
  });
  return out;
}

// === SETTINGS ===
export var SETTINGS_KEY = 'busradar_settings_v1';
export var settings = {
  defaults: {
    interpolation: true,
    theme: 'dark',
    posMode: 'CALC',
    lang: 'de',
    showLocation: false,
    disabledProviders: [],
  },
  current: null,
  providers: [],
  feedHealth: {},
  _onProvidersChanged: null,
  _saveTimer: null,
  _userInterpolation: true,
  // Monotonic counter bumped by every showLocation toggle. The async
  // geolocation success/error callbacks capture their value at click time
  // and no-op if the counter has moved on — protects against on→off race
  // where the async cb would otherwise resurrect showLocation=true.
  _locationToggleNonce: 0,

  init: function () {
    var stored = this._loadAndValidate();
    if (
      !stored.theme &&
      window.matchMedia &&
      window.matchMedia('(prefers-color-scheme: light)').matches
    ) {
      stored.theme = 'light';
    }
    if (!stored.lang) {
      stored.lang = (navigator.language || 'de').toLowerCase().startsWith('en') ? 'en' : 'de';
    }
    this.current = Object.assign({}, this.defaults, stored);
    if (
      window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches &&
      !('interpolation' in stored)
    ) {
      this.current.interpolation = false;
    }
    this._userInterpolation = this.current.interpolation;
    this._applyThemeAttr();
    applyI18n(document.body);
  },

  _loadAndValidate: function () {
    try {
      var raw = localStorage.getItem(SETTINGS_KEY);
      if (!raw) return {};
      var parsed = JSON.parse(raw);
      var validated = {};
      if (parsed.theme === 'dark' || parsed.theme === 'light') {
        validated.theme = parsed.theme;
      }
      if (typeof parsed.interpolation === 'boolean') {
        validated.interpolation = parsed.interpolation;
      }
      if (parsed.posMode === 'CALC' || parsed.posMode === 'REPORT_ONLY') {
        validated.posMode = parsed.posMode;
      }
      if (parsed.lang === 'de' || parsed.lang === 'en') {
        validated.lang = parsed.lang;
      }
      if (typeof parsed.showLocation === 'boolean') {
        validated.showLocation = parsed.showLocation;
      }
      if (Array.isArray(parsed.disabledProviders)) {
        var disabled = [];
        parsed.disabledProviders.forEach(function (id) {
          if (typeof id === 'string' && id && id.length <= 200 && disabled.indexOf(id) < 0) {
            disabled.push(id);
          }
        });
        validated.disabledProviders = disabled;
      }
      return validated;
    } catch (e) {
      return {};
    }
  },

  _save: function () {
    var self = this;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(function () {
      try {
        var toSave = Object.assign({}, self.current, {
          interpolation: self._userInterpolation,
        });
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(toSave));
      } catch (e) {}
    }, 300);
  },

  _flushSave: function () {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
      try {
        var toSave = Object.assign({}, this.current, {
          interpolation: this._userInterpolation,
        });
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(toSave));
      } catch (e) {}
    }
  },

  _applyThemeAttr: function () {
    document.documentElement.setAttribute('data-theme', this.current.theme);
    var meta = document.getElementById('meta-theme-color');
    if (meta) meta.content = this.current.theme === 'light' ? '#f5f6fa' : '#0a0e1a';
  },

  applyTileLayers: function () {
    if (!state.map) return;
    var newLayer = this.current.theme === 'light' ? state.lightTileLayer : state.darkTileLayer;
    var oldLayer = this.current.theme === 'light' ? state.darkTileLayer : state.lightTileLayer;
    if (state.map.hasLayer(newLayer)) return;
    if (state.map.hasLayer(state._osmFallback)) {
      state.map.removeLayer(state._osmFallback);
    }
    if (state.map.hasLayer(oldLayer)) state.map.removeLayer(oldLayer);
    newLayer.addTo(state.map);
  },

  _updateGroup: function (groupId, value) {
    document.querySelectorAll('#' + groupId + ' .settings-opt').forEach(function (opt) {
      var isActive = opt.dataset.value === value;
      opt.classList.toggle('settings-opt--active', isActive);
      opt.setAttribute('aria-checked', String(isActive));
    });
  },

  renderProviders: function () {
    var details = document.getElementById('setting-providers');
    var list = document.getElementById('provider-list');
    if (!details || !list) return;
    if (!this.providers.length) {
      details.hidden = true;
      list.replaceChildren();
      return;
    }
    details.hidden = false;
    list.replaceChildren();
    var self = this;
    var disabled = (this.current && this.current.disabledProviders) || [];
    this.providers.forEach(function (provider) {
      var row = document.createElement('label');
      row.className = 'provider-row';
      row.setAttribute('data-provider-id', provider.id);
      var input = document.createElement('input');
      input.type = 'checkbox';
      input.className = 'provider-checkbox';
      input.checked = disabled.indexOf(provider.id) < 0;
      input.setAttribute('aria-label', provider.label || provider.id);
      input.addEventListener('change', function () {
        self.setProviderEnabled(provider.id, input.checked);
      });
      var label = document.createElement('span');
      label.className = 'provider-label';
      label.textContent = provider.label || provider.id;
      var status = document.createElement('span');
      status.className = 'provider-status';
      status.hidden = true;
      row.appendChild(input);
      row.appendChild(label);
      row.appendChild(status);
      list.appendChild(row);
    });
    this._renderProviderStatus();
  },

  updateFeedHealth: function (feeds) {
    if (!Array.isArray(feeds)) return;
    var map = {};
    feeds.forEach(function (feed) {
      if (feed && typeof feed.id === 'string' && feed.id) map[feed.id] = feed;
    });
    this.feedHealth = map;
    this._renderProviderStatus();
  },

  _feedIsWarning: function (feed) {
    return (
      !!feed && (feed.status === 'stale' || feed.status === 'no_live' || feed.status === 'error')
    );
  },

  _renderProviderStatus: function () {
    var list = document.getElementById('provider-list');
    if (!list) return;
    var rows = list.querySelectorAll('.provider-row');
    var self = this;
    rows.forEach(function (row) {
      var id = row.getAttribute('data-provider-id') || '';
      var feed = self.feedHealth[id];
      var statusEl = row.querySelector('.provider-status');
      var warning = self._feedIsWarning(feed);
      row.classList.toggle('provider-row--warning', warning);
      if (!statusEl) return;
      statusEl.hidden = !warning;
      if (!warning) {
        statusEl.textContent = '';
        statusEl.removeAttribute('title');
        return;
      }
      var statusKey =
        feed.status === 'stale'
          ? 'feed_stale'
          : feed.status === 'error'
            ? 'feed_error'
            : 'feed_no_live';
      statusEl.textContent = '⚠ ' + t(statusKey);
      statusEl.title = feed.lastRealtime
        ? t('feed_last_live', {
            time: new Date(feed.lastRealtime * 1000).toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
            }),
          })
        : '';
    });
  },

  getFeedWarnings: function () {
    var self = this;
    var enabled = this._enabledSourceIds();
    var out = [];
    var seen = Object.create(null);
    function add(feed, fallbackLabel) {
      if (!self._feedIsWarning(feed) || seen[feed.id]) return;
      seen[feed.id] = true;
      out.push(feed.label || fallbackLabel || feed.id);
    }
    if (this.providers.length) {
      this.providers.forEach(function (provider) {
        if (enabled !== null && enabled.indexOf(provider.id) < 0) return;
        add(self.feedHealth[provider.id] || provider, provider.label);
      });
    } else {
      Object.keys(this.feedHealth).forEach(function (id) {
        add(self.feedHealth[id]);
      });
    }
    return out;
  },

  setProviderEnabled: function (id, enabled) {
    if (!id || !this.current) return;
    var disabled = (this.current.disabledProviders || []).slice();
    var idx = disabled.indexOf(id);
    if (!enabled && idx < 0) disabled.push(id);
    if (enabled && idx >= 0) disabled.splice(idx, 1);
    this.current.disabledProviders = disabled;
    this._save();
    if (typeof this._onProvidersChanged === 'function') this._onProvidersChanged();
  },

  // null means "provider list not loaded yet" → server defaults to all sources.
  _enabledSourceIds: function () {
    if (!this.providers.length) return null;
    var disabled = (this.current && this.current.disabledProviders) || [];
    return this.providers
      .filter(function (provider) {
        return disabled.indexOf(provider.id) < 0;
      })
      .map(function (provider) {
        return provider.id;
      });
  },

  _updateHint: function () {
    var hint = document.getElementById('settings-hint');
    if (!state.map) {
      hint.hidden = true;
      return;
    }
    var zoom = state.map.getZoom();
    var msgs = [];
    if (zoom < CONFIG.zoomThresholdNoAnimation) {
      msgs.push(t('hint_animation_disabled'));
    }
    if (msgs.length > 0) {
      hint.textContent = '⚠ ' + msgs.join(' · ');
      hint.hidden = false;
    } else {
      hint.hidden = true;
    }
  },

  _applyPosModeConstraint: function () {
    var disable = this.current.posMode === 'REPORT_ONLY';
    this.current.interpolation = disable ? false : this._userInterpolation;
    this._updateGroup('setting-interpolation', this.current.interpolation ? 'on' : 'off');
    var group = document.getElementById('setting-interpolation');
    if (group) {
      group.setAttribute('aria-disabled', String(disable));
      group.classList.toggle('settings-options--disabled', disable);
      group.querySelectorAll('.settings-opt').forEach(function (btn) {
        if (disable) {
          btn.setAttribute('disabled', '');
          btn.setAttribute('tabindex', '-1');
        } else {
          btn.removeAttribute('disabled');
          btn.removeAttribute('tabindex');
        }
      });
    }
    var trainGroup = document.getElementById('setting-trains');
    if (trainGroup) {
      trainGroup.setAttribute('aria-disabled', String(disable));
      trainGroup.classList.toggle('settings-options--disabled', disable);
      trainGroup.querySelectorAll('.settings-opt').forEach(function (btn) {
        if (disable) {
          btn.setAttribute('disabled', '');
          btn.setAttribute('tabindex', '-1');
        } else {
          btn.removeAttribute('disabled');
          btn.removeAttribute('tabindex');
        }
      });
    }
    var hint = document.getElementById('hint-animation-disabled');
    if (hint) hint.hidden = !disable;
    if (disable) {
      state.vehicles.forEach(function (entry) {
        if (entry._animFrame) {
          cancelAnimationFrame(entry._animFrame);
          entry._animFrame = null;
        }
        if (entry.data) entry.marker.setLatLng([entry.data.lat, entry.data.lon]);
      });
    }
  },
};
