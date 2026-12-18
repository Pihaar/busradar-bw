// Side-effect import FIRST: installs the debug layer (?debug menu +
// always-on console ring buffer, via debug.js -> debug-console.js) before
// anything else logs, so mobile users without DevTools can see console output
// incl. the SW-registration result.
import './debug.js';
import { CONFIG } from './config.js';
import { state, settings, t, parseCoord, parseZoom } from './state.js';
import { api, urlState } from './api.js';
import {
  mapModule,
  markers,
  stopsLayer,
  setUserLocationMarker,
  startLocationWatch,
  stopLocationWatch,
  removeUserLocationMarker,
} from './map.js';
import { ui, search } from './ui.js';
import { updateFeedWarning } from './status.js';
import {
  startStream,
  notifyViewportChange,
  refresh,
  showError,
  announce,
  setTrainTracking,
} from './refresh.js';

var SETTINGS_KEY = 'busradar_settings_v1';

// The tab-local UUID client-id mechanism is gone. The connected-clients
// counter is now driven by the SSE subscriber registry on the server,
// identified by the SSE connection itself (HttpOnly cookie). No fetch from
// the browser carries X-Client-Id anymore.

// === SETTINGS UI BINDING ===
settings._bindUI = function () {
  var self = this;
  var btn = document.getElementById('settings-btn');
  var panel = document.getElementById('settings-panel');

  btn.addEventListener('click', function () {
    var willOpen = panel.hidden;
    panel.hidden = !willOpen;
    btn.setAttribute('aria-expanded', String(willOpen));
    if (willOpen) self._updateHint();
  });

  document.querySelectorAll('#setting-interpolation .settings-opt').forEach(function (opt) {
    opt.addEventListener('click', function () {
      if (self.current.posMode === 'REPORT_ONLY') return;
      var val = opt.dataset.value === 'on';
      self._userInterpolation = val;
      self.current.interpolation = val;
      self._save();
      if (!val) {
        state.vehicles.forEach(function (entry) {
          if (entry._animFrame) {
            cancelAnimationFrame(entry._animFrame);
            entry._animFrame = null;
          }
          entry.marker.setLatLng([entry.data.lat, entry.data.lon]);
        });
      }
      self._updateGroup('setting-interpolation', opt.dataset.value);
      announce(val ? t('announce_animation_on') : t('announce_animation_off'));
    });
  });

  document.querySelectorAll('#setting-posmode .settings-opt').forEach(function (opt) {
    opt.addEventListener('click', function () {
      var prev = self.current.posMode;
      self.current.posMode = opt.dataset.value;
      self._save();
      self._updateGroup('setting-posmode', opt.dataset.value);
      if (opt.dataset.value !== prev) {
        // Real mode switch: deselect any selected bus (no highlight/follow state
        // left to preserve), then drop ALL bus markers so lingering grey/no-live
        // buses vanish at once instead of aging out over ~2 grace cycles. The
        // notifyViewportChange() POST below wakes the server to re-emit only the
        // new-mode buses (~≤1s). Clear runs BEFORE _applyPosModeConstraint so its
        // snap loop iterates an already-empty store.
        if (state.selectedJid) ui.closePanel();
        markers.clearVehicles();
        if (opt.dataset.value === 'REPORT_ONLY' && state.trainsEnabled) {
          setTrainTracking(false);
        }
      }
      self._applyPosModeConstraint();
      if (opt.dataset.value === 'CALC') {
        announce(t('announce_posmode_calc'));
      } else {
        announce(
          self._userInterpolation ? t('announce_posmode_gps_anim_off') : t('announce_posmode_gps'),
        );
      }
      notifyViewportChange();
    });
  });

  document.querySelectorAll('#setting-trains .settings-opt').forEach(function (opt) {
    opt.addEventListener('click', function () {
      var enabled = opt.dataset.value === 'on';
      if (enabled === state.trainsEnabled) return;
      setTrainTracking(enabled);
    });
  });

  document.querySelectorAll('#setting-theme .settings-opt').forEach(function (opt) {
    opt.addEventListener('click', function () {
      self.current.theme = opt.dataset.value;
      self._save();
      self._applyThemeAttr();
      self.applyTileLayers();
      self._updateGroup('setting-theme', opt.dataset.value);
      announce(
        opt.dataset.value === 'light' ? t('announce_theme_light') : t('announce_theme_dark'),
      );
    });
  });

  this._updateGroup('setting-interpolation', this.current.interpolation ? 'on' : 'off');
  this._updateGroup('setting-posmode', this.current.posMode);
  this._updateGroup('setting-theme', this.current.theme);
  this._updateGroup('setting-location', this.current.showLocation ? 'on' : 'off');
  this._updateGroup('setting-language', this.current.lang);

  document.querySelectorAll('#setting-location .settings-opt').forEach(function (opt) {
    opt.addEventListener('click', function () {
      var val = opt.dataset.value === 'on';
      if (val && !navigator.geolocation) {
        showError(t('location_unavailable'));
        return;
      }
      if (val) {
        // Nonce guards against a fast on→off toggle sequence: the async GPS
        // callback (up to 8 s) could otherwise resurrect showLocation=true
        // after the user already turned it off in the meantime.
        var thisNonce = ++self._locationToggleNonce;
        navigator.geolocation.getCurrentPosition(
          function (pos) {
            if (self._locationToggleNonce !== thisNonce) return; // superseded
            self.current.showLocation = true;
            self._save();
            self._updateGroup('setting-location', 'on');
            if (state._gpsControlContainer) state._gpsControlContainer.style.display = '';
            setUserLocationMarker(pos.coords.latitude, pos.coords.longitude);
            state.map.setView([pos.coords.latitude, pos.coords.longitude], CONFIG.defaultZoom);
            startLocationWatch();
          },
          function (err) {
            if (self._locationToggleNonce !== thisNonce) return;
            // Map the geolocation error code to an accurate message.
            // code 1 = PERMISSION_DENIED, 2 = POSITION_UNAVAILABLE,
            // 3 = TIMEOUT. Showing "denied" for a timeout (the common
            // Android-Chrome case where the site permission is granted
            // but Google Location Services doesn't answer) misdirects
            // the user to the wrong setting.
            var code = err && err.code;
            var key =
              code === 1
                ? 'location_denied'
                : code === 3
                  ? 'location_timeout'
                  : code === 2
                    ? 'location_unavailable'
                    : 'location_error';
            showError(t(key));
          },
          { enableHighAccuracy: true, timeout: 8000, maximumAge: 30000 },
        );
      } else {
        self._locationToggleNonce++;
        self.current.showLocation = false;
        self._save();
        self._updateGroup('setting-location', 'off');
        if (state._gpsControlContainer) state._gpsControlContainer.style.display = 'none';
        stopLocationWatch();
        removeUserLocationMarker();
      }
    });
  });

  document.querySelectorAll('#setting-language .settings-opt').forEach(function (opt) {
    opt.addEventListener('click', function () {
      if (opt.dataset.value === self.current.lang) return;
      self.current.lang = opt.dataset.value;
      try {
        var toSave = Object.assign({}, self.current, {
          interpolation: self._userInterpolation,
        });
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(toSave));
      } catch (e) {}
      location.reload();
    });
  });

  var resetBtn = document.getElementById('setting-reset');
  if (resetBtn) {
    var resetting = false;
    resetBtn.addEventListener('click', function () {
      if (resetting) return;
      if (!window.confirm(t('setting_reset_confirm'))) return;
      resetting = true;
      resetBtn.disabled = true;
      resetBtn.setAttribute('aria-busy', 'true');
      try {
        localStorage.clear();
      } catch (e) {}
      try {
        sessionStorage.clear();
      } catch (e) {}
      function safeClearCaches() {
        try {
          if (typeof caches === 'undefined' || !caches.keys) return Promise.resolve();
          return caches
            .keys()
            .then(function (keys) {
              return Promise.all(
                keys.map(function (k) {
                  return caches.delete(k).catch(function () {});
                }),
              );
            })
            .catch(function () {});
        } catch (e) {
          return Promise.resolve();
        }
      }
      function safeUnregisterSW() {
        try {
          if (!('serviceWorker' in navigator) || !navigator.serviceWorker.getRegistrations)
            return Promise.resolve();
          return navigator.serviceWorker
            .getRegistrations()
            .then(function (regs) {
              return Promise.all(
                regs.map(function (r) {
                  return r.unregister().catch(function () {});
                }),
              );
            })
            .catch(function () {});
        } catch (e) {
          return Promise.resolve();
        }
      }
      Promise.allSettled([safeClearCaches(), safeUnregisterSW()]).then(function () {
        // Cache-Buster-Query stellt sicher, dass ein noch aktiver SW die nächste
        // Navigation nicht aus seinem Cache bedient.
        location.replace(location.pathname + '?_=' + Date.now());
      });
    });
  }

  var aboutDialog = document.getElementById('about-dialog');
  if (aboutDialog) {
    aboutDialog.querySelector('.about-close').addEventListener('click', function () {
      aboutDialog.close();
    });
    aboutDialog.addEventListener('click', function (e) {
      if (e.target === aboutDialog) aboutDialog.close();
    });
  }

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) self._flushSave();
  });
  window.addEventListener('pagehide', function () {
    self._flushSave();
  });
};

function _loadProviders() {
  api
    .getSources()
    .then(function (data) {
      var list = data && Array.isArray(data.sources) ? data.sources : [];
      settings.providers = list
        .filter(function (p) {
          return p && typeof p.id === 'string' && p.id && typeof p.label === 'string';
        })
        .slice(0, 50);
      settings.updateFeedHealth(settings.providers);
      settings.renderProviders();
      updateFeedWarning(settings.getFeedWarnings());
      if (settings.current && settings.current.disabledProviders.length > 0) {
        stopsLayer.reloadForProviders();
        notifyViewportChange();
      }
    })
    .catch(function () {
      settings.providers = [];
      settings.feedHealth = {};
      settings.renderProviders();
      updateFeedWarning([]);
    });
}

// === INIT ===
function init() {
  settings.init();
  settings._bindUI();
  settings._applyPosModeConstraint();
  settings._onProvidersChanged = function () {
    var enabled = settings._enabledSourceIds();
    if (state.selectedJid) ui.closePanel();
    if (
      state.selectedStop &&
      state.selectedStop.source &&
      enabled !== null &&
      enabled.indexOf(state.selectedStop.source) < 0
    ) {
      ui.closePanel();
    }
    markers.clearVehicles();
    stopsLayer.reloadForProviders();
    updateFeedWarning(settings.getFeedWarnings());
    notifyViewportChange();
  };

  // Resolve the first viewport from the URL hash BEFORE creating the map, so
  // the initial tiles are for the shared-link region, not the default center
  // (avoids the Sandhausen→target double-fetch). Falls back to the default.
  var params = urlState.parse();
  var initCenter = CONFIG.fallbackCenter;
  var initZoom = CONFIG.defaultZoom;
  var urlViewportValid = false;
  if (params.lat && params.lon && params.z) {
    var initLat = parseCoord(params.lat, -90, 90);
    var initLon = parseCoord(params.lon, -180, 180);
    var initZ = parseZoom(params.z);
    if (initLat !== null && initLon !== null && initZ !== null) {
      initCenter = [initLat, initLon];
      initZoom = initZ;
      urlViewportValid = true;
    }
  }
  mapModule.init(initCenter, initZoom);
  stopsLayer.init();
  search.init();
  ui.init();

  state.map.on('zoomend', function () {
    if (!document.getElementById('settings-panel').hidden) {
      settings._updateHint();
    }
  });

  var center = state.map.getCenter();
  stopsLayer.loadAll(center.lat, center.lng, 5000);

  state._pendingRestore = params.jid ? params : null;
  state._restoreInProgress = !!state._pendingRestore;
  startStream();
  _loadProviders();

  // Stops do not need the vehicles stream: resolve them now so the map centers
  // on the shared stop instead of staying at the fallback viewport.
  if (params.stop) {
    ui.showStopFromUrl(params.stop, params.tab, urlViewportValid ? initZoom : undefined);
  }

  state.map.on('moveend', function () {
    if (state._restoreInProgress || state._navigating) return;
    // A follow-pan (state._followPanning) must still re-anchor the SSE
    // viewport. Otherwise the HAFAS ring stays centered on the old viewport,
    // the followed bus eventually drives out of the ring, drops from the
    // vehicles payload, and the map stops following it. The URL-save below is
    // already skipped while a journey/stop is selected (always true during a
    // follow-pan), so the follow-pan never pollutes the shareable map URL.
    if (!state.selectedJid && !state.selectedStop) {
      urlState.saveMapPosition();
    }
    // Re-anchor the SSE viewport on every pan/zoom, user- or follow-driven.
    // Server debounces but also accepts every POST; refresh.js itself trailing-
    // debounces by 250 ms.
    notifyViewportChange();
  });
  state.map.on('zoomend', function () {
    // Unlike moveend, this keeps the _followPanning guard: a follow-pan only
    // pans (constant zoom), so zoomend never fires during follow — the guard
    // is inert here. If follow ever animates zoom, drop it like moveend did.
    if (state._restoreInProgress || state._navigating || state._followPanning) return;
    notifyViewportChange();
  });

  window.addEventListener('popstate', function (e) {
    var params = e.state || urlState.parse();
    if (urlState._pushCount > 0) urlState._pushCount--;

    if (params.jid) {
      var entry = state.vehicles.get(params.jid);
      if (entry) {
        if (params.lat && params.lon && params.z) {
          var pLat = parseCoord(params.lat, -90, 90);
          var pLon = parseCoord(params.lon, -180, 180);
          var pZ = parseZoom(params.z);
          if (pLat !== null && pLon !== null && pZ !== null) {
            state.map.setView([pLat, pLon], pZ);
          }
        }
        ui.selectJourney(entry.data, true);
      } else {
        ui.focusJourneyById(params.jid, {}, true);
      }
    } else if (params.stop) {
      var pz;
      if (params.lat && params.lon && params.z) {
        var sLat = parseCoord(params.lat, -90, 90);
        var sLon = parseCoord(params.lon, -180, 180);
        var sZ = parseZoom(params.z);
        if (sLat !== null && sLon !== null && sZ !== null) {
          pz = sZ;
        }
      }
      ui.showStopFromUrl(params.stop, params.tab, pz);
    } else {
      ui.closePanel();
      if (params.lat && params.lon && params.z) {
        var mLat = parseCoord(params.lat, -90, 90);
        var mLon = parseCoord(params.lon, -180, 180);
        var mZ = parseZoom(params.z);
        if (mLat !== null && mLon !== null && mZ !== null) {
          state.map.setView([mLat, mLon], mZ);
        }
      }
    }
  });

  document.addEventListener('visibilitychange', function () {
    // refresh.js owns SSE lifecycle on visibilitychange (close-on-hide is
    // unnecessary — EventSource stays open in the background; on visible
    // refresh.js itself reconnects if the stream had closed).
    if (!document.hidden) {
      refresh();
    }
  });
}

window.addEventListener('offline', function (e) {
  if (!e.isTrusted) return;
  showError(t('device_offline'));
});
window.addEventListener('online', function (e) {
  if (!e.isTrusted) return;
  // EventSource will auto-reconnect; just kick the viewport so the next tick
  // brings data for the right bbox.
  refresh();
});

// Auto-bootstrap + SW registration are guarded so tests can import this module
// (transitively, via any import that reaches init.js) without kicking off a
// real init() against an empty DOM or registering a service worker.
//
// Load-order contract: window.__BUSRADAR_TEST__ MUST be set BEFORE any import
// that transitively reaches init.js — otherwise the guard has already run with
// the flag unset. In production the flag is undefined, so !undefined === true
// and everything below runs exactly as it does today; the flag only ever exists
// under test.
if (!window.__BUSRADAR_TEST__) {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  /* v8 ignore start -- SW registration is https-only: happy-dom serves the test
     over http://localhost, so location.protocol === 'https:' is never true and
     this whole block (incl. the nested reg.update() visibilitychange listener,
     which only attaches on a successful registration) is unreachable under
     test. The outer !window.__BUSRADAR_TEST__ guard itself IS covered (true arm
     via a no-flag import, false arm via a flag-set import). */
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    window.addEventListener('load', function () {
      navigator.serviceWorker
        .register('/sw.js', { updateViaCache: 'none' })
        .then(function (reg) {
          // Expose the registration for the debug dump (sw block). https-only,
          // so it stays null on http/dev/tests.
          state._swRegistration = reg;
          // One-shot: capture a cache-storage version tag for the dump so a
          // stale-cache report shows which SW cache the tab is serving from.
          // Best-effort, never awaited by the dump.
          if (typeof caches !== 'undefined' && caches.keys) {
            caches
              .keys()
              .then(function (keys) {
                state._swCacheVersion = (keys || []).join(',') || null;
              })
              .catch(function () {});
          }
          // Warm PWAs (resumed from background, never navigated) don't
          // re-run this registration, so they never check for a new SW and
          // keep serving the old app version until a manual cache clear.
          // Poke the browser to re-check whenever the app returns to the
          // foreground.
          document.addEventListener('visibilitychange', function () {
            if (document.visibilityState === 'visible') {
              reg.update().catch(function () {});
            }
          });
        })
        .catch(function (e) {
          console.warn('SW registration failed:', e);
        });

      // Deliberately NO auto-reload on controllerchange. A new SW still takes
      // control in the background (skipWaiting + clients.claim), but reloading
      // an already-open tab yanks the page out from under the user mid-
      // interaction, and the timing differed per browser (Firefox reloaded
      // eagerly, Chrome didn't). The SSE appVersion banner is the single,
      // consistent update path: it prompts the user with a manual reload button.
      // A freshly-opened tab still loads the current version because sw.js
      // serves app code network-first.
    });
  }
  /* v8 ignore stop */
}
