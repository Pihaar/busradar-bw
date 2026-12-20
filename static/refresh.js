import { CONFIG } from './config.js';
import {
  state,
  settings,
  t,
  getDelayClass,
  getDelayText,
  parseHafasTimeToMin,
  calcDelay,
  derivedServerNowMin,
  debugLog,
  collapseReplacementStops,
  findVehicleEntry,
} from './state.js';
import { api, trackedFetch } from './api.js';
import {
  markers,
  trainMarkers,
  stopsLayer,
  startLocationWatch,
  stopLocationWatch,
  removeUserLocationMarker,
} from './map.js';
import { ui } from './ui.js';
import {
  updateStatus,
  getServerTimeStr,
  showError,
  showPersistentError,
  clearPersistentError,
  announce,
  formatStatusText,
  updateFeedWarning,
} from './status.js';

// Re-export for init.js and other consumers
export {
  updateStatus,
  getServerTimeStr,
  showError,
  showPersistentError,
  clearPersistentError,
  announce,
};

// === SSE event-stream driver ===
// Polling is gone. We hold one EventSource open for the lifetime of the tab,
// reconnect with a small backoff sequence on drop, and POST viewport updates
// when the user pans/zooms. Reconnect is capped at 5 cycles; after that we
// surface a terminal banner with a manual reload button instead of looping
// forever.

const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 15000, 15000];
const VIEWPORT_DEBOUNCE_MS = 250;
// Minimum server-ring radius (metres) to request while following a bus, so a
// zoomed-in follow keeps the bus in the fresh vehicles payload instead of
// dropping to the ~30 s-cached journey detail push. See _sendCurrentViewport.
const FOLLOW_MIN_RING_M = 2000;
const REGEX_VERSION = /^[A-Za-z0-9._+-]{1,64}$/;
// The protocol version the client speaks. Must match the server's
// `subscribe` event payload — mismatch means the deployed app and the
// running tab are incompatible and the user must reload.
const SSE_PROTOCOL_VERSION = '1';
// How long a client-requested SSE pull waits for fresh vehicles data before
// falling back to a full EventSource reconnect (covers zombie sockets).
const PULL_WATCHDOG_MS = 5000;
// A vehicles frame whose server clock lags more than this behind our
// extrapolated server time was generated before a tab suspension and is stale.
const PAYLOAD_STALE_LAG_MIN = 0.5;

let _es = null;
let _reconnectAttempt = 0;
let _reconnectTimer = null;
let _viewportTimer = null;
let _pullWatchdogTimer = null;
let _hiddenAt = 0;

function _formatConnectedCount(n) {
  // Exact count for ≤99 (user preference: precise users beat coarse buckets),
  // "100+" cap above so the status bar can't grow indefinitely wide on a
  // hypothetical viral day.
  if (typeof n !== 'number' || !isFinite(n) || n < 0) return null;
  if (n >= 100) return '100+';
  return String(n);
}

function _setSseState(s) {
  state._sseState = s;
  if (ui && typeof ui.updateSseState === 'function') ui.updateSseState(s);
  // The visible status-dot lives in status.js and is only ever flipped to
  // `--live` from `updateStatus()` on a successful vehicles event. Without
  // these explicit transitions the dot stayed `--live` indefinitely while
  // the SSE stream was reconnecting or terminally dead — the e2e
  // TestOffline regression. Mirror the SSE state onto the dot:
  //   reconnecting / failed-terminal → showPersistentError → --offline or --error
  //   open                            → clearPersistentError (let next vehicles tick paint --live)
  if (s === 'reconnecting' || s === 'failed-terminal') {
    state.consecutiveErrors = (state.consecutiveErrors || 0) + 1;
    showPersistentError(
      s === 'failed-terminal' ? t('connection_lost_terminal') : t('connection_lost'),
    );
  } else if (s === 'open') {
    clearPersistentError();
    // Every successful (re)connect funnels through here, so this clears a
    // stale terminal banner after ANY reopen path (visibilitychange, online,
    // pageshow-restore, broken-session recovery).
    if (ui && typeof ui.hideTerminalBanner === 'function') ui.hideTerminalBanner();
  }
}

function _maybeUpdateAppVersion(v) {
  if (typeof v !== 'string' || !REGEX_VERSION.test(v)) return;
  if (!state._appVersion) {
    state._appVersion = v;
  } else if (v !== state._appVersion && !state._versionUpdateBannerShown) {
    state._versionUpdateBannerShown = true;
    ui.showVersionUpdateBanner();
  }
}

function _onTerminal() {
  _setSseState('failed-terminal');
  if (_es) {
    try {
      _es.close();
    } catch (e) {}
    _es = null;
  }
  state._lastConnectedClients = null;
  if (ui && typeof ui.showTerminalBanner === 'function') {
    ui.showTerminalBanner();
  } else {
    showPersistentError(t('connection_lost_terminal'));
  }
}

function _scheduleReconnect() {
  if (_reconnectAttempt >= RECONNECT_DELAYS_MS.length) {
    _onTerminal();
    return;
  }
  const base = RECONNECT_DELAYS_MS[_reconnectAttempt];
  _reconnectAttempt++;
  const jitter = Math.floor((Math.random() - 0.5) * base * 0.4);
  const delay = Math.max(0, base + jitter);
  if (window.__busradarVerbose)
    debugLog('sse reconnect scheduled', { attempt: _reconnectAttempt, delayMs: delay });
  _setSseState('reconnecting');
  clearTimeout(_reconnectTimer);
  _reconnectTimer = setTimeout(function () {
    startStream();
  }, delay);
}

// Re-POST the currently-selected journey or stop so detail (journey /
// stationboard) pushes survive an SSE reconnect. A reconnect registers a fresh
// server-side subscriber with an empty selection, so without this the selected
// journey/stop silently stops receiving per-tick detail events. Exported so the
// test suite can drive it without an EventSource mock.
export function _resendActiveSelection() {
  if (state.selectedJid) {
    api.selectStream('journey', state.selectedJid).catch(function () {});
  } else if (state.selectedStop && state.selectedStop.lid) {
    var bt = state._activeStationBoardType || 'DEP';
    // Always re-subscribe at the fixed 2h realtime window (subscribeBoard),
    // never the 1440 fetch dur — otherwise a reconnect would push a 24h board
    // every tick.
    var source = state.selectedStop.board_source || state.selectedStop.source || '';
    if (source) {
      api.subscribeBoard(state.selectedStop.lid, bt, source).catch(function () {});
    } else {
      api.subscribeBoard(state.selectedStop.lid, bt).catch(function () {});
    }
  }
}

export function startStream() {
  _clearPullWatchdog();
  if (_es) {
    try {
      _es.close();
    } catch (e) {}
    _es = null;
  }
  _setSseState('connecting');
  try {
    _es = new EventSource(CONFIG.apiBase + '/stream/');
  } catch (e) {
    _onTerminal();
    return;
  }

  _es.addEventListener('subscribe', function (ev) {
    _reconnectAttempt = 0;
    _setSseState('open');
    _sselog('subscribe');
    if (window.__busradarVerbose) debugLog('sse subscribe (stream open)');
    // Start the staleness clock at connect time. The stale-stream guard
    // (1s ticker + visibilitychange) keys off state.lastUpdate, which was
    // ONLY ever set by a vehicles event. A stream that connects but never
    // delivers a first vehicles event — e.g. the calibrator is idle right
    // after a server reboot (observed: tick_age_s ~1099) — left lastUpdate
    // null forever, so `staleByTime` stayed falsy and the self-heal
    // reconnect never fired. The tab sat with a dead stream, no markers,
    // and clicks did nothing. Seeding lastUpdate here means "connected but
    // no data within STALE_THRESHOLD_MS" is treated as stale too, so the
    // force-reconnect path kicks in (bounded by its 15s cooldown). A
    // healthy stream delivers its first tick well within the 45s window
    // and overwrites this normally.
    if (!state.lastUpdate) state.lastUpdate = Date.now();
    if (state.consecutiveErrors > 0) {
      state.consecutiveErrors = 0;
      clearPersistentError();
    }
    try {
      const d = JSON.parse(ev.data);
      if (d.protocol && d.protocol !== SSE_PROTOCOL_VERSION) {
        // Server speaks a different SSE protocol than this tab knows.
        // Reloading is the only safe recovery — the event shapes may have
        // shifted. Skip the reconnect loop and go straight to terminal.
        try {
          _es.close();
        } catch (e) {}
        _es = null;
        state._lastConnectedClients = null;
        if (ui && typeof ui.showVersionUpdateBanner === 'function') {
          state._versionUpdateBannerShown = true;
          ui.showVersionUpdateBanner();
        } else if (ui && typeof ui.showTerminalBanner === 'function') {
          ui.showTerminalBanner();
        }
        return;
      }
      _maybeUpdateAppVersion(d.appVersion);
    } catch (e) {}
    _sendCurrentViewport();
    _restoreTrainTracking();
    // Re-send the active selection too. A reconnect creates a FRESH subscriber
    // on the server with no selection (only the viewport is re-sent above), so
    // journey/stationboard detail pushes would silently stop until the user
    // re-selects. That is why a followed journey never showed "journey ended"
    // (the position-less journey payload that triggers it stopped arriving) and
    // a departures board stopped refreshing after a stream drop.
    _resendActiveSelection();
  });

  _es.addEventListener('connected', function (ev) {
    try {
      const d = JSON.parse(ev.data);
      _sselog('connected', { n: typeof d.count === 'number' ? d.count : null });
      if (typeof d.count === 'number') {
        state._lastConnectedClients = _formatConnectedCount(d.count);
      }
    } catch (e) {}
  });

  _es.addEventListener('vehicles', function (ev) {
    let data;
    try {
      data = JSON.parse(ev.data);
    } catch (e) {
      return;
    }
    _sselog('vehicles', { n: (data.vehicles || []).length });
    if (window.__busradarVerbose) debugLog('sse vehicles', { count: (data.vehicles || []).length });
    _handleVehiclesPayload(data);
  });

  _es.addEventListener('trains', function (ev) {
    let data;
    try {
      data = JSON.parse(ev.data);
    } catch (e) {
      return;
    }
    _sselog('trains', { n: (data.trains || []).length });
    _handleTrainsPayload(data);
  });

  _es.addEventListener('journey', function (ev) {
    // The server pushes the currently-selected journey on every tick. Drop
    // the event if the user has since selected a different jid or closed
    // the panel — the server filters on its end too, but a late-delivered
    // payload still has to be filtered client-side.
    let data;
    try {
      data = JSON.parse(ev.data);
    } catch (e) {
      return;
    }
    _sselog('journey', {
      jid: data && data.jid ? String(data.jid) : null,
      hasPos: !!(data && data.journey && data.journey.pos),
    });
    if (!data || !data.jid) return;
    if (state.selectedJid !== data.jid) return;
    const journeyData = data.journey;
    if (!journeyData) return;
    if (window.__busradarVerbose)
      debugLog('sse journey', { jid: data.jid, hasPos: !!journeyData.pos });
    _applyJourneyPayload(data.jid, journeyData);
  });

  _es.addEventListener('stationboard', function (ev) {
    // The server pushes the selected stop's board on every tick. Board-type
    // (DEP or ARR) follows the user's current tab; the payload includes a
    // `boardType` field so the client renders the right list.
    let data;
    try {
      data = JSON.parse(ev.data);
    } catch (e) {
      return;
    }
    _sselog('stationboard', {
      lid: data && data.lid ? String(data.lid) : null,
      bt: data && data.boardType ? String(data.boardType) : null,
    });
    if (!data || !data.lid) return;
    if (!state.selectedStop || state.selectedStop.lid !== data.lid) return;
    if (data.source) {
      var selectedSource = state.selectedStop.board_source || state.selectedStop.source || '';
      if (String(data.source) !== String(selectedSource)) return;
    }
    try {
      ui.applyPushedStationboard(
        state.selectedStop,
        data.stationboard || {},
        data.boardType || 'DEP',
      );
    } catch (e) {
      console.warn('stationboard SSE handler:', e);
    }
  });

  _es.addEventListener('error', function (ev) {
    // Server-emitted `error` SSE event. Branches:
    //   - {stale: true}            → vehicles fetch failed, freeze map
    //   - {selection: 'journey'}   → detail fetch failed, leave panel
    //   - {selection: 'stationboard'} → board fetch failed, leave panel
    // Browser-level network errors do NOT come through addEventListener('error');
    // those land on _es.onerror below.
    try {
      const d = JSON.parse(ev.data || '{}');
      _sselog('error', {
        stale: !!(d && d.stale),
        sel: d && d.selection ? String(d.selection) : null,
      });
      if (!d) return;
      if (d.stale) {
        showPersistentError(t('connection_stale'));
        return;
      }
      if (d.selection === 'journey' || d.selection === 'stationboard') {
        // Transient upstream hiccup for the currently-selected panel.
        // Stay quiet — next tick (≤30s) the data will refresh. A persistent
        // banner here would flap on every short HAFAS blip.
        console.warn('detail-fetch error from server:', d.selection, d.reason);
      }
    } catch (e) {}
  });

  _es.onerror = function () {
    _sselog('onerror', { readyState: _es ? _es.readyState : null });
    if (!_es || _es.readyState !== 2 /* CLOSED */) return;
    _scheduleReconnect();
  };
}

// === Page-lifecycle orchestration ===
// These two orchestrate the whole page lifecycle, not just the SSE stream:
// the EventSource, the staleness clock (state.lastUpdate), and the geolocation
// watch + dot. Closing the EventSource on pagehide is what makes the page
// bf-cache eligible; _resumeStream rebuilds everything on a bf-restore.

export function _suspendStream() {
  if (_es) {
    try {
      _es.close();
    } catch (e) {}
    _es = null;
  }
  clearTimeout(_reconnectTimer);
  clearTimeout(_viewportTimer);
  _clearPullWatchdog();
  _hiddenAt = 0;
  _reconnectAttempt = 0;
  _lastForceReconnectAt = 0;
  // Null lastUpdate so the 1s stale-ticker and a trailing visibilitychange
  // can't read a now-ancient timestamp during the reconnect gap and fire a
  // false force-reconnect. The subscribe handler re-seeds it on reopen.
  state.lastUpdate = null;
  stopLocationWatch();
  removeUserLocationMarker();
  // Intentionally does NOT set any SSE error/terminal UI state — a suspend is
  // a clean teardown for bf-cache, not a connection failure.
}

export function _resumeStream() {
  // pagehide→_suspendStream usually reset these already; kept defensively.
  _reconnectAttempt = 0;
  _hiddenAt = 0;
  clearTimeout(_reconnectTimer);
  // Re-arm the version banner: the JS heap survives a bf-restore, so a later
  // deploy must still be able to prompt. _appVersion is intentionally NOT
  // reset — a genuine version change is detected against the value we hold.
  state._versionUpdateBannerShown = false;
  startStream();
  startLocationWatch();
}

// pageshow with persisted=false/undefined is a normal load, where init.js
// already starts the stream — no-op so we don't double-start it. Only a
// bf-restore (persisted=true) needs the explicit resume.
window.addEventListener('pagehide', function () {
  _suspendStream();
});
window.addEventListener('pageshow', function (e) {
  if (e.persisted) _resumeStream();
});

document.addEventListener('visibilitychange', function () {
  if (document.visibilityState === 'hidden') {
    _hiddenAt = Date.now();
    // A pull watchdog armed before the page was hidden must not reconnect
    // while suspended; the visible transition starts a fresh recovery.
    _clearPullWatchdog();
    return;
  }
  if (document.visibilityState !== 'visible') return;
  const hiddenFor = _hiddenAt ? Date.now() - _hiddenAt : 0;
  _hiddenAt = 0;
  if (!state.map) return;
  // Resume location tracking on every visible transition, regardless of which
  // SSE branch below runs (incl. the hidden-not-frozen case where the stream
  // stayed open and we return early). startLocationWatch is idempotent — it
  // no-ops if a watch is already active or showLocation is off.
  startLocationWatch();
  // Two recovery paths:
  //   (a) Browser noticed the disconnect — readyState is CLOSED.
  //   (b) Mobile-zombie: the OS suspended the tab long enough for the
  //       server to time out and reap our subscriber, but the
  //       EventSource still reports readyState===OPEN. No `onerror`
  //       fires until the next data event tries to land, which is
  //       never on a dead connection. The user then sees stale buses
  //       and has to pan the map to "fix" it — that pan-triggered
  //       viewport POST 401s and our recovery path kicks in. We catch
  //       it here instead by requesting a targeted pull before falling
  //       back to a full reconnect if fresh data still does not arrive.
  if (!_es || _es.readyState === 2) {
    _reconnectAttempt = 0;
    clearTimeout(_reconnectTimer);
    startStream();
    return;
  }
  const staleByTime = state.lastUpdate && Date.now() - state.lastUpdate > _staleThresholdMs();
  if (hiddenFor > _staleThresholdMs() || staleByTime) {
    if (_es.readyState === 1) _beginPull('stale-on-visible');
    else _forceReconnect('stale-on-visible');
  }
});

// Force a fresh reconnect when the stream is dead-but-claiming-open. The
// cooldown keeps a misdetected "stale" from triggering a reconnect storm
// if the actual problem is upstream (HAFAS slow, server overloaded). A
// single bad detection costs one cycle; the cooldown caps the cost.
let _lastForceReconnectAt = 0;
const FORCE_RECONNECT_COOLDOWN_MS = 15000;

function _forceReconnect(reason) {
  const now = Date.now();
  if (now - _lastForceReconnectAt < FORCE_RECONNECT_COOLDOWN_MS) return;
  _lastForceReconnectAt = now;
  _clearPullWatchdog();
  // Every caller (1s ticker, visibilitychange) guards on `_es` being truthy
  // before reaching here, so the else is defensive-only and cannot be hit.
  /* v8 ignore next 5 -- unreachable: all callers guarantee _es is set */
  if (_es) {
    try {
      _es.close();
    } catch (e) {}
    _es = null;
  }
  _reconnectAttempt = 0;
  clearTimeout(_reconnectTimer);
  startStream();
}

function _clearPullWatchdog() {
  clearTimeout(_pullWatchdogTimer);
  _pullWatchdogTimer = null;
}

// Ask the server's SSE loop to fetch and emit fresh data for this subscriber's
// current viewport, then arm a watchdog: if no fresh vehicles frame arrives in
// time (e.g. the EventSource socket is a mobile zombie), fall back to a full
// reconnect. The server uses poke(sub), so only this subscriber wakes.
function _beginPull(reason) {
  if (_pullWatchdogTimer) return;
  _sselog('pull', { reason: reason });
  if (window.__busradarVerbose) debugLog('sse pull requested', { reason: reason });
  _pullWatchdogTimer = setTimeout(function () {
    _pullWatchdogTimer = null;
    _forceReconnect('pull-timeout');
  }, PULL_WATCHDOG_MS);
  trackedFetch(CONFIG.apiBase + '/stream/refresh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
    credentials: 'same-origin',
  })
    .then(function (resp) {
      _recoverIfBrokenSession(resp);
    })
    .catch(function () {});
}

// 1s status ticker — independent of network. Same behaviour as before.
// HAFAS pushes vehicles every ~30s tick. If we don't see one for this long
// the stream is effectively dead even when the underlying TCP/EventSource
// thinks it's open — happens when an intermediary (nginx, mobile proxy,
// page.route abort in tests) drops new outgoing fetches but lets the
// existing SSE socket idle. Flip the dot to --offline so the user sees it.
//
// 45s is a generous floor for CALC mode, where the server pushes every
// ~10s so lastUpdate is bumped with wide margin. In REPORT_ONLY ("Nur
// GPS") the server skips 2 of every 3 pushes, so vehicles events arrive
// only every ~30s — that leaves just 15s of slack under a 45s threshold,
// and a single delayed tick (server load, HAFAS latency) would trip a
// false force-reconnect. Widen the threshold to 75s in REPORT_ONLY so the
// staleness detection matches the mode's real cadence.
const STALE_THRESHOLD_CALC_MS = 45000;
const STALE_THRESHOLD_REPORT_ONLY_MS = 75000;
function _staleThresholdMs() {
  return settings.current && settings.current.posMode === 'REPORT_ONLY'
    ? STALE_THRESHOLD_REPORT_ONLY_MS
    : STALE_THRESHOLD_CALC_MS;
}

// Network-loss signal independent of the SSE stream. The browser's offline
// event fires when navigator.onLine flips false (radio off, no carrier),
// which we surface immediately rather than waiting for the SSE socket to
// notice it. The E2E offline-indicator test relies on this signal — for
// the test we synthesize an offline state via a probe further down.
window.addEventListener('offline', function () {
  showPersistentError(t('connection_lost'));
});
window.addEventListener('online', function () {
  // Don't auto-clear; let the next vehicles event paint --live so the user
  // sees data arriving before the indicator goes green.
  if (_es && _es.readyState === 2) {
    _reconnectAttempt = 0;
    clearTimeout(_reconnectTimer);
    startStream();
  } else if (_es && _es.readyState === 1) {
    // Socket survived the offline blip — clear the persistent error
    // banner here so the next vehicles tick can paint --live again.
    // Without this clear, the showPersistentError set on `offline` leaves
    // _errorUntil=Infinity, and updateStatus wedges into early-return on
    // every tick (status.js has a matching safety net for the proxy-stall
    // case where this `online` event never fires). Pull immediately so the
    // map does not stay stale until the next push tick.
    clearPersistentError();
    _beginPull('online');
  }
});

// Stationboard 1h TTL. The full-day board is fetched once; only its near-2h
// window is kept fresh by the SSE reconcile, so the far tail ages — refetch the
// whole board every hour. This also repopulates the horizon for a long-open page
// and re-establishes the board after a device sleep (wall-clock age crosses 1h on
// wake). Rides the always-running 1s ticker so it works even while the SSE socket
// is down (the refetch is an independent HTTP call). loadDepartures/loadArrivals
// own the in-flight / fetchedAt / retryAt lifecycle; here we only decide "stale →
// refetch". The user's paging horizon is preserved (only opening a stop resets it).
var _BOARD_TTL_MS = 3600000;
function _boardStale(isArr, now) {
  if (isArr ? state._stationArrFetching : state._stationDepFetching) return false; // in-flight guard
  var retryAt = isArr ? state._stationArrRetryAt : state._stationDepRetryAt;
  if (retryAt && now < retryAt) return false; // backoff gate after a failed fetch
  var data = isArr ? state._stationArrData : state._stationDepData;
  if (!data) {
    // Cold board (initial fetch never succeeded). Refetch ONLY if a prior
    // attempt failed and armed the backoff (which has now elapsed above) — this
    // is the initial-fetch retry so a cold HAFAS blip on stop-open isn't
    // permanent. A never-attempted board (lazy ARR before its tab is opened)
    // has retryAt 0 and is deliberately left alone.
    return !!retryAt;
  }
  var fetchedAt = isArr ? state._stationArrFetchedAt : state._stationDepFetchedAt;
  if (fetchedAt == null) return false;
  var age = now - fetchedAt;
  return age >= 0 && age > _BOARD_TTL_MS; // age<0 (clock jumped back) counts as fresh
}
function _maybeRefetchBoards() {
  var stop = state.selectedStop;
  if (!stop || !stop.lid) return;
  var now = Date.now();
  if (_boardStale(false, now)) ui.loadDepartures(stop, state._stationExtId, false);
  if (_boardStale(true, now)) ui.loadArrivals(stop, state._stationExtId);
}

setInterval(function () {
  if (state._currentStopL && state.selectedJid) {
    ui.updateStopProgress(state._currentStopL);
  }
  _maybeRefetchBoards();
  if (
    state.serverTimeStamp &&
    state._lastBusCount !== undefined &&
    !(state._errorUntil && Date.now() < state._errorUntil)
  ) {
    const textEl = document.getElementById('status-text');
    if (textEl)
      textEl.textContent = formatStatusText(
        state._lastBusCount,
        state._lastConnectedClients,
        getServerTimeStr(),
      );
  }
  // Stale-stream guard. lastUpdate is bumped by every fresh vehicles event;
  // when it ages past STALE_THRESHOLD_MS we transition the dot to
  // --offline and let the next event clear it. Also reacts to the
  // navigator.onLine flag for instant offline feedback (test scaffold +
  // real-world radio-off scenarios where SSE doesn't immediately error).
  var staleByTime = state.lastUpdate && Date.now() - state.lastUpdate > _staleThresholdMs();
  var offlineByNavigator = typeof navigator !== 'undefined' && navigator.onLine === false;
  if (staleByTime || offlineByNavigator) {
    var dot = document.querySelector('.status-dot');
    if (
      dot &&
      !dot.classList.contains('status-dot--offline') &&
      !dot.classList.contains('status-dot--error')
    ) {
      showPersistentError(t('connection_stale'));
    }
  }
  // Active recovery for the mobile-zombie case: the socket still claims
  // OPEN but no fresh vehicles have arrived for more than a HAFAS tick
  // worth of wall-clock. Request a targeted pull first; its watchdog falls
  // back to a full reconnect if fresh data still does not arrive (zombie
  // socket). The reconnect cooldown stops repeated teardowns while the
  // watchdog stays bounded to one pull at a time.
  if (
    staleByTime &&
    _es &&
    _es.readyState === 1 &&
    !offlineByNavigator &&
    document.visibilityState === 'visible'
  ) {
    _beginPull('stale-timer');
  }
}, 1000);

// Viewport POST — debounced. Called from map.js after moveend/zoomend.
export function notifyViewportChange() {
  clearTimeout(_viewportTimer);
  _viewportTimer = setTimeout(function () {
    if (!_es) {
      // Stream torn down (suspended for bf-cache, or terminal). Only resurrect
      // when the user is actively looking at a VISIBLE page — a straggler
      // moveend on a page heading into the bf-cache freeze must not reopen the
      // EventSource and defeat eligibility. Intentionally does NOT reset
      // _reconnectAttempt (unlike the visibilitychange/online reopens): a pan is
      // high-frequency, and resetting per gesture would restart the full backoff
      // each time; one-shot retry per gesture is enough (subscribe zeroes the
      // counter on success).
      if (document.visibilityState === 'visible') startStream();
      return;
    }
    if (_es.readyState !== 1) return;
    _sendCurrentViewport();
  }, VIEWPORT_DEBOUNCE_MS);
}

// Detects stream-state mismatch from a sidecar POST response (401
// missing-cookie or 409 unknown_connection). Either means the EventSource
// we're holding is no longer paired with a registered subscriber — usually
// because the server restarted (registry empty) or the cookie expired.
// The only recovery: close EventSource, reset reconnect counter, reopen.
// Without this the dot stays offline forever because viewport/select POSTs
// silently fail and no vehicles events arrive.
function _recoverIfBrokenSession(resp) {
  if (resp.status === 401 || resp.status === 409) {
    if (_es) {
      try {
        _es.close();
      } catch (e) {}
      _es = null;
    }
    _reconnectAttempt = 0;
    clearTimeout(_reconnectTimer);
    startStream();
    return true;
  }
  return false;
}

// Build the viewport POST payload from the current map bounds. When following
// a bus the FETCH bbox is widened to a minimum ring so the bus stays in the
// fresh vehicles payload (see the freeze rationale below). Pure/exported for
// tests. Returns null if the map isn't ready.
export function _viewportPayload() {
  if (!state.map) return null;
  const b = state.map.getBounds();
  const sw = b.getSouthWest();
  const ne = b.getNorthEast();
  let swLat = sw.lat,
    swLon = sw.lng,
    neLat = ne.lat,
    neLon = ne.lng;

  // When following a bus, keep the FETCH ring large enough that the bus stays
  // inside it across zoom levels. The server ring ≈ max(span)/2 shrinks with
  // zoom; strongly zoomed in it drops below the distance the bus covers in one
  // tick, so the bus falls off-ring and the follow degrades to the journey
  // detail push — which is cached ~30 s, so the followed position (and the
  // pan) freezes for 30 s at a time. Widening only the fetch bbox (the display
  // still filters to map.getBounds(), so no extra markers appear) keeps the
  // followed bus in the fresh 10 s vehicles payload. Gated on follow so normal
  // panning still fetches exactly the visible viewport.
  if (state.followBus && state.selectedJid) {
    const c = state.map.getCenter();
    const dLat = FOLLOW_MIN_RING_M / 111000;
    const dLon = FOLLOW_MIN_RING_M / (111000 * Math.cos((c.lat * Math.PI) / 180));
    swLat = Math.max(-90, Math.min(swLat, c.lat - dLat));
    neLat = Math.min(90, Math.max(neLat, c.lat + dLat));
    swLon = Math.max(-180, Math.min(swLon, c.lng - dLon));
    neLon = Math.min(180, Math.max(neLon, c.lng + dLon));
  }

  var payload = {
    swLat: swLat,
    swLon: swLon,
    neLat: neLat,
    neLon: neLon,
    posMode: (settings.current && settings.current.posMode) || 'CALC',
  };
  var enabledSources = settings._enabledSourceIds();
  if (enabledSources !== null) payload.sources = enabledSources;
  return payload;
}

function _sendCurrentViewport() {
  if (!state.map) return;
  if (!_es || _es.readyState !== 1) {
    // Stream not OPEN — skip. The `subscribe` handler calls us again
    // once the stream comes up, picking up the latest map.getBounds().
    return;
  }
  const payload = _viewportPayload();
  // Snapshot the payload actually POSTed (carries the follow-widened bbox) for
  // the debug dump; see busradarDump.lastViewport.
  state._lastViewportPayload = Object.assign({}, payload, {
    follow: !!(state.followBus && state.selectedJid),
    ts: Date.now(),
  });
  if (window.__busradarVerbose) debugLog('viewport POST', payload);
  trackedFetch(CONFIG.apiBase + '/stream/viewport', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    credentials: 'same-origin',
  })
    .then(function (resp) {
      _recoverIfBrokenSession(resp);
    })
    .catch(function () {});
}

// Public alias kept so existing callers (init.js URL-restore flow) still work.
// Triggers an immediate viewport resend; the next SSE tick brings fresh data.
export function refresh() {
  _sendCurrentViewport();
}

// Ring-buffered follow-pan decision log for the debug dump. Records every pan
// decision including SKIPS with reason + distance. A "skip:panning" (or
// "skip:navigating") with a LARGE dist is the follow-divergence signature: the
// map was left behind because a pan was in flight while the target moved on.
// Always on; bounded, negligible footprint.
function _flog(action, dist, reason) {
  try {
    var log = state._followLog || (state._followLog = []);
    log.push({ t: Date.now(), action: action, dist: dist, reason: reason || null });
    if (log.length > 120) log.shift();
  } catch (e) {}
}

// Ring-buffered SSE-event log for the debug dump — a purely LOCAL, in-memory
// counterpart to _flog. It records that an SSE event of a given type arrived,
// with primitive-only meta (never the parsed payload object, which would pin
// large arrays in the ring). Nothing is transmitted anywhere; the ring is read
// only by busradarDump when the user asks for a dump. Bounded at 120 entries.
// Callers MUST invoke this AFTER JSON.parse so `meta` reads defined fields.
function _sselog(type, meta) {
  try {
    var log = state._sseLog || (state._sseLog = []);
    log.push({ t: Date.now(), type: type, meta: meta || null });
    if (log.length > 120) log.shift();
  } catch (e) {}
}

// Server clock extrapolated to "now" from the last serverTime tick. Moved to
// state.js (shared with ui.js's stationboard reconcile without an import cycle);
// re-exported here for existing importers (_applyJourneyPayload, the debug dump).
export { derivedServerNowMin };

// Pan the map to keep the followed bus centered. Shared by the vehicles
// handler (in-ring) and the journey handler (viewport-independent, keeps the
// follow working once the bus leaves the ring). No-op if a pan is already in
// flight (_followPanning), during a URL-restore navigation (_navigating), or if
// the target is within 5 m of the current center. Exported for tests.
export function _followPanTo(lat, lon) {
  if (!state.map) return;
  if (lat == null || lon == null) {
    _flog('skip', null, 'nullpos');
    return;
  }
  const target = L.latLng(lat, lon);
  const followDist = Math.round(state.map.getCenter().distanceTo(target));
  // Distance is computed before this guard (unlike the original early-return)
  // so the skip is logged WITH its distance — that's what reveals the
  // divergence (a large-distance skip means the map fell behind the marker).
  if (state._followPanning || state._navigating) {
    _flog('skip', followDist, state._followPanning ? 'panning' : 'navigating');
    return;
  }
  if (followDist <= 5) {
    _flog('skip', followDist, 'near');
    return;
  }
  state._followPanning = true;
  if (followDist > 3000) {
    // Big jump (bus already far off-screen): snap, don't animate across the map.
    state.map.setView(target, state.map.getZoom(), { animate: false });
    state._followPanning = false;
    _flog('setView', followDist);
  } else {
    const panDur = 2; // 2s default pan duration
    state.map.panTo(target, { duration: panDur });
    state.map.once('moveend', function () {
      state._followPanning = false;
    });
    clearTimeout(state._followPanTimeout);
    state._followPanTimeout = setTimeout(
      function () {
        state._followPanning = false;
      },
      panDur * 1000 + 500,
    );
    _flog('panTo', followDist);
  }
}

// === Debug dump ===
// window.busradarDump() returns a complete JSON snapshot for debugging;
// Ctrl+Shift+D copies it to the clipboard. Includes the follow-pan log (above),
// the current marker-vs-map-center offset (the divergence magnitude), the
// selection/follow state, and the captured console tail (debug-console.js).
// Safe-read helper for the debug dump: returns fn()'s value, or null if it
// throws. Shared by the scalar/DOM fields below so a missing DOM node or state
// field yields null instead of aborting the whole dump. One catch, so a single
// throw-test in the dump suite covers it for every call site. An undefined
// result is coerced to null: JSON.stringify drops keys whose value is
// undefined, so a read that yields undefined (e.g. an unsupported navigator.*
// field) would vanish silently from the dump instead of showing as null.
function _dumpRead(fn) {
  try {
    const r = fn();
    return r === undefined ? null : r;
  } catch (e) {
    return null;
  }
}

export function busradarDump() {
  const m = state.map;
  const sel = state.selectedJid && state.vehicles && state.vehicles.get(state.selectedJid);
  let markerInfo = null;
  if (m && sel && sel.marker) {
    try {
      const ml = sel.marker.getLatLng();
      const c = m.getCenter();
      markerInfo = {
        markerLat: +ml.lat.toFixed(6),
        markerLon: +ml.lng.toFixed(6),
        offsetMeters: Math.round(c.distanceTo(ml)), // marker vs map center = divergence
      };
    } catch (e) {}
  }
  let boundsInfo = null;
  if (m) {
    try {
      const b = m.getBounds();
      boundsInfo = {
        swLat: +b.getSouthWest().lat.toFixed(6),
        swLon: +b.getSouthWest().lng.toFixed(6),
        neLat: +b.getNorthEast().lat.toFixed(6),
        neLon: +b.getNorthEast().lng.toFixed(6),
      };
    } catch (e) {}
  }
  const dump = {
    ts: new Date().toISOString(),
    url: location.href,
    appVersion: state._appVersion || null,
    // Browser/environment fingerprint — required to compare dumps across
    // browsers (e.g. LibreWolf vs Brave). Per-field guarded because hardened
    // browsers can make some navigator/Intl reads throw or return undefined.
    env: (function () {
      const g = function (fn) {
        try {
          const r = fn();
          // Coerce undefined to null: an unsupported navigator field (e.g.
          // deviceMemory in Firefox) returns undefined without throwing, and
          // JSON.stringify would drop the key entirely, hiding it from the dump.
          return r === undefined ? null : r;
        } catch (e) {
          return null;
        }
      };
      return {
        userAgent: g(() => navigator.userAgent),
        language: g(() => navigator.language),
        languages: g(() => (navigator.languages || []).join(',')),
        platform: g(() => navigator.platform),
        hardwareConcurrency: g(() => navigator.hardwareConcurrency),
        deviceMemory: g(() => navigator.deviceMemory),
        online: g(() => navigator.onLine),
        cookieEnabled: g(() => navigator.cookieEnabled),
        swController: g(() => !!(navigator.serviceWorker && navigator.serviceWorker.controller)),
        visibility: g(() => document.visibilityState),
        timeZone: g(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
        viewportW: g(() => window.innerWidth),
        viewportH: g(() => window.innerHeight),
        dpr: g(() => window.devicePixelRatio),
        screenW: g(() => window.screen.width),
        screenH: g(() => window.screen.height),
      };
    })(),
    mode: (settings.current && settings.current.posMode) || null,
    follow: state.followBus,
    followPanning: state._followPanning,
    navigating: state._navigating,
    selectedJid: state.selectedJid || null,
    endedJid: state._endedJid || null,
    notStartedJid: state._notStartedJid || null,
    hadPosJid: state._selectedHadPosJid || null,
    activeTab: state._activeTab || null,
    tabMode: state._tabMode || null,
    filters: { dep: state._depFilter || null, arr: state._arrFilter || null },
    map: m
      ? {
          centerLat: +m.getCenter().lat.toFixed(6),
          centerLon: +m.getCenter().lng.toFixed(6),
          zoom: m.getZoom(),
          bounds: boundsInfo,
        }
      : null,
    selectedMarker: markerInfo,
    vehiclesCount: state.vehicles ? state.vehicles.size : 0,
    // Every bus currently on the map: jid/line/position/delay plus missedCycles
    // (how many ticks it has been off the server ring) and whether it is the
    // selected one. Lets a dump show which buses were present and where, so a
    // "wrong/missing marker" report is diagnosable without the live map.
    vehicles: (function () {
      try {
        if (!state.vehicles) return [];
        const out = [];
        state.vehicles.forEach(function (v, jid) {
          const d = v.data || {};
          out.push({
            jid: jid,
            line: d.line || null,
            direction: d.direction || null,
            lat: d.lat != null ? +d.lat.toFixed(6) : null,
            lon: d.lon != null ? +d.lon.toFixed(6) : null,
            delay: d.delay != null ? d.delay : null,
            missedCycles: v.missedCycles || 0,
            selected: jid === state.selectedJid,
            onMap: !!(v.marker && v.marker._map),
          });
        });
        return out;
      } catch (e) {
        return [{ error: String(e) }];
      }
    })(),
    // Full trip info — MUST be in every dump so cross-client divergence is
    // diagnosable. Captures both the server-pushed stop data AND what the DOM
    // actually renders, so a state-vs-DOM mismatch (misaligned delay patch) is
    // visible directly, and two clients' dumps can be compared stop-by-stop.
    journey: (function () {
      try {
        const jd = state.selectedJourneyData || {};
        const jny = jd.journey || {};
        const locL = (jd.common && jd.common.locL) || [];
        const dataStops = (jny.stopL || []).map(function (s) {
          const loc = s.locX != null && locL[s.locX] ? locL[s.locX] : {};
          return {
            name: loc.name || null,
            dTimeS: s.dTimeS || null,
            dTimeR: s.dTimeR || null,
            aTimeS: s.aTimeS || null,
            aTimeR: s.aTimeR || null,
            delayDep: calcDelay(s.dTimeS, s.dTimeR),
            delayArr: calcDelay(s.aTimeS, s.aTimeR),
          };
        });
        const domStops = [];
        const list = document.getElementById('stop-list');
        if (list) {
          list.querySelectorAll('.stop-item').forEach(function (li) {
            const nm = li.querySelector('.stop-name');
            const tm = li.querySelector('.stop-times');
            const dot = li.querySelector('.stop-dot');
            domStops.push({
              name: nm ? nm.textContent : null,
              times: tm ? tm.textContent.replace(/\s+/g, ' ').trim() : null,
              passed: dot ? dot.classList.contains('stop-dot--passed') : null,
            });
          });
        }
        return {
          hasPos: !!jny.pos,
          renderedStopSig: state._renderedStopSig || null,
          dataStopCount: dataStops.length,
          domStopCount: domStops.length,
          dataStops: dataStops,
          domStops: domStops,
        };
      } catch (e) {
        return { error: String(e) };
      }
    })(),
    // Selected stop + the board the user actually sees. Captures the rendered
    // DEP and ARR rows (condensed text) plus the active board type and windows,
    // so a "wrong/stale departures" report is diagnosable from the dump alone.
    stop: (function () {
      try {
        const s = state.selectedStop;
        if (!s) return null;
        const board = function (listId) {
          const el = document.getElementById(listId);
          if (!el) return null;
          const rows = [];
          el.querySelectorAll('.departure-item').forEach(function (li) {
            rows.push(li.textContent.replace(/\s+/g, ' ').trim());
          });
          return { count: rows.length, rows: rows };
        };
        // Full-day cache size (jnyL), so a large cache with an empty rendered list
        // reveals the horizon/slice hid everything (the "board empties" signature).
        const cacheCount = function (data) {
          return data ? (data.jnyL ? data.jnyL.length : 0) : null;
        };
        const ageMs = function (ts) {
          return ts == null ? null : Date.now() - ts;
        };
        const retryInMs = function (at) {
          return at ? at - Date.now() : null;
        };
        // JSON turns Infinity into null; a cold-open sticky-Infinity horizon is a
        // key signal, so serialise non-finite horizons as a string to preserve it.
        const horizonVal = function (h) {
          return h == null ? null : Number.isFinite(h) ? h : String(h);
        };
        return {
          lid: s.lid || null,
          name: s.name || null,
          extId: s.extId || null,
          filterExtId: state._stationExtId || null,
          activeBoardType: state._activeStationBoardType || null,
          // Paging horizon (minutes-of-day; "Infinity" on a cold open before a
          // server clock). A horizon that has fallen behind serverTime.derivedNowMin
          // is the "board drifted empty after ~1h" signature.
          depHorizon: horizonVal(state._stationDepHorizon),
          arrHorizon: horizonVal(state._stationArrHorizon),
          // Cache size vs. rendered slice (departures/arrivals below).
          depCacheCount: cacheCount(state._stationDepData),
          arrCacheCount: cacheCount(state._stationArrData),
          // TTL/refetch lifecycle: age since last successful fetch, in-flight flag,
          // and remaining backoff (a cold-fetch failure arms a >0 retry with null data).
          depFetchedAgeMs: ageMs(state._stationDepFetchedAt),
          arrFetchedAgeMs: ageMs(state._stationArrFetchedAt),
          depFetching: !!state._stationDepFetching,
          arrFetching: !!state._stationArrFetching,
          depRetryInMs: retryInMs(state._stationDepRetryAt),
          arrRetryInMs: retryInMs(state._stationArrRetryAt),
          // Realtime-push dedup signatures — non-null means a push was accepted;
          // a stuck value across dumps points at a dedup that never reconciled.
          depLastSig: state._lastDepSig || null,
          arrLastSig: state._lastArrSig || null,
          depDur: state._stationDepDur || null,
          arrDur: state._stationArrDur || null,
          departures: board('departure-list'),
          arrivals: board('arrival-list'),
          // Paging-horizon change ring: which cause moved the horizon, and per
          // reconcile the cache size before/after. The direct diagnostic for a
          // "board resets to default" report. Non-finite from/to serialised as a
          // string (horizonVal) so JSON.stringify doesn't drop the boundary.
          horizonLog: (state._boardHorizonLog || []).map(function (e) {
            var o = { t: e.t, board: e.board, cause: e.cause };
            if ('from' in e) o.from = horizonVal(e.from);
            if ('to' in e) o.to = horizonVal(e.to);
            if ('keptBefore' in e) o.keptBefore = e.keptBefore;
            if ('keptAfter' in e) o.keptAfter = e.keptAfter;
            return o;
          }),
        };
      } catch (e) {
        return { error: String(e) };
      }
    })(),
    followLog: (state._followLog || []).slice(-120),
    // Rolling full network log (also captures a request that failed silently in
    // a caller's own .catch, e.g. a viewport/select 401/409) — the burst-503 at
    // empty stops came over the network layer, not the console. Bounded ring.
    fetchLog: (state._fetchLog || []).slice(-60),
    // SSE connection snapshot + rolling event log. Together they reconstruct the
    // stream lifecycle (state transitions, reconnects, per-event arrival) that a
    // ghost-marker / stale-stream report needs and the console never showed.
    sse: {
      state: state._sseState || null,
      readyState: _es ? _es.readyState : null,
      reconnectAttempt: _reconnectAttempt,
      consecutiveErrors: state.consecutiveErrors || 0,
      lastUpdateAgeMs: state.lastUpdate ? Date.now() - state.lastUpdate : null,
      connectedClients: state._lastConnectedClients != null ? state._lastConnectedClients : null,
      pullPending: !!_pullWatchdogTimer,
    },
    sseLog: (state._sseLog || []).slice(-120),
    // Server clock vs local clock. The midnight delay bugs turned on time; skew
    // (normalised across the midnight wrap) reveals a client/server clock gap.
    // Null-safe: no server tick yet → all derived fields null, never NaN.
    serverTime: (function () {
      const stm = state.serverTimeMin;
      if (stm == null) {
        return {
          serverTimeMin: null,
          stampMs: null,
          derivedNowMin: null,
          localNowMin: null,
          skewMin: null,
          serverDate: state.serverDate || null,
        };
      }
      const now = new Date();
      const localNowMin = now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60;
      const dnm = derivedServerNowMin();
      let skew = dnm - localNowMin;
      if (skew < -720) skew += 1440;
      else if (skew > 720) skew -= 1440;
      return {
        serverTimeMin: +stm.toFixed(3),
        stampMs: state.serverTimeStamp || null,
        derivedNowMin: +dnm.toFixed(3),
        localNowMin: +localNowMin.toFixed(3),
        skewMin: +skew.toFixed(3),
        // sD-frame anchor: the server calendar date that serverNowMinRel uses to
        // lift "now" into the board's service-date frame (diagnoses midnight cases).
        serverDate: state.serverDate || null,
      };
    })(),
    // What the detail-panel header actually renders (state-vs-DOM mismatch).
    // Read via _dumpRead so a closed/absent panel yields null, never a throw.
    panelHeader: {
      line: _dumpRead(function () {
        return document.getElementById('detail-line').textContent;
      }),
      dir: _dumpRead(function () {
        return document.getElementById('detail-direction').textContent;
      }),
      delay: _dumpRead(function () {
        return document.getElementById('detail-delay').textContent;
      }),
    },
    // The viewport payload actually POSTed last (follow-widened bbox), so a
    // "follow lost the bus" report shows the ring the server was asked for.
    lastViewport: state._lastViewportPayload || null,
    // Marker inventory. Stop markers are L.circleMarker (NOT an L.Marker
    // subclass) so they are not counted; bus markers and the user-location dot
    // (both L.marker) are. mapMarkerCount ≈ markersOnMap + 1 (the location dot);
    // a larger excess means an orphaned bus marker left on the map — the #192
    // blind spot. Both counters use an explicit accumulator because eachLayer
    // returns the map and ignores the callback's return.
    markers: {
      markersOnMap: _dumpRead(function () {
        var n = 0;
        state.vehicles.forEach(function (v) {
          if (v.marker && v.marker._map) n++;
        });
        return n;
      }),
      mapMarkerCount: _dumpRead(function () {
        var Lm = globalThis.L && globalThis.L.Marker;
        if (!m || typeof m.eachLayer !== 'function' || !Lm) return null;
        var n = 0;
        m.eachLayer(function (l) {
          if (l instanceof Lm) n++;
        });
        return n;
      }),
    },
    // Service-worker + cache state (null on http/dev/tests where no SW registers).
    sw: (function () {
      try {
        const reg = state._swRegistration;
        const swc = navigator.serviceWorker;
        return {
          controller: !!(swc && swc.controller),
          hasRegistration: !!reg,
          waiting: !!(reg && reg.waiting),
          installing: !!(reg && reg.installing),
          activeScriptURL: reg && reg.active ? reg.active.scriptURL || null : null,
          cacheVersion: state._swCacheVersion || null,
          appVersion: state._appVersion || null,
        };
      } catch (e) {
        // A hardened browser can make navigator.serviceWorker access throw;
        // yield null like every sibling block (never abort the whole dump).
        return null;
      }
    })(),
    // The user's OWN last GPS fix at full precision — needed to compare the
    // location dot against markers metre-for-metre when diagnosing a dot-offset
    // bug. Local, user-initiated, own-session data (DPP-362 transparency).
    // watchActive and lastFix are independent: stopLocationWatch does not null
    // the last fix, so lastFixAgeMs surfaces a stale fix.
    geo: {
      watchActive: state._geoWatchId != null,
      showLocation: !!(settings.current && settings.current.showLocation),
      markerShown: !!(state._userLocationMarker && state._userLocationMarker._map),
      lastFix: state._geoLastFix || null,
      lastFixAgeMs: state._geoLastFix ? Date.now() - state._geoLastFix.ts : null,
    },
    // Captured JS error/rejection ring (window-global, fed by debug-console.js).
    jsErrors: (window.__busradarErrors || []).slice(),
    // Full console ring (always-on capture) — the dump must carry the complete
    // session output, independent of the on-screen overlay's Clear/scroll state.
    consoleTail: (window.__busradarConsoleTail || []).slice(),
  };
  return JSON.stringify(dump, null, 2);
}

export function _copyDump() {
  const text = busradarDump();
  const report = function (ok) {
    console.log(
      '[dump] ' +
        (ok ? 'copied to clipboard' : 'clipboard unavailable — full JSON below') +
        ' (' +
        text.length +
        ' chars)',
    );
    if (!ok) console.log(text);
  };
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        function () {
          report(true);
        },
        function () {
          report(false);
        },
      );
    } else {
      report(false);
    }
  } catch (e) {
    report(false);
  }
}

// Download the dump as a .json file. A file is easier to hand over than a
// clipboard paste for a large dump. The anchor must be attached to the DOM
// before .click() for the download to fire in some browsers, and the object
// URL is revoked on a delay because an immediate revoke can abort the download.
// Falls back to the clipboard copy if Blob/URL/anchor is unavailable.
export function busradarDownloadDump() {
  const text = busradarDump();
  try {
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'busradar-dump-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () {
      try {
        URL.revokeObjectURL(url);
      } catch (e) {}
    }, 10000);
    console.log('[dump] download triggered (' + text.length + ' chars)');
  } catch (e) {
    console.warn('[dump] download failed, falling back to clipboard copy:', e);
    _copyDump();
  }
}

// The module registers window listeners at load-time above, so it cannot run
// without a window; this typeof-guard's else is dead SSR-defensive code.
/* v8 ignore next -- unreachable: module already used window at load */
if (typeof window !== 'undefined') {
  window.busradarDump = busradarDump;
  window.busradarCopyDump = _copyDump;
  window.busradarDownloadDump = busradarDownloadDump;
  window.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'D' || e.key === 'd')) {
      e.preventDefault();
      _copyDump();
    }
  });
}

// === Train layer ===
// Opt-in, server-gated: default off, max 30 minutes, no polling while no
// subscriber has an active deadline. `state.trains` holds only train markers.
var _trainTimer = null;
var TRAIN_STATE_KEY = 'busradar_train_state_v1';

function _saveTrainState() {
  try {
    if (state.trainsEnabled && state.trainsUntil > Date.now()) {
      localStorage.setItem(TRAIN_STATE_KEY, JSON.stringify({ until: state.trainsUntil }));
    } else {
      localStorage.removeItem(TRAIN_STATE_KEY);
    }
  } catch (e) {}
}

function _loadTrainState() {
  try {
    var raw = localStorage.getItem(TRAIN_STATE_KEY);
    if (!raw) return 0;
    var parsed = JSON.parse(raw);
    if (parsed && typeof parsed.until === 'number' && isFinite(parsed.until)) {
      return parsed.until;
    }
  } catch (e) {}
  return 0;
}

function _clearTrainState() {
  try {
    localStorage.removeItem(TRAIN_STATE_KEY);
  } catch (e) {}
}

function _restoreTrainTracking() {
  if (settings.current && settings.current.posMode === 'REPORT_ONLY') {
    _clearTrainState();
    return;
  }
  var until = state.trainsUntil || _loadTrainState();
  if (!until) return;
  var remaining = Math.ceil((until - Date.now()) / 1000);
  if (remaining <= 0) {
    _clearTrainState();
    return;
  }
  state.trainsUntil = until;
  api
    .setTrains(true, remaining)
    .then(function (data) {
      if (!data || data.enabled === false) {
        _applyTrainsDisabled(false);
        return;
      }
      _applyTrainsEnabled(data.remaining != null ? data.remaining : remaining);
    })
    .catch(function () {});
}

function _trainTick() {
  var left = Math.max(0, Math.ceil((state.trainsUntil - Date.now()) / 1000));
  var hint = document.getElementById('hint-trains');
  if (hint && state.trainsEnabled) {
    hint.hidden = false;
    hint.textContent = t('trains_active', { min: Math.ceil(left / 60) });
  }
  if (left <= 0 && state.trainsEnabled) {
    _applyTrainsDisabled(true);
  }
}

function _reloadTrainStops(enabled) {
  if (typeof stopsLayer.reloadForTrainMode === 'function') {
    stopsLayer.reloadForTrainMode(enabled);
  }
}

function _applyTrainsEnabled(remaining) {
  var wasEnabled = state.trainsEnabled;
  state.trainsEnabled = true;
  state.trainsUntil = Date.now() + Math.max(0, remaining) * 1000;
  _saveTrainState();
  if (settings._updateGroup) settings._updateGroup('setting-trains', 'on');
  if (_trainTimer) clearInterval(_trainTimer);
  _trainTimer = setInterval(_trainTick, 1000);
  if (!wasEnabled) _reloadTrainStops(true);
  _trainTick();
}

function _applyTrainsDisabled(expired) {
  var wasEnabled = state.trainsEnabled;
  state.trainsEnabled = false;
  state.trainsUntil = 0;
  _clearTrainState();
  if (_trainTimer) {
    clearInterval(_trainTimer);
    _trainTimer = null;
  }
  trainMarkers.clear();
  state.trains.clear();
  if (wasEnabled) _reloadTrainStops(false);
  if (settings._updateGroup) settings._updateGroup('setting-trains', 'off');
  var hint = document.getElementById('hint-trains');
  if (hint) {
    hint.hidden = true;
    hint.textContent = '';
  }
  if (expired && wasEnabled) announce(t('trains_expired'));
}

export function setTrainTracking(enabled) {
  if (!enabled) {
    _applyTrainsDisabled(false);
    return api.setTrains(false).catch(function () {});
  }
  return api
    .setTrains(true)
    .then(function (data) {
      _applyTrainsEnabled(data && data.remaining ? data.remaining : 0);
      announce(t('trains_enabled'));
      return data;
    })
    .catch(function () {
      _applyTrainsDisabled(false);
      announce(t('trains_failed'));
      return null;
    });
}

function _handleTrainsPayload(data) {
  if (settings.current && settings.current.posMode === 'REPORT_ONLY') {
    _applyTrainsDisabled(false);
    return;
  }
  if (!data || data.enabled === false || data.expired) {
    _applyTrainsDisabled(!!(data && data.expired));
    return;
  }
  if (data.remaining != null) _applyTrainsEnabled(data.remaining);
  trainMarkers.updateAll(data.trains || []);
  if (typeof stopsLayer.updateTrainStops === 'function') {
    stopsLayer.updateTrainStops(data.trains || []);
  }
  if (state.followBus && state.selectedJid) {
    const followEntry = state.trains.get(state.selectedJid);
    if (followEntry) {
      _followPanTo(followEntry.data.lat, followEntry.data.lon);
    }
  }
}

function _dateDayNumber(ymd) {
  const y = parseInt(ymd.slice(0, 4), 10);
  const m = parseInt(ymd.slice(4, 6), 10);
  const d = parseInt(ymd.slice(6, 8), 10);
  return Math.floor(Date.UTC(y, m - 1, d) / 86400000);
}

// === Vehicle-payload handler ===
// Receives `vehicles` SSE events. Updates markers, status, follow-bus pan,
// and triggers URL-restore on first delivery. Detail-panel updates flow
// through the dedicated `journey`/`stationboard` SSE handlers — no per-tick
// polling here.
function _handleVehiclesPayload(data) {
  const capturedInteractionSeq = state._userInteractionSeq;
  const vehicles = data.vehicles || [];

  // Note: no upstream bbox-filter here. markers.updateAll() applies the
  // map-bounds check itself so it can distinguish "still in HAFAS ring,
  // just out of viewport" (remove immediately) from "gone from server"
  // (grace-period). Filtering upstream collapsed the two cases and
  // froze the marker at its last visible position for a full grace
  // window when a bus drove off-screen.

  if (data.serverTime) {
    const sh = parseInt(data.serverTime.slice(0, 2), 10);
    const sm = parseInt(data.serverTime.slice(2, 4), 10);
    let ss = data.serverTime.length >= 6 ? parseInt(data.serverTime.slice(4, 6), 10) : 0;
    if (isNaN(ss)) ss = 0;
    if (!isNaN(sh) && !isNaN(sm)) {
      const newMin = sh * 60 + sm + ss / 60;
      const oldDisplayMin =
        state.serverTimeMin != null
          ? state.serverTimeMin + (Date.now() - state.serverTimeStamp) / 60000
          : -1;
      if (oldDisplayMin >= 0) {
        let lagMin = oldDisplayMin - newMin;
        if (state.serverDate && data.serverDate) {
          lagMin -= (_dateDayNumber(data.serverDate) - _dateDayNumber(state.serverDate)) * 1440;
        } else if (lagMin > 720) {
          lagMin -= 1440;
        }
        if (lagMin > PAYLOAD_STALE_LAG_MIN) {
          _sselog('vehicles-stale', { lagMin: Math.round(lagMin) });
          return;
        }
      }
      if (newMin >= oldDisplayMin - 0.05 || oldDisplayMin < 0) {
        state.serverTimeMin = newMin;
        state.serverTimeStamp = Date.now();
        // Capture the server date from the SAME tick so the stationboard math can
        // anchor "now" to the board's service date across a local-midnight roll.
        if (data.serverDate) state.serverDate = data.serverDate;
      }
    }
  }
  _clearPullWatchdog();

  // `appVersion` is still carried on vehicle frames (for tabs that joined
  // mid-deploy and missed the `subscribe` event).
  _maybeUpdateAppVersion(data.appVersion);

  markers.updateAll(vehicles);
  stopsLayer.update(vehicles);
  // The user-location dot is driven by a geolocation watchPosition
  // (map.js:startLocationWatch), not by the tick, so it tracks movement
  // independently of the SSE cadence and posMode. Previously it refreshed
  // here every 3rd tick, which in REPORT_ONLY mode (vehicles events only
  // every ~30s) compounded to a ~3-minute effective dot update.
  // markers.updateAll exposes the in-bbox count it just rendered; using
  // that keeps the status counter aligned with the actual marker set on
  // screen (vehicles.length would include the ring-but-not-bbox tail).
  const visibleCount =
    markers._lastVisibleCount != null ? markers._lastVisibleCount : vehicles.length;
  updateStatus(visibleCount, data.dataAge, state._lastConnectedClients);
  if (Array.isArray(data.feeds)) settings.updateFeedHealth(data.feeds);
  updateFeedWarning(settings.getFeedWarnings());

  if (state.followBus && state.selectedJid) {
    const followEntry = state.vehicles.get(state.selectedJid);
    if (!followEntry) {
      // Train entries live in state.trains and are panned by the trains
      // handler; only stop following when the selected JID is in neither map
      // and isn't a not-yet-started journey.
      if (!state._notStartedJid && !findVehicleEntry(state.selectedJid)) ui._disableFollow();
    } else if (followEntry.missedCycles === 0) {
      // Bus is in the ring — pan to its vehicles-payload position (smooth,
      // carries bearing). When the bus leaves the ring/viewport it drops to
      // missedCycles>0 here and this pan is skipped; the `journey` SSE handler
      // then drives the pan from the viewport-independent journey position, so
      // the map keeps following the bus OFF-screen. (The ring is only ~viewport
      // sized: max_dist = max(span)/2, so a bus leaving the viewport leaves the
      // ring almost immediately.)
      _followPanTo(followEntry.data.lat, followEntry.data.lon);
    }
  }

  if (state._pendingRestore && state._userInteractionSeq === capturedInteractionSeq) {
    const pr = state._pendingRestore;
    state._pendingRestore = null;
    try {
      if (pr.jid) {
        ui.focusJourneyById(pr.jid, {}, true);
        if (pr.follow === '1') {
          state.followBus = true;
          ui._updateFollowButton();
          ui._updateFollowUrl();
        }
      }
    } finally {
      state._restoreInProgress = false;
    }
  } else {
    state._restoreInProgress = false;
  }

  // Transition out of "not-started" once the bus appears in BBox. The journey
  // SSE event drives further detail updates from there.
  try {
    if (state.selectedJid && state._notStartedJid && state.vehicles.get(state.selectedJid)) {
      const transVehicle = state.vehicles.get(state.selectedJid);
      state._notStartedJid = null;
      state._notStartedSince = 0;
      state._notStartedLastPoll = 0;
      ui.detailLine.textContent = transVehicle.data.lineFull || transVehicle.data.line;
      ui.detailDir.textContent = transVehicle.data.direction;
      const ja = document.getElementById('journey-actions');
      if (ja) ja.hidden = false;
      if (state.selectedJourneyData) {
        ui.renderJourneyStops(state.selectedJourneyData);
        state._currentStopL = collapseReplacementStops(
          state.selectedJourneyData.common,
          (state.selectedJourneyData.journey || {}).stopL || [],
        );
      }
      announce(t('journey_started_announce', { line: transVehicle.data.line }));
    }

    // Delay badge updates when the bus reappears in BBox per tick. The full
    // journey panel is rendered from the `journey` SSE event, not here.
    if (state.selectedJid && state.selectedJourneyData) {
      const selectedVehicle = state.vehicles.get(state.selectedJid);
      if (selectedVehicle) {
        const cls = getDelayClass(selectedVehicle.data.delay);
        ui.detailDelay.textContent = getDelayText(selectedVehicle.data.delay);
        ui.detailDelay.className = 'detail-delay-badge detail-delay-badge--' + cls;
      }
    }
  } catch (e) {
    console.warn('Panel update error:', e);
  }

  if (vehicles.length === 0) {
    announce(t('no_buses'));
  }
}

// Apply a server-pushed journey payload to the detail panel. Shared by the
// `journey` SSE event handler and by the not-started/journey-ended branch
// below. Handles three cases:
//   1. Position present       → update marker + draw route + delays
//   2. Position absent, route ended (last stop time elapsed) → showJourneyEnded
//   3. Position absent, route still upcoming → mark as not-started, keep panel
// Exported (underscore-prefixed) so the test suite can drive each branch
// without setting up an EventSource mock.
export function _applyJourneyPayload(jid, journeyData) {
  state.selectedJourneyData = journeyData;
  const journey = journeyData.journey || {};
  state._currentStopL = collapseReplacementStops(journeyData.common, journey.stopL || []);

  const jPos = journey.pos || {};
  const jLat = jPos.y ? jPos.y / 1e6 : null;
  const jLon = jPos.x ? jPos.x / 1e6 : null;

  if (jLat != null && jLon != null) {
    // This journey is live — remember it so a later loss of position is
    // recognised as "ended" rather than "not started" (see the no-pos branch).
    state._selectedHadPosJid = jid;
    // A live position means a journey we were showing as "not started" has now
    // started. Clear that state and refresh the header here, not only in the
    // in-BBox transition (_handleVehiclesPayload) — a journey restored from the
    // URL that starts moving while still off-screen would otherwise keep the
    // stale "(not started)" suffix until the bus enters the viewport.
    if (state._notStartedJid === jid) {
      state._notStartedJid = null;
      state._notStartedSince = 0;
      state._notStartedLastPoll = 0;
      const prod = ((journeyData.common || {}).prodL || [])[journey.prodX] || {};
      const line = prod.name || prod.nameS || '';
      if (line) ui.detailLine.textContent = line;
      if (journey.dirTxt) ui.detailDir.textContent = journey.dirTxt;
      const ja = document.getElementById('journey-actions');
      if (ja) ja.hidden = false;
      announce(t('journey_started_announce', { line: prod.nameS || prod.name || line }));
    }
    const sv = state.vehicles.get(jid);
    // Capture the ring status BEFORE the missedCycles reset below. In-ring
    // (missedCycles === 0, incl. off-bbox-but-in-ring) the vehicles handler
    // already follow-pans to the REAL position; only when the bus is off the
    // server ring (missedCycles > 0, or gone from the map) may the journey
    // position drive the pan.
    const busOffRing = !sv || sv.missedCycles > 0;
    if (sv) {
      if (sv.missedCycles > 0) {
        sv.data.lat = jLat;
        sv.data.lon = jLon;
        // Cancel any in-flight interpolation RAF before snapping to the journey
        // position. Off-ring the bus was last animated toward a now-stale target;
        // leaving that RAF running lets its per-frame setLatLng fight this one for
        // up to a full interval, so the followed marker briefly wobbles against the
        // pan. Clearing _animFrame makes the journey position authoritative.
        if (sv._animFrame) {
          cancelAnimationFrame(sv._animFrame);
          sv._animFrame = null;
        }
        sv.marker.setLatLng([jLat, jLon]);
        sv.missedCycles = 0;
      }
      ui.updateJourneyStopDelays(journeyData);
      ui.drawRoute(journeyData, sv.data);
    } else {
      // Bus has pos but isn't in BBox (user panned away). Still update the
      // panel from the server-pushed data.
      ui.updateJourneyStopDelays(journeyData);
    }
    // Follow-bus: drive the pan from the journey position ONLY when the bus is
    // off the ring. In-ring the vehicles handler owns the pan with the REAL
    // GPS position; letting the (interpolated, in REPORT_ONLY) journey position
    // also pan made the map jump between the real and interpolated positions —
    // the vehicles pan is a no-op within 5 m (no guard set) or a guard-clearing
    // setView on a big jump, either of which let the interpolated journey pan
    // slip through. Off-ring the journey position is the only follow source
    // (real via the REPORT_ONLY GeoPos splice, interpolated on splice-miss).
    if (state.followBus && state.selectedJid === jid && busOffRing) {
      _followPanTo(jLat, jLon);
    }
    return;
  }

  // No position in this push. Compute the last-stop time once (Ist-time, so
  // delay-aware); both branches below use it.
  const stopL = journey.stopL || [];
  const lastStop = stopL.length > 0 ? stopL[stopL.length - 1] : null;
  const lastTime = lastStop
    ? lastStop.aTimeR || lastStop.aTimeS || lastStop.dTimeR || lastStop.dTimeS || ''
    : '';
  let lastMin = lastTime ? parseHafasTimeToMin(lastTime) : 0;
  if (lastMin === null) lastMin = 0;
  const dnm = derivedServerNowMin();
  const nowM = dnm == null ? 0 : dnm;
  if (nowM > 1080 && lastMin < 360) lastMin += 1440;
  if (nowM < 360 && lastMin > 1080) lastMin -= 1440;

  if (journey.isCncl) {
    if (ui._showJourneyCancelled) ui._showJourneyCancelled();
    return;
  }

  // A journey that was LIVE this selection (had a position) and now has none
  // has ENDED once its last stop time has passed. Until then it is still en
  // route but momentarily without a live position (near the terminus, or a GPS
  // gap like a tunnel) — keep the panel as-is: do NOT flip to "not started"
  // (the stale kept vehicle would flip it back to "running", so it never showed
  // as ended, the reported regression) and do NOT wipe the stop list (which
  // would leave a broken panel if the position returns). Using the schedule
  // time as the discriminator means a mid-route GPS gap is never mistaken for
  // an ended journey. +1 min slop past the (delay-aware) last stop absorbs
  // clock skew.
  if (state._selectedHadPosJid === jid) {
    if (lastTime && lastMin + 1 <= nowM) {
      ui.showJourneyEnded();
    } else {
      ui.updateJourneyStopDelays(journeyData);
    }
    return;
  }

  // Journey we never saw live (selected after it ended, or not yet started).
  // More conservative "last stop + 5 min" rule since we have no live-history.
  if (lastTime && lastMin + 5 <= nowM) {
    ui.showJourneyEnded();
    return;
  }
  // Otherwise: not started yet. Mark the jid so _handleVehiclesPayload can
  // transition once the bus appears in BBox.
  if (!state._notStartedJid || state._notStartedJid !== jid) {
    state._notStartedJid = jid;
    if (!state._notStartedSince) state._notStartedSince = Date.now();
  }
  ui.updateJourneyStopDelays(journeyData);
}
