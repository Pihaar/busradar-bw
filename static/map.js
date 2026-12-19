import { CONFIG } from './config.js';
import { state, settings, t, getDelayClass, getDelayText, stopsAreDuplicates } from './state.js';
import { api, trackedFetch } from './api.js';
import { ui } from './ui.js';
import * as refresh from './refresh.js';

// CARTO Basemaps now needs an API key (raster watermark otherwise). The key is
// injected server-side into <meta name="carto-key"> (empty when unconfigured)
// and appended to the CARTO tile URLs here at runtime. Empty key → URL is left
// unchanged (watermark, but tiles still load; the OSM fallback also stays).
export function withCartoKey(url) {
  var meta = document.querySelector('meta[name="carto-key"]');
  var key = meta && meta.content ? meta.content.trim() : '';
  if (!key) return url;
  return url + (url.indexOf('?') >= 0 ? '&' : '?') + 'key=' + encodeURIComponent(key);
}

// === MAP MODULE ===
export var mapModule = {
  init: function (initCenter, initZoom) {
    // Initialise the map directly at the resolved first viewport (URL-hash
    // location if present, else the default center) so the very first tile
    // requests are for the region the map actually stays on — no Sandhausen→
    // shared-link double-fetch. GPS re-centering stays async (see requestGPS).
    state.map = L.map('map', {
      center: initCenter || CONFIG.fallbackCenter,
      zoom: initZoom == null ? CONFIG.defaultZoom : initZoom,
      zoomControl: false,
      attributionControl: true,
    });

    var RetryTileLayer = L.TileLayer.extend({
      createTile: function (coords, done) {
        var tile = document.createElement('img');
        tile.alt = '';
        tile.setAttribute('role', 'presentation');
        if (this.options.crossOrigin || this.options.crossOrigin === '') {
          tile.crossOrigin = this.options.crossOrigin === true ? '' : this.options.crossOrigin;
        }
        tile.referrerPolicy = 'no-referrer';

        var subs = (this.options.subdomains || 'abcd').split
          ? (this.options.subdomains || 'abcd').split('')
          : this.options.subdomains;
        var baseUrl = this.getTileUrl(coords);
        var tried = 0;

        function attempt() {
          var url = baseUrl.replace(/\/\/[abcd]\./, '//' + subs[tried] + '.');
          tile.onload = function () {
            tile.onload = tile.onerror = null;
            done(null, tile);
          };
          tile.onerror = function () {
            tried++;
            if (tried < subs.length) {
              attempt();
            } else {
              tile.onload = tile.onerror = null;
              done('failed', tile);
            }
          };
          tile.src = url;
        }
        attempt();
        return tile;
      },
    });

    function createTileLayers(subs) {
      var opts = {
        attribution: CONFIG.tileAttribution,
        maxZoom: 19,
        maxNativeZoom: 18,
        subdomains: subs,
      };
      if (state.darkTileLayer && state.map.hasLayer(state.darkTileLayer))
        state.map.removeLayer(state.darkTileLayer);
      if (state.lightTileLayer && state.map.hasLayer(state.lightTileLayer))
        state.map.removeLayer(state.lightTileLayer);
      state.darkTileLayer = new RetryTileLayer(withCartoKey(CONFIG.tileUrl), opts);
      state.lightTileLayer = new RetryTileLayer(
        withCartoKey('https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png'),
        opts,
      );
      state.darkTileLayer.on('tileerror', onTileError);
      state.darkTileLayer.on('tileload', onTileLoad);
      state.lightTileLayer.on('tileerror', onTileError);
      state.lightTileLayer.on('tileload', onTileLoad);
      var active = settings.current.theme === 'light' ? state.lightTileLayer : state.darkTileLayer;
      active.addTo(state.map);
    }

    state._osmFallback = L.tileLayer(CONFIG.fallbackTileUrl, {
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OSM</a>',
      maxZoom: 19,
      className: 'osm-fallback-tiles',
    });

    var brokenZooms = {};

    function onTileError() {
      var z = state.map.getZoom();
      brokenZooms[z] = true;
      if (!state.map.hasLayer(state._osmFallback)) {
        var current =
          settings.current.theme === 'light' ? state.lightTileLayer : state.darkTileLayer;
        if (state.map.hasLayer(current)) state.map.removeLayer(current);
        state._osmFallback.addTo(state.map);
      }
    }
    function onTileLoad() {}

    state.map.on('zoomend', function () {
      var z = state.map.getZoom();
      if (!brokenZooms[z] && state.map.hasLayer(state._osmFallback)) {
        state.map.removeLayer(state._osmFallback);
        var current =
          settings.current.theme === 'light' ? state.lightTileLayer : state.darkTileLayer;
        if (!state.map.hasLayer(current)) current.addTo(state.map);
      } else if (brokenZooms[z] && !state.map.hasLayer(state._osmFallback)) {
        var cur = settings.current.theme === 'light' ? state.lightTileLayer : state.darkTileLayer;
        if (state.map.hasLayer(cur)) state.map.removeLayer(cur);
        state._osmFallback.addTo(state.map);
      }
    });

    createTileLayers('abcd');

    L.control.zoom({ position: 'bottomleft' }).addTo(state.map);

    var GpsControl = L.Control.extend({
      options: { position: 'bottomleft' },
      onAdd: function () {
        var container = L.DomUtil.create('div', 'leaflet-bar leaflet-control gps-control');
        var link = L.DomUtil.create('a', '', container);
        link.href = '#';
        link.title = t('gps_center');
        link.setAttribute('aria-label', t('gps_center'));
        link.setAttribute('role', 'button');
        // Accepted innerHTML: static SVG literal, no user input (see TD-4 review)
        link.innerHTML =
          '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="3"/><line x1="8" y1="1" x2="8" y2="4"/><line x1="8" y1="12" x2="8" y2="15"/><line x1="1" y1="8" x2="4" y2="8"/><line x1="12" y1="8" x2="15" y2="8"/></svg>';
        L.DomEvent.disableClickPropagation(container);
        L.DomEvent.on(link, 'click', function (e) {
          L.DomEvent.preventDefault(e);
          if (!navigator.geolocation) {
            link.classList.add('gps-control--error');
            setTimeout(function () {
              link.classList.remove('gps-control--error');
            }, 1500);
            return;
          }
          link.style.opacity = '0.5';
          navigator.geolocation.getCurrentPosition(
            function (pos) {
              link.style.opacity = '';
              state.map.setView([pos.coords.latitude, pos.coords.longitude], CONFIG.defaultZoom);
              setUserLocationMarker(pos.coords.latitude, pos.coords.longitude);
              startLocationWatch();
            },
            function () {
              link.style.opacity = '';
              link.classList.add('gps-control--error');
              setTimeout(function () {
                link.classList.remove('gps-control--error');
              }, 1500);
            },
            { enableHighAccuracy: true, timeout: 8000, maximumAge: 30000 },
          );
        });
        state._gpsControlContainer = container;
        if (!settings.current.showLocation) container.style.display = 'none';
        return container;
      },
    });
    new GpsControl().addTo(state.map);

    var AboutControl = L.Control.extend({
      options: { position: 'bottomleft' },
      onAdd: function () {
        var container = L.DomUtil.create('div', 'leaflet-bar leaflet-control about-control');
        var link = L.DomUtil.create('a', '', container);
        link.href = '#';
        link.title = t('about_label');
        link.setAttribute('aria-label', t('about_label'));
        link.setAttribute('role', 'button');
        link.textContent = 'i';
        L.DomEvent.disableClickPropagation(container);
        L.DomEvent.on(link, 'click', function (e) {
          L.DomEvent.preventDefault(e);
          var dlg = document.getElementById('about-dialog');
          if (dlg && !dlg.open) {
            var vNode = document.getElementById('about-version-value');
            if (vNode) {
              if (state._appVersion) {
                vNode.textContent = state._appVersion;
              } else if (state._appVersionFetch) {
                vNode.textContent = '…';
              } else {
                vNode.textContent = '…';
                var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
                var timer = ctrl
                  ? setTimeout(function () {
                      ctrl.abort();
                    }, 10000)
                  : null;
                state._appVersionFetch = trackedFetch(
                  CONFIG.apiBase + '/health',
                  ctrl ? { signal: ctrl.signal } : undefined,
                )
                  .then(function (r) {
                    return r.ok ? r.json() : null;
                  })
                  .then(function (j) {
                    if (
                      j &&
                      typeof j.version === 'string' &&
                      /^[A-Za-z0-9._+-]{1,64}$/.test(j.version)
                    ) {
                      state._appVersion = j.version;
                      vNode.textContent = j.version;
                    } else {
                      vNode.textContent = '—';
                    }
                  })
                  .catch(function () {
                    vNode.textContent = '—';
                  })
                  .then(function () {
                    if (timer) clearTimeout(timer);
                    state._appVersionFetch = null;
                  });
              }
            }
            dlg.showModal();
          }
        });
        return container;
      },
    });
    new AboutControl().addTo(state.map);

    state.map.attributionControl.setPosition('bottomleft');

    var clickTimeout = null;
    state.map.on('click', function () {
      clearTimeout(clickTimeout);
      clickTimeout = setTimeout(function () {
        if (state._selectionJustMade) return;
        if (state.selectedJid || state.selectedStop) {
          ui.closePanel();
        }
      }, 550);
    });
    state.map.getContainer().addEventListener('dblclick', function () {
      clearTimeout(clickTimeout);
    });

    state._cancelMapClick = function () {
      clearTimeout(clickTimeout);
      state._selectionJustMade = true;
      setTimeout(function () {
        state._selectionJustMade = false;
      }, 600);
    };

    var moveDebounce = null;
    var lastRefreshCenter = state.map.getCenter();
    var lastRefreshZoom = state.map.getZoom();
    state.map.on('moveend', function () {
      clearTimeout(moveDebounce);
      moveDebounce = setTimeout(function () {
        if (state._followPanning) return;
        var center = state.map.getCenter();
        var bounds = state.map.getBounds();
        var radius = Math.round(center.distanceTo(bounds.getNorthEast()));
        stopsLayer.loadAll(center.lat, center.lng, Math.min(radius, 20000));

        var dist = center.distanceTo(lastRefreshCenter);
        var zoom = state.map.getZoom();
        var viewportDiameter = bounds.getNorthEast().distanceTo(bounds.getSouthWest());
        if (dist > viewportDiameter * 0.1 || zoom < lastRefreshZoom) {
          lastRefreshCenter = center;
          lastRefreshZoom = zoom;
          refresh.refresh();
        }
      }, 500);
    });

    state.map.on('dragstart', function () {
      if (state.followBus || state._followPanning) {
        ui._disableFollow();
      }
    });

    var lastZoomBucket = -1;
    function updateMarkerScale() {
      var z = state.map.getZoom();
      var bucket = z >= 16 ? 3 : z >= 14 ? 2 : z >= 12 ? 1 : 0;
      if (bucket === lastZoomBucket) return;
      lastZoomBucket = bucket;
      var scale = [0.74, 0.85, 1.0, 1.12][bucket];
      state.map.getContainer().style.setProperty('--marker-scale', String(scale));
    }
    state.map.on('zoomend', updateMarkerScale);
    updateMarkerScale();

    this.requestGPS();
  },

  requestGPS: function () {
    _gpsDebugSet('requestGPS: entry');
    if (!navigator.geolocation) {
      _gpsDebugSet('no geolocation');
      return;
    }
    if (!settings.current.showLocation) {
      _gpsDebugSet('showLocation=off');
      return;
    }
    // URL-restore (hash carries lat/lon/z) means we must NOT jump the map
    // to the GPS fix — the user just clicked a shared link and wants that
    // view. The dot itself is still expected though.
    var suppressView = !!(location.hash && location.hash.length > 1);
    var standalone = window.matchMedia && window.matchMedia('(display-mode: standalone)').matches;
    _gpsDebugSet('getCurrentPosition suppressView=' + suppressView + ' pwa=' + standalone);
    navigator.geolocation.getCurrentPosition(
      function (pos) {
        _gpsDebugSet('cb: showLoc=' + settings.current.showLocation);
        if (!settings.current.showLocation) return;
        var lat = pos.coords.latitude;
        var lon = pos.coords.longitude;
        // PWA-Fix: at standalone startup Leaflet's map container often
        // still has zero size when the geolocation callback lands (the
        // OS shell chrome is still resolving). Rendering a marker at
        // that moment places it in a viewport of 0×0 → invisible even
        // though the leaflet layers are added correctly. invalidateSize
        // forces a fresh size measurement + tile/pane recompute; the
        // subsequent setUserLocationMarker then lands in a real viewport.
        state.map.invalidateSize();
        if (!suppressView) {
          state.map.setView([lat, lon], CONFIG.defaultZoom);
          stopsLayer.loadAll(lat, lon, 5000);
        }
        // whenReady runs synchronously if the map has already fired
        // load; otherwise it queues until the map is fully initialised.
        // Handles the PWA case where the map isn't quite ready yet.
        state.map.whenReady(function () {
          setUserLocationMarker(lat, lon);
        });
        // Belt-and-suspenders retries. Each retry also invalidates size
        // once more, in case the standalone chrome only settled after
        // our first attempt.
        setTimeout(function () {
          state.map.invalidateSize();
          setUserLocationMarker(lat, lon);
        }, 100);
        setTimeout(function () {
          state.map.invalidateSize();
          setUserLocationMarker(lat, lon);
        }, 1000);
        setTimeout(function () {
          setUserLocationMarker(lat, lon);
        }, 5000);
        // Start continuous tracking so the dot follows the user instead of
        // sitting at the initial fix.
        startLocationWatch();
      },
      function (err) {
        _gpsDebugSet('err:' + (err && err.code));
      },
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 30000 },
    );
  },
};

// Diagnostic panel — a small status pill in the bottom-left of the viewport
// showing the last thing setUserLocationMarker / requestGPS did. Ships in-prod
// because the geolocation bug reproduces on user devices we can't reach with
// DevTools. Zero visual footprint until enabled.
//
// Controlled via window.__gpsDebug.show()/hide()/toggle(): driven by the
// ?debug menu's GPS toggle (debug.js) and callable directly from the console /
// Playwright at any time, independent of ?debug. _gpsDebugSet is gated on the
// module-local _gpsDebugEnabled flag, so calls from setUserLocationMarker /
// requestGPS are inert until the pill is switched on.
var _gpsDebugEl = null;
var _gpsDebugEnabled = false;
// Create/return the pill element (idempotent), so show() can render it
// immediately rather than waiting for the next GPS event.
function _gpsDebugEnsureEl() {
  if (!_gpsDebugEl) {
    _gpsDebugEl = document.createElement('div');
    _gpsDebugEl.id = 'gps-debug';
    _gpsDebugEl.style.cssText =
      'position:fixed;bottom:8px;left:8px;z-index:9999;' +
      'background:rgba(0,0,0,0.85);color:#fff;padding:4px 8px;' +
      'font:11px/1.3 monospace;border-radius:4px;max-width:60vw;' +
      'pointer-events:none;';
    (document.body || document.documentElement).appendChild(_gpsDebugEl);
  }
  return _gpsDebugEl;
}
function _gpsDebugSet(msg) {
  try {
    if (!_gpsDebugEnabled) return;
    _gpsDebugEnsureEl();
    var ts = new Date().toISOString().slice(11, 19);
    _gpsDebugEl.textContent = ts + ' ' + msg;
  } catch (e) {}
}
function _gpsDebugShow() {
  _gpsDebugEnabled = true;
  try {
    _gpsDebugEnsureEl();
    var ts = new Date().toISOString().slice(11, 19);
    _gpsDebugEl.textContent = ts + ' gps-debug on';
  } catch (e) {}
}
function _gpsDebugHide() {
  _gpsDebugEnabled = false;
  if (_gpsDebugEl && _gpsDebugEl.parentNode) _gpsDebugEl.parentNode.removeChild(_gpsDebugEl);
  _gpsDebugEl = null;
}
try {
  window.__gpsDebug = {
    show: _gpsDebugShow,
    hide: _gpsDebugHide,
    toggle: function () {
      if (_gpsDebugEnabled) _gpsDebugHide();
      else _gpsDebugShow();
    },
  };
} catch (e) {}

// GPS dot: divIcon-based marker in a dedicated pane that renders ABOVE
// the bus markers. The prior implementation used L.circleMarker in the
// default overlayPane (z-index 400) — bus markers live in markerPane
// (z-index 600), so when the user's GPS position happened to coincide
// with a bus cluster, the blue dot was hidden underneath. A dedicated
// pane at z-index 650 keeps the location dot on top of everything.
var _GPS_PANE = 'userLocationPane';
var _USER_LOCATION_ICON = null;
function _ensureUserLocationPaneAndIcon() {
  if (!state.map) return null;
  if (!state.map.getPane(_GPS_PANE)) {
    var pane = state.map.createPane(_GPS_PANE);
    pane.style.zIndex = '650';
    // Not interactive: clicks fall through to buses/stops underneath.
    pane.style.pointerEvents = 'none';
  }
  if (_USER_LOCATION_ICON === null) {
    _USER_LOCATION_ICON = L.divIcon({
      className: 'user-location-marker',
      html: '<span class="user-location-marker__dot"></span>',
      iconSize: [22, 22],
      iconAnchor: [11, 11],
    });
  }
  return _USER_LOCATION_ICON;
}

export function setUserLocationMarker(lat, lon) {
  if (!settings.current.showLocation) {
    _gpsDebugSet('setMarker skipped: showLoc=off');
    return;
  }
  if (!state.map) {
    _gpsDebugSet('setMarker skipped: no map');
    return;
  }
  var icon = _ensureUserLocationPaneAndIcon();
  var ll = [lat, lon];
  if (state._userLocationMarker && !state._userLocationMarker._map) {
    _gpsDebugSet('setMarker: stale ref detected, recreating');
    state._userLocationMarker = null;
  }
  if (state._userLocationMarker) {
    state._userLocationMarker.setLatLng(ll);
    _gpsDebugSet('setMarker: setLatLng ' + lat.toFixed(4) + ',' + lon.toFixed(4));
  } else {
    state._userLocationMarker = L.marker(ll, {
      icon: icon,
      pane: _GPS_PANE,
      interactive: false,
      keyboard: false,
      zIndexOffset: 1000,
    }).addTo(state.map);
    _gpsDebugSet(
      'setMarker: created @' +
        lat.toFixed(4) +
        ',' +
        lon.toFixed(4) +
        ' map=' +
        !!state._userLocationMarker._map,
    );
  }
}

// Live user-location tracking via watchPosition. The OS pushes a new fix
// whenever the device actually moves, which is what a location dot wants —
// far better than the old per-tick getCurrentPosition poll that, with its
// battery-saving maximumAge:60000 / low-accuracy settings, only moved the
// dot every ~30-60s and looked frozen on a moving phone. watchPosition is
// also more power-efficient: no fixed polling, the OS coalesces updates and
// only fires on actual movement.
export function startLocationWatch() {
  if (!settings.current.showLocation) return;
  if (!navigator.geolocation || !navigator.geolocation.watchPosition) return;
  if (state._geoWatchId != null) return; // already watching
  state._geoWatchId = navigator.geolocation.watchPosition(
    function (pos) {
      // Record the fix for the debug dump (age surfaces staleness); coords at
      // full precision so a dot-offset bug can be compared metre-for-metre.
      state._geoLastFix = {
        lat: pos.coords.latitude,
        lon: pos.coords.longitude,
        accuracy: pos.coords.accuracy != null ? pos.coords.accuracy : null,
        ts: Date.now(),
      };
      setUserLocationMarker(pos.coords.latitude, pos.coords.longitude);
    },
    function () {},
    { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 },
  );
}

export function stopLocationWatch() {
  if (state._geoWatchId != null && navigator.geolocation && navigator.geolocation.clearWatch) {
    navigator.geolocation.clearWatch(state._geoWatchId);
  }
  state._geoWatchId = null;
}

// Remove the user-location dot from the map (if present) and drop the ref.
// Shared by the location-toggle-off flow and the page-lifecycle suspend.
export function removeUserLocationMarker() {
  if (state._userLocationMarker) {
    state._userLocationMarker.remove();
    state._userLocationMarker = null;
  }
}

function _cancelMarkerAnim(entry) {
  if (entry && entry._animFrame) {
    cancelAnimationFrame(entry._animFrame);
    entry._animFrame = null;
  }
}

// Provider selection also hides stops/search entries from a disabled source.
// Sources without a tag (legacy cache / HAFAS stop payloads) stay visible.
export function providerAllows(source) {
  if (!source || source === 'trains') return true;
  // Non-bus sources (trains) are controlled by their own toggle, not provider settings.
  var enabled = settings._enabledSourceIds();
  return enabled === null || enabled.indexOf(source) >= 0;
}

// === STOPS LAYER ===
var STOPS_CACHE_KEY = 'busradar_stops_v4';
var STOPS_CACHE_TTL = 24 * 60 * 60 * 1000;
var STOP_DEDUP_CELL_DEG = 0.001;

function modeAllows(stop) {
  if (!stop || stop.mode !== 'rail') return true;
  return !!state.trainsEnabled;
}

function stopPlatformSuffix(stop) {
  if (!stop || !stop.platform) return '';
  var prefix = stop.mode === 'rail' ? t('track_prefix') : t('platform_prefix');
  return ' (' + prefix + ' ' + stop.platform + ')';
}

export var trainMarkers = {
  _ensureLayer: function () {
    if (!state.trainLayer && state.map) {
      state.trainLayer = L.layerGroup().addTo(state.map);
    }
    return state.trainLayer;
  },

  createIcon: function (train) {
    var delayClass = getDelayClass(train.delay);
    var line = train.line == null ? '' : String(train.line);
    var div = document.createElement('div');
    div.className = 'train-marker train-marker--' + delayClass;
    if (line.length >= 7) div.classList.add('train-marker--long');
    if (train._bearing != null) {
      var arrow = document.createElement('span');
      arrow.className = 'train-marker__arrow';
      arrow.style.transform = 'rotate(' + train._bearing + 'deg)';
      div.appendChild(arrow);
    }
    var lineSpan = document.createElement('span');
    lineSpan.className = 'train-marker__line';
    lineSpan.textContent = line;
    lineSpan.title = line;
    div.appendChild(lineSpan);
    return L.divIcon({
      html: div.outerHTML,
      className: 'train-marker-wrapper',
      iconSize: [32, 32],
      iconAnchor: [16, 16],
    });
  },

  updateAll: function (trains) {
    var self = this;
    var layer = this._ensureLayer();
    if (!layer) return;
    var bounds = state.map ? state.map.getBounds() : null;
    var swLat = bounds ? bounds.getSouth() : -Infinity;
    var neLat = bounds ? bounds.getNorth() : Infinity;
    var swLon = bounds ? bounds.getWest() : -Infinity;
    var neLon = bounds ? bounds.getEast() : Infinity;
    function inBbox(lat, lon) {
      return lat >= swLat && lat <= neLat && lon >= swLon && lon <= neLon;
    }
    var seen = new Set();
    trains.forEach(function (train) {
      if (!train.jid || train.lat == null || train.lon == null) return;
      seen.add(train.jid);
      var existing = state.trains.get(train.jid);
      if (!inBbox(train.lat, train.lon) && state.selectedJid !== train.jid) {
        if (existing) {
          _cancelMarkerAnim(existing);
          existing.marker.remove();
          state.trains.delete(train.jid);
        }
        return;
      }
      if (existing) {
        var pos = existing.marker.getLatLng();
        if (pos.lat !== train.lat || pos.lng !== train.lon) {
          train._bearing = markers.calcBearing(pos.lat, pos.lng, train.lat, train.lon);
          markers.animateMarker(existing, [train.lat, train.lon]);
        } else {
          train._bearing = existing.data._bearing || null;
        }
        var oldClass = getDelayClass(existing.data.delay);
        if (oldClass !== getDelayClass(train.delay) || existing.data.line !== train.line) {
          existing.marker.setIcon(self.createIcon(train));
        }
        existing.data = train;
      } else {
        train._bearing = markers.calcInitialBearing(train);
        var marker = L.marker([train.lat, train.lon], {
          icon: self.createIcon(train),
          keyboard: true,
          alt: 'Zug ' + train.line,
        }).addTo(layer);
        marker.on('click', function () {
          state._userInteractionSeq++;
          var entry = state.trains.get(train.jid);
          if (entry) ui.selectJourney(entry.data);
        });
        state.trains.set(train.jid, { marker: marker, data: train });
      }
    });
    state.trains.forEach(function (entry, jid) {
      if (!seen.has(jid)) {
        _cancelMarkerAnim(entry);
        entry.marker.remove();
        state.trains.delete(jid);
      }
    });
  },

  clear: function () {
    state.trains.forEach(function (entry) {
      _cancelMarkerAnim(entry);
      if (entry.marker) entry.marker.remove();
    });
    state.trains.clear();
  },
};

export var stopsLayer = {
  minZoom: 14,
  _cacheBuiltAt: null,
  _dedupGrid: new Map(),
  _dedupCells: new Map(),

  init: function () {
    this._dedupGrid.clear();
    this._dedupCells.clear();
    state.stopLayer = L.layerGroup().addTo(state.map);
    var self = this;
    state.map.on('zoomend', function () {
      var zoom = state.map.getZoom();
      if (zoom >= self.minZoom) {
        state.stopLayer.addTo(state.map);
        var center = state.map.getCenter();
        var bounds = state.map.getBounds();
        var radius = Math.round(center.distanceTo(bounds.getNorthEast()));
        self.loadAll(center.lat, center.lng, Math.min(radius, 20000));
      } else {
        state.map.removeLayer(state.stopLayer);
      }
    });
    this.loadFromCache();
    // zoomend fires only on a zoom CHANGE, so a page loaded already below
    // minZoom would keep the cached stops (added to the on-map layer by
    // loadFromCache) visible. Sync the layer to the initial zoom once here,
    // mirroring the zoomend rule.
    if (state.map.getZoom() < this.minZoom) {
      state.map.removeLayer(state.stopLayer);
    }
  },

  loadFromCache: function () {
    stopsLayer._cacheBuiltAt = null;
    try {
      var raw = localStorage.getItem(STOPS_CACHE_KEY);
      if (!raw) return;
      var cached = JSON.parse(raw);
      if (Date.now() - cached.ts > STOPS_CACHE_TTL) {
        localStorage.removeItem(STOPS_CACHE_KEY);
        return;
      }
      stopsLayer._cacheBuiltAt = cached.builtAt || null;
      var stops = cached.stops || [];
      stops.forEach(function (stop) {
        if (state.allStops.has(stop.lid)) return;
        stopsLayer.addStopMarker(stop, true);
      });
    } catch (e) {}
  },

  saveToCache: function () {
    try {
      var stops = [];
      state.allStops.forEach(function (entry) {
        stops.push(entry.data);
      });
      localStorage.setItem(
        STOPS_CACHE_KEY,
        JSON.stringify({ ts: Date.now(), builtAt: stopsLayer._cacheBuiltAt, stops: stops }),
      );
    } catch (e) {}
  },

  _stopCell: function (lat, lon) {
    return (
      Math.floor(Number(lat) / STOP_DEDUP_CELL_DEG) +
      ',' +
      Math.floor(Number(lon) / STOP_DEDUP_CELL_DEG)
    );
  },

  _indexStop: function (lid, stop) {
    var key = this._stopCell(stop.lat, stop.lon);
    this._dedupCells.set(lid, key);
    var bucket = this._dedupGrid.get(key);
    if (!bucket) {
      bucket = [];
      this._dedupGrid.set(key, bucket);
    }
    bucket.push(lid);
  },

  _unindexStop: function (lid) {
    var key = this._dedupCells.get(lid);
    if (key === undefined) return;
    this._dedupCells.delete(lid);
    var bucket = this._dedupGrid.get(key);
    this._dedupGrid.set(
      key,
      bucket.filter(function (id) {
        return id !== lid;
      }),
    );
  },

  _findDuplicates: function (stop) {
    var cellLat = Math.floor(Number(stop.lat) / STOP_DEDUP_CELL_DEG);
    var cellLon = Math.floor(Number(stop.lon) / STOP_DEDUP_CELL_DEG);
    var out = [];
    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        var bucket = this._dedupGrid.get(cellLat + dy + ',' + (cellLon + dx));
        if (!bucket) continue;
        bucket.forEach(function (lid) {
          var entry = state.allStops.get(lid);
          if (entry && stopsAreDuplicates(stop, entry.data)) {
            out.push({ lid: lid, entry: entry });
          }
        });
      }
    }
    return out;
  },

  _addAlternate: function (target, stop) {
    if (!target || !stop || !stop.lid) return;
    if (!target.alternates) target.alternates = [];
    var source = String(stop.source || '');
    var exists = target.alternates.some(function (alt) {
      return alt.lid === stop.lid && String(alt.source || '') === source;
    });
    if (exists) return;
    var alt = {};
    Object.keys(stop).forEach(function (key) {
      if (key !== 'alternates' && key.charAt(0) !== '_') alt[key] = stop[key];
    });
    target.alternates.push(alt);
  },

  addStopMarker: function (stop, fromServerCache) {
    var existing = state.allStops.get(stop.lid);
    if (existing) {
      if (fromServerCache && !existing._serverCache) {
        existing._serverCache = true;
        existing.data = stop;
      }
      return false;
    }
    if (!providerAllows(stop.source)) return false;
    if (!modeAllows(stop)) return false;
    var dups = stopsLayer._findDuplicates(stop);
    if (dups.length) {
      if (!fromServerCache) {
        var targetData = dups[0].entry.data;
        if (targetData.board_source !== String(stop.source || '')) {
          stopsLayer._addAlternate(targetData, stop);
        }
        return false;
      }
      dups.forEach(function (dup) {
        if (!dup.entry._serverCache) {
          stopsLayer._removeCachedStop(dup.lid, dup.entry);
        }
      });
    }
    // Tooltip as a DOM node with textContent, NOT a string: Leaflet renders a
    // string tooltip via innerHTML, which would interpret HTML in the untrusted
    // HAFAS stop name / platform label (stored-XSS surface). A text node can't.
    var labelEl = document.createElement('span');
    labelEl.textContent = stop.name + stopPlatformSuffix(stop);
    var markerClass = 'stop-marker';
    if (stop.mode === 'rail') markerClass += ' stop-marker--rail';
    else if (stop.mode === 'sev') markerClass += ' stop-marker--sev';
    var m = L.circleMarker([stop.lat, stop.lon], {
      radius: 6,
      fillOpacity: 1,
      weight: 1.5,
      interactive: true,
      className: markerClass,
    });
    m.bindTooltip(labelEl, { className: 'stop-tooltip', direction: 'top', offset: [0, -6] });
    m.on('click', function () {
      state._userInteractionSeq++;
      ui.showStationBoard(stop);
    });
    m.addTo(state.stopLayer);
    state.allStops.set(stop.lid, {
      marker: m,
      data: stop,
      _serverCache: !!fromServerCache,
    });
    stopsLayer._indexStop(stop.lid, stop);
    return true;
  },

  _removeCachedStop: function (lid, entry) {
    if (entry.marker) entry.marker.remove();
    state.allStops.delete(lid);
    stopsLayer._unindexStop(lid);
  },

  _pruneMissingStops: function (lat, lon, radius, serverLids) {
    var removed = false;
    state.allStops.forEach(function (entry, lid) {
      // Only stops that came from the server stops cache are authoritative
      // snapshots and can disappear when the server rebuilds that cache.
      if (!entry._serverCache || serverLids.has(lid)) return;
      var stop = entry.data || {};
      if (stop.lat == null || stop.lon == null) return;
      var dlat = (stop.lat - lat) * 111000;
      var dlon = (stop.lon - lon) * 111000 * Math.cos((lat * Math.PI) / 180);
      if (Math.sqrt(dlat * dlat + dlon * dlon) > radius) return;
      stopsLayer._removeCachedStop(lid, entry);
      removed = true;
    });
    return removed;
  },

  _syncServerCacheVersion: function (builtAt) {
    if (!builtAt || builtAt === stopsLayer._cacheBuiltAt) return false;
    stopsLayer._cacheBuiltAt = builtAt;
    state.allStops.forEach(function (entry, lid) {
      if (!entry._serverCache) return;
      stopsLayer._removeCachedStop(lid, entry);
    });
    return true;
  },

  reloadForProviders: function () {
    if (!state.stopLayer) return;
    state.allStops.forEach(function (entry) {
      if (entry.marker) entry.marker.remove();
    });
    state.allStops.clear();
    this._dedupGrid.clear();
    this._dedupCells.clear();
    this._lastKey = null;
    this._lastFetch = 0;
    this.loadFromCache();
    if (state.map && state.map.getZoom() >= this.minZoom) {
      var center = state.map.getCenter();
      var bounds = state.map.getBounds();
      var radius = Math.round(center.distanceTo(bounds.getNorthEast()));
      this.loadAll(center.lat, center.lng, Math.min(radius, 20000));
    }
  },

  _removeStopsByMode: function (mode) {
    state.allStops.forEach(function (entry, lid) {
      if (entry.data && entry.data.mode === mode) {
        stopsLayer._removeCachedStop(lid, entry);
      }
    });
  },

  reloadForTrainMode: function (enabled) {
    if (!state.stopLayer) return;
    stopsLayer._removeStopsByMode('rail');
    if (enabled) {
      this._lastKey = null;
      this._lastFetch = 0;
      if (state.map && state.map.getZoom() >= this.minZoom) {
        var center = state.map.getCenter();
        var bounds = state.map.getBounds();
        var radius = Math.round(center.distanceTo(bounds.getNorthEast()));
        this.loadAll(center.lat, center.lng, Math.min(radius, 20000));
      }
    }
  },

  loadAll: function (lat, lon, radius) {
    if (state.map.getZoom() < this.minZoom) return;
    var now = Date.now();
    var key = Math.round(lat * 100) + ',' + Math.round(lon * 100) + ',' + radius;
    if (this._lastKey === key && this._lastFetch && now - this._lastFetch < 30000) return;
    this._lastFetch = now;
    this._lastKey = key;
    var r = radius || 5000;
    var enabledSources = settings._enabledSourceIds();
    var modes = state.trainsEnabled ? ['bus', 'sev', 'rail'] : ['bus', 'sev'];
    api
      .getStops(lat, lon, r, enabledSources, modes)
      .then(function (data) {
        var stops = data.stops || [];
        var versionChanged = stopsLayer._syncServerCacheVersion(data.builtAt);
        var serverLids = new Set();
        stops.forEach(function (stop) {
          serverLids.add(stop.lid);
        });
        var added = false;
        stops.forEach(function (stop) {
          if (stopsLayer.addStopMarker(stop, true)) added = true;
        });
        var removed = stopsLayer._pruneMissingStops(lat, lon, r, serverLids);
        if (added || removed || versionChanged) stopsLayer.saveToCache();
      })
      .catch(function () {});
  },

  update: function (vehicles) {
    var added = false;
    vehicles.forEach(function (v) {
      if (!v.stops) return;
      v.stops.forEach(function (s) {
        if (!s.lid || s.lat === 0 || s.lon === 0) return;
        if (state.allStops.has(s.lid)) return;
        if (!s.source) s.source = v.source;
        if (!providerAllows(s.source)) return;
        if (stopsLayer.addStopMarker(s)) added = true;
      });
    });
    if (added) stopsLayer.saveToCache();
  },

  updateTrainStops: function (trains) {
    if (!state.trainsEnabled) return;
    trains.forEach(function (train) {
      (train.stops || []).forEach(function (s) {
        if (!s.lid || s.lat === 0 || s.lon === 0) return;
        if (!s.source) s.source = train.source || 'trains';
        if (!s.mode) s.mode = 'rail';
        if (!providerAllows(s.source)) return;
        stopsLayer.addStopMarker(s);
      });
    });
  },
};

// === MARKERS MODULE ===
export var markers = {
  createIcon: function (vehicle) {
    var cls = getDelayClass(vehicle.delay);
    var rotation = vehicle._bearing;

    var div = document.createElement('div');
    div.className = 'bus-marker bus-marker--' + cls;
    div.setAttribute('role', 'button');
    div.setAttribute(
      'aria-label',
      t('aria_bus', {
        line: vehicle.line,
        dir: vehicle.direction,
        delay: getDelayText(vehicle.delay),
      }),
    );

    if (rotation !== null) {
      var arrow = document.createElement('span');
      arrow.className = 'bus-marker__arrow';
      arrow.style.transform = 'rotate(' + rotation + 'deg)';
      div.appendChild(arrow);
    }

    var lineSpan = document.createElement('span');
    lineSpan.className = 'bus-marker__line';
    lineSpan.textContent = vehicle.line;
    div.appendChild(lineSpan);

    return L.divIcon({
      html: div.outerHTML,
      className: 'bus-marker-wrapper',
      iconSize: [34, 34],
      iconAnchor: [17, 17],
    });
  },

  calcBearing: function (lat1, lon1, lat2, lon2) {
    var toRad = Math.PI / 180;
    var dLon = (lon2 - lon1) * toRad;
    var y = Math.sin(dLon) * Math.cos(lat2 * toRad);
    var x =
      Math.cos(lat1 * toRad) * Math.sin(lat2 * toRad) -
      Math.sin(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.cos(dLon);
    return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  },

  // Marker-Interpolationsdauer = erwartete Push-Kadenz des aktiven posMode, damit
  // die Animation ~bis zum nächsten SSE-Push läuft (glatt, kein Sprung). Kadenz ist
  // server-fix (tick.py). Unbekannter/undefinierter posMode → CALC (sicherer
  // Default); defensiv gegen ein noch nicht hydratisiertes settings.current.
  _animDurationMs: function () {
    return settings.current && settings.current.posMode === 'REPORT_ONLY'
      ? CONFIG.markerAnimMsGps
      : CONFIG.markerAnimMsCalc;
  },

  animateMarker: function (entry, targetLatLng) {
    if (
      !settings.current ||
      !settings.current.interpolation ||
      !state.map ||
      state.map.getZoom() < CONFIG.zoomThresholdNoAnimation
    ) {
      entry.marker.setLatLng(targetLatLng);
      return;
    }

    var current = entry.marker.getLatLng();
    var dx = targetLatLng[1] - current.lng;
    var dy = targetLatLng[0] - current.lat;
    var dist = Math.sqrt(dx * dx + dy * dy);

    if (dist < 0.00005) return;

    if (entry._animFrame) cancelAnimationFrame(entry._animFrame);
    var start = current;
    var startTime = performance.now();
    var duration = markers._animDurationMs();

    function step(now) {
      var prog = Math.min((now - startTime) / duration, 1);
      var lat = start.lat + (targetLatLng[0] - start.lat) * prog;
      var lng = start.lng + (targetLatLng[1] - start.lng) * prog;
      entry.marker.setLatLng([lat, lng]);
      if (prog < 1) {
        entry._animFrame = requestAnimationFrame(step);
      }
    }
    entry._animFrame = requestAnimationFrame(step);
  },

  calcInitialBearing: function (vehicle) {
    if (!vehicle.stops || vehicle.stops.length < 2) return null;
    var first = null,
      second = null;
    for (var i = 0; i < vehicle.stops.length; i++) {
      var s = vehicle.stops[i];
      if (s.lat && s.lon && s.lat !== 0 && s.lon !== 0) {
        if (!first) {
          first = s;
        } else if (s.lat !== first.lat || s.lon !== first.lon) {
          second = s;
          break;
        }
      }
    }
    if (first && second) {
      return this.calcBearing(first.lat, first.lon, second.lat, second.lon);
    }
    return null;
  },

  updateAll: function (vehicles) {
    // `vehicles` here is the FULL server payload (the SSE handler returns
    // the HAFAS ring, which extends past the four-corner viewport). We
    // bbox-filter inside this function rather than upstream so we can
    // distinguish two different "missing from rendered set" cases:
    //
    //   (a) Vehicle still in the server's ring but its new position fell
    //       outside the current map.getBounds() — user-visible: the bus
    //       just drove off-screen. Remove the marker immediately. There's
    //       nothing to "wait for" because the server keeps confirming the
    //       vehicle exists, we just don't want it on this user's map.
    //
    //   (b) Vehicle not in the server's payload at all — the journey
    //       ended, HAFAS dropped it, the bus left the ring entirely.
    //       Apply the missedCycles grace so a one-frame drop-out doesn't
    //       blink the marker; remove after graceperiodCycles ticks.
    //
    // The previous shape (client-side bbox filter UPSTREAM of updateAll)
    // collapsed case (a) into case (b), leaving the marker frozen at its
    // last visible position for a full grace window — that's the
    // "buses stuck on the map when they drive out of the viewport" bug.
    var bounds = state.map ? state.map.getBounds() : null;
    var swLat = bounds ? bounds.getSouth() : -Infinity;
    var neLat = bounds ? bounds.getNorth() : Infinity;
    var swLon = bounds ? bounds.getWest() : -Infinity;
    var neLon = bounds ? bounds.getEast() : Infinity;
    function inBbox(lat, lon) {
      return lat >= swLat && lat <= neLat && lon >= swLon && lon <= neLon;
    }

    var inServerRing = new Set();
    var visibleCount = 0;

    vehicles.forEach(function (v) {
      // A journey that ended while selected must not be resurrected from a
      // still-interpolated payload (CALC keeps the bus in the ring past its
      // real end). showJourneyEnded removed its marker and set state._endedJid;
      // skip it here so updateAll doesn't re-create the marker.
      if (v.jid === state._endedJid) return;
      inServerRing.add(v.jid);
      var existing = state.vehicles.get(v.jid);
      var visible = inBbox(v.lat, v.lon);

      if (!visible) {
        // Case (a). Remove the marker now (unless this is the selected
        // journey — we keep that one rendered even off-bbox so the user
        // can still see "their" bus).
        if (existing && state.selectedJid !== v.jid) {
          existing.marker.remove();
          state.vehicles.delete(v.jid);
        } else if (existing && state.selectedJid === v.jid) {
          // The FOLLOWED bus drove off-bbox but is still in the server ring:
          // keep its position current (from the ring payload) so the follow-pan
          // can chase it OUT of the viewport. Without this the selected marker
          // froze at its last in-bbox position, followDist stayed ~0, and the
          // map stopped following once the bus left the screen. setLatLng (no
          // animation) is fine — the marker is off-screen; the follow-pan pans
          // the map to it.
          var offLat = v.lat,
            offLon = v.lon;
          var offCur = existing.marker.getLatLng();
          if (offCur.lat !== offLat || offCur.lng !== offLon) {
            v._bearing = markers.calcBearing(offCur.lat, offCur.lng, offLat, offLon);
            existing.marker.setLatLng([offLat, offLon]);
          } else {
            v._bearing = existing.data._bearing || null;
          }
          existing.data = v;
          existing.missedCycles = 0;
        }
        return;
      }

      visibleCount++;

      if (existing) {
        var currentPos = existing.marker.getLatLng();
        var newLat = v.lat;
        var newLon = v.lon;

        if (currentPos.lat !== newLat || currentPos.lng !== newLon) {
          v._bearing = markers.calcBearing(currentPos.lat, currentPos.lng, newLat, newLon);
          markers.animateMarker(existing, [newLat, newLon]);
        } else {
          v._bearing = existing.data._bearing || null;
        }
        var oldCls = getDelayClass(existing.data.delay);
        var newCls = getDelayClass(v.delay);
        if (
          oldCls !== newCls ||
          existing.data.line !== v.line ||
          existing.data._bearing !== v._bearing
        ) {
          existing.marker.setIcon(markers.createIcon(v));
        }
        existing.data = v;
        existing.missedCycles = 0;
      } else {
        v._bearing = markers.calcInitialBearing(v);
        var marker = L.marker([v.lat, v.lon], {
          icon: markers.createIcon(v),
          keyboard: true,
          alt: 'Bus ' + v.line,
        }).addTo(state.map);

        marker.on('click', function () {
          state._userInteractionSeq++;
          var entry = state.vehicles.get(v.jid);
          if (entry) ui.selectJourney(entry.data);
        });

        state.vehicles.set(v.jid, { marker: marker, data: v, missedCycles: 0 });
      }
    });

    state.vehicles.forEach(function (entry, jid) {
      if (!inServerRing.has(jid)) {
        // Case (b): vehicle not in this server payload. Two sub-cases:
        //
        //   (b1) Marker's last known position is OUTSIDE the visible
        //        bbox. The bus already drove off-screen and the server
        //        has now dropped it from the ring entirely. Removing
        //        immediately is the user-visible-correct call —
        //        keeping the missedCycles grace here was the residual
        //        "frozen marker for several ticks" report after v1.0.26:
        //        the v1.0.26 fix only caught the case where a fresh
        //        position landed off-bbox, but a bus leaving the ring
        //        outright (no fresh position at all) still fell back
        //        to the grace path.
        //
        //   (b2) Last known position is INSIDE the bbox. The vehicle
        //        was just there and is suddenly missing without an
        //        off-screen explanation — keep the grace so a single
        //        dropped frame doesn't blink the marker.
        var lastLat = entry.data ? entry.data.lat : null;
        var lastLon = entry.data ? entry.data.lon : null;
        var lastVisible = lastLat != null && lastLon != null ? inBbox(lastLat, lastLon) : false;
        if (!lastVisible && state.selectedJid !== jid) {
          // (b1) — drop now.
          entry.marker.remove();
          state.vehicles.delete(jid);
          return;
        }
        // (b2) — grace.
        entry.missedCycles++;
        if (entry.missedCycles >= CONFIG.graceperiodCycles) {
          if (state.selectedJid === jid) {
            return;
          }
          entry.marker.remove();
          state.vehicles.delete(jid);
        }
      }
    });

    // Expose so the status counter can show the actually-visible count
    // without re-filtering the array upstream.
    markers._lastVisibleCount = visibleCount;
  },

  // Remove ALL bus markers immediately (posMode switch): cancel each entry's
  // in-flight interpolation RAF, drop its Leaflet marker, then empty the store.
  // state.vehicles holds only bus markers (stops live in stopsLayer), so this is
  // inherently scoped to buses. The next SSE push (server-poked on the posMode
  // POST, so ~≤1s) repopulates only the buses valid for the new mode via
  // updateAll's create branch. Callers deselect any selected bus first, so
  // there is no highlight/follow state to preserve here.
  clearVehicles: function () {
    state.vehicles.forEach(function (entry) {
      if (entry._animFrame) {
        cancelAnimationFrame(entry._animFrame);
        entry._animFrame = null;
      }
      if (entry.marker) entry.marker.remove();
    });
    state.vehicles.clear();
  },

  highlightSelected: function (jid) {
    state.vehicles.forEach(function (entry, id) {
      var el = entry.marker.getElement();
      if (!el) return;
      var inner = el.querySelector('.bus-marker');
      if (inner) {
        if (id === jid) inner.classList.add('bus-marker--selected');
        else inner.classList.remove('bus-marker--selected');
      }
    });
  },
};
