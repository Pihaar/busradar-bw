/**
 * Tests for the stopsLayer module: init (zoomend show/hide + loadFromCache),
 * localStorage cache load/save (fresh / stale / malformed), addStopMarker
 * (dedupe, tooltip label with/without platform, click → showStationBoard),
 * loadAll (zoom gate, dedupe key throttle, api resolve/reject), and
 * update(vehicles) (stop harvesting + skip rules).
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';

const savedL = globalThis.L;

function makeLayerMock() {
  return {
    addTo: vi.fn(function () {
      return this;
    }),
  };
}

function makeCircleMarkerMock() {
  const m = {
    _clickCbs: [],
    bindTooltip: vi.fn(function () {
      return m;
    }),
    on: vi.fn(function (evt, cb) {
      if (evt === 'click') m._clickCbs.push(cb);
      return m;
    }),
    addTo: vi.fn(function () {
      return m;
    }),
    remove: vi.fn(),
  };
  return m;
}

globalThis.L = {
  layerGroup: vi.fn(() => makeLayerMock()),
  circleMarker: vi.fn(() => makeCircleMarkerMock()),
  marker: vi.fn(() => ({
    addTo: vi.fn(function () {
      return this;
    }),
  })),
  divIcon: vi.fn(() => ({})),
  latLng: (lat, lon) => ({ lat, lng: lon }),
};

const getStops = vi.fn();
vi.mock('../../static/api.js', () => ({
  trackedFetch: (...a) => window.fetch(...a),
  api: { subscribeBoard: () => Promise.resolve({}), getStops: (...a) => getStops(...a) },
}));
vi.mock('../../static/ui.js', () => ({ ui: { showStationBoard: vi.fn() } }));

const { stopsLayer, providerAllows } = await import('../../static/map.js');
const { state, settings, stopsAreDuplicates } = await import('../../static/state.js');
const { ui } = await import('../../static/ui.js');

const CACHE_KEY = 'busradar_stops_v4';

function makeMapMock(zoom) {
  const handlers = {};
  return {
    _handlers: handlers,
    getZoom: vi.fn(() => zoom),
    getCenter: vi.fn(() => ({ lat: 49.34, lng: 8.66, distanceTo: () => 1000 })),
    getBounds: vi.fn(() => ({ getNorthEast: () => ({ lat: 49.4, lng: 8.7 }) })),
    on: vi.fn((evt, cb) => {
      (handlers[evt] = handlers[evt] || []).push(cb);
    }),
    addLayer: vi.fn(),
    removeLayer: vi.fn(),
    hasLayer: vi.fn(() => false),
  };
}

beforeEach(() => {
  state.allStops = new Map();
  state.map = makeMapMock(15);
  state.stopLayer = null;
  settings.current = { lang: 'de', disabledProviders: [] };
  settings.providers = [];
  state.trainsEnabled = false;
  localStorage.clear();
  getStops.mockReset();
  ui.showStationBoard.mockClear();
  L.circleMarker.mockClear();
  L.layerGroup.mockClear();
  // Reset throttle memo left over between tests
  stopsLayer._lastKey = undefined;
  stopsLayer._lastFetch = undefined;
  stopsLayer._cacheBuiltAt = null;
  stopsLayer._dedupGrid = new Map();
  stopsLayer._dedupCells = new Map();
});

afterEach(() => {
  vi.useRealTimers();
  state.map = null;
});

afterAll(() => {
  globalThis.L = savedL;
});

describe('stopsLayer.addStopMarker', () => {
  beforeEach(() => {
    state.stopLayer = makeLayerMock();
  });

  it('adds a circleMarker, binds a platform-suffixed tooltip, and tracks it', () => {
    stopsLayer.addStopMarker({ lid: 'x1', name: 'Rathaus', lat: 49.34, lon: 8.66, platform: '2' });
    expect(L.circleMarker).toHaveBeenCalledOnce();
    const m = L.circleMarker.mock.results[0].value;
    // Tooltip is a DOM node (textContent), not a string — XSS-safe.
    const tip = m.bindTooltip.mock.calls[0][0];
    expect(tip).toBeInstanceOf(HTMLElement);
    expect(tip.textContent).toBe('Rathaus (Steig 2)');
    expect(state.allStops.has('x1')).toBe(true);
  });

  it('binds a plain tooltip without platform suffix', () => {
    stopsLayer.addStopMarker({ lid: 'x2', name: 'Bahnhof', lat: 49.34, lon: 8.66 });
    const m = L.circleMarker.mock.results[0].value;
    const tip = m.bindTooltip.mock.calls[0][0];
    expect(tip).toBeInstanceOf(HTMLElement);
    expect(tip.textContent).toBe('Bahnhof');
  });

  it('renders a malicious HAFAS stop name as text, not HTML (XSS-safe tooltip)', () => {
    stopsLayer.addStopMarker({
      lid: 'x3',
      name: '<img src=x onerror=alert(1)>',
      lat: 49.3,
      lon: 8.6,
    });
    const m = L.circleMarker.mock.results[0].value;
    const tip = m.bindTooltip.mock.calls[0][0];
    expect(tip.querySelector('img')).toBeNull(); // no HTML parsed
    expect(tip.textContent).toBe('<img src=x onerror=alert(1)>');
  });

  it('does not add a duplicate marker for an already-tracked stop', () => {
    state.allStops.set('dup', { marker: {}, data: {} });
    stopsLayer.addStopMarker({ lid: 'dup', name: 'X', lat: 49, lon: 8 });
    expect(L.circleMarker).not.toHaveBeenCalled();
  });

  it('click on a stop marker bumps the interaction seq and opens the station board', () => {
    state._userInteractionSeq = 0;
    const stop = { lid: 'c1', name: 'Halt', lat: 49.34, lon: 8.66 };
    stopsLayer.addStopMarker(stop);
    const m = L.circleMarker.mock.results[0].value;
    m._clickCbs[0]();
    expect(state._userInteractionSeq).toBe(1);
    expect(ui.showStationBoard).toHaveBeenCalledWith(stop);
  });

  it('keeps same-source directional stops but drops a cross-source duplicate', () => {
    stopsLayer.addStopMarker({
      lid: '4407122',
      name: 'Walldorf(Baden) Rennbahnstraße',
      lat: 49.30641,
      lon: 8.64213,
      source: 'bw',
    });
    stopsLayer.addStopMarker({
      lid: '4427122',
      name: 'Walldorf(Baden) Rennbahnstraße',
      lat: 49.30632,
      lon: 8.64211,
      source: 'bw',
    });
    stopsLayer.addStopMarker({
      lid: '9304037',
      name: 'Walldorf, Rennbahnstraße',
      lat: 49.30637,
      lon: 8.64204,
      source: 'rmv',
    });
    expect(L.circleMarker).toHaveBeenCalledTimes(2);
    expect(state.allStops.has('4407122')).toBe(true);
    expect(state.allStops.has('4427122')).toBe(true);
    expect(state.allStops.has('9304037')).toBe(false);
  });

  it('lets an authoritative server stop replace a non-server duplicate', () => {
    stopsLayer.addStopMarker({
      lid: 'rmv-veh',
      name: 'Sandhausen, Waldstraße',
      lat: 49.341008,
      lon: 8.648459,
      source: 'rmv',
    });
    const oldEntry = state.allStops.get('rmv-veh');
    stopsLayer.addStopMarker(
      {
        lid: 'bw-server',
        name: 'Sandhausen Waldstraße',
        lat: 49.341035,
        lon: 8.64836,
        source: 'bw',
      },
      true,
    );
    expect(oldEntry.marker.remove).toHaveBeenCalledOnce();
    expect(state.allStops.has('rmv-veh')).toBe(false);
    expect(state.allStops.has('bw-server')).toBe(true);
  });

  it('keeps an existing server-cache duplicate until pruning removes it', () => {
    stopsLayer.addStopMarker(
      {
        lid: 'old-rmv',
        name: 'Sandhausen, Waldstraße',
        lat: 49.341008,
        lon: 8.648459,
        source: 'rmv',
      },
      true,
    );
    stopsLayer.addStopMarker(
      {
        lid: 'bw-server',
        name: 'Sandhausen Waldstraße',
        lat: 49.341035,
        lon: 8.64836,
        source: 'bw',
      },
      true,
    );
    expect(state.allStops.has('old-rmv')).toBe(true);
    expect(state.allStops.has('bw-server')).toBe(true);
  });

  it('tolerates a stale dedup-grid entry whose stop is gone', () => {
    stopsLayer.addStopMarker({
      lid: 'gone',
      name: 'Sandhausen, Waldstraße',
      lat: 49.341008,
      lon: 8.648459,
      source: 'rmv',
    });
    state.allStops.delete('gone');
    const added = stopsLayer.addStopMarker({
      lid: 'bw-new',
      name: 'Sandhausen Waldstraße',
      lat: 49.341035,
      lon: 8.64836,
      source: 'bw',
    });
    expect(added).toBe(true);
    expect(state.allStops.has('bw-new')).toBe(true);
  });

  it('upgrades an existing vehicle stop to server-cache on loadAll', async () => {
    stopsLayer.addStopMarker({
      lid: 'same-lid',
      name: 'Halt',
      lat: 49.34,
      lon: 8.66,
      source: 'bw',
    });
    expect(state.allStops.get('same-lid')._serverCache).toBe(false);
    getStops.mockResolvedValue({
      stops: [{ lid: 'same-lid', name: 'Halt', lat: 49.34, lon: 8.66, source: 'bw' }],
    });
    stopsLayer.loadAll(49.34, 8.66, 5000);
    await vi.waitFor(() => expect(state.allStops.get('same-lid')._serverCache).toBe(true));
  });

  it('renders rail stops with Gleis label and rail class only when trains are enabled', () => {
    const rail = {
      lid: 'rail1',
      name: 'Heidelberg Hauptbahnhof',
      lat: 49.34,
      lon: 8.66,
      mode: 'rail',
      platform: '5',
      source: 'bw',
    };
    state.trainsEnabled = false;
    expect(stopsLayer.addStopMarker(rail)).toBe(false);
    expect(L.circleMarker).not.toHaveBeenCalled();
    state.trainsEnabled = true;
    expect(stopsLayer.addStopMarker(rail)).toBe(true);
    const m = L.circleMarker.mock.results[0].value;
    expect(L.circleMarker.mock.calls[0][1].className).toContain('stop-marker--rail');
    expect(m.bindTooltip.mock.calls[0][0].textContent).toBe('Heidelberg Hauptbahnhof (Gleis 5)');
  });

  it('renders SEV stops with sev marker class', () => {
    stopsLayer.addStopMarker({
      lid: 'sev1',
      name: 'Bahnhof',
      lat: 49.34,
      lon: 8.66,
      mode: 'sev',
      platform: '1',
      source: 'bw',
    });
    expect(L.circleMarker.mock.calls[0][1].className).toContain('stop-marker--sev');
  });

  it('attaches a non-server duplicate as an alternate instead of a marker', () => {
    stopsLayer.addStopMarker({
      lid: 'bw1',
      name: 'Sandhausen Waldstraße',
      lat: 49.341035,
      lon: 8.64836,
      source: 'bw',
    });
    const rmv = {
      lid: 'rmv1',
      name: 'Sandhausen, Waldstraße',
      lat: 49.341008,
      lon: 8.648459,
      source: 'rmv',
      alternates: ['x'],
      _internal: true,
    };
    expect(stopsLayer.addStopMarker(rmv)).toBe(false);
    expect(stopsLayer.addStopMarker(rmv)).toBe(false);
    expect(
      stopsLayer.addStopMarker({
        lid: 'unsourced',
        name: 'Sandhausen, Waldstraße',
        lat: 49.341008,
        lon: 8.648459,
      }),
    ).toBe(false);
    expect(L.circleMarker).toHaveBeenCalledTimes(1);
    const alts = state.allStops.get('bw1').data.alternates;
    expect(alts).toHaveLength(2);
    expect(alts[0].lid).toBe('rmv1');
    expect(alts[1].source).toBeUndefined();
    expect('alternates' in alts[0]).toBe(false);
    expect('_internal' in alts[0]).toBe(false);
  });

  it('does not duplicate an alternate whose source already serves the board', () => {
    state.trainsEnabled = true;
    stopsLayer.addStopMarker({
      lid: 'rail-cache',
      name: 'Heidelberg Hauptbahnhof',
      lat: 49.4038,
      lon: 8.6747,
      source: 'bw',
      mode: 'rail',
      parent_id: 'de:08221:1160',
      platform_id: '4:5',
      board_source: 'trains',
    });
    const dynamic = {
      lid: 'rail-live',
      name: 'Heidelberg Hauptbahnhof',
      lat: 49.4038,
      lon: 8.6747,
      source: 'trains',
      mode: 'rail',
      parent_id: 'de:08221:1160',
      platform_id: '4:5',
      board_source: 'trains',
    };
    expect(stopsLayer.addStopMarker(dynamic)).toBe(false);
    expect(state.allStops.get('rail-cache').data.alternates).toBeUndefined();
  });

  it('_addAlternate guards invalid input and existing entries', () => {
    stopsLayer._addAlternate(null, { lid: 'a' });
    stopsLayer._addAlternate({}, null);
    stopsLayer._addAlternate({}, { name: 'no-lid' });
    const target = { alternates: [{ lid: 'dup', source: 'rmv' }] };
    stopsLayer._addAlternate(target, { lid: 'dup', source: 'rmv' });
    expect(target.alternates).toHaveLength(1);
    const target2 = { alternates: [{ lid: 'other' }, { lid: 'new' }] };
    stopsLayer._addAlternate(target2, { lid: 'new' });
    expect(target2.alternates).toHaveLength(2);
    const target3 = { alternates: [{ lid: 'new' }] };
    stopsLayer._addAlternate(target3, { lid: 'new', source: 'rmv' });
    expect(target3.alternates).toHaveLength(2);
  });
});

describe('stopsAreDuplicates', () => {
  const base = { source: 'bw', name: 'Sandhausen Waldstraße', lat: 49.341035, lon: 8.64836 };

  it('never treats same-source or untagged stops as duplicates', () => {
    expect(stopsAreDuplicates(base, { ...base, source: 'bw' })).toBe(false);
    expect(stopsAreDuplicates({ lat: 49, lon: 8 }, { lat: 49, lon: 8 })).toBe(false);
  });

  it('dedupes different sources within 15 m and far apart never', () => {
    expect(
      stopsAreDuplicates(base, {
        source: 'rmv',
        name: 'Sandhausen, Waldstraße',
        lat: 49.341008,
        lon: 8.648459,
      }),
    ).toBe(true);
    expect(
      stopsAreDuplicates(base, {
        source: 'rmv',
        name: 'Andere Straße',
        lat: 49.35,
        lon: 8.66,
      }),
    ).toBe(false);
  });

  it('matches names between 15 m and 75 m', () => {
    expect(
      stopsAreDuplicates(base, {
        source: 'rmv',
        name: 'Sandhausen, Waldstraße',
        lat: 49.3412,
        lon: 8.64836,
      }),
    ).toBe(true);
    expect(
      stopsAreDuplicates(base, {
        source: 'rmv',
        name: 'Sandhausen, Hauptstraße',
        lat: 49.3412,
        lon: 8.64836,
      }),
    ).toBe(false);
  });

  it('normalizes platform tokens, suffixes, subsets and long-name similarity', () => {
    const near = (a, b) =>
      stopsAreDuplicates(
        { source: 'bw', name: a, lat: 49.34, lon: 8.64 },
        { source: 'rmv', name: b, lat: 49.3402, lon: 8.64 },
      );
    expect(near('Steig A Rathaus', 'Rathaus')).toBe(true);
    expect(near('Sandhausen', 'Sandhausen Waldstraße')).toBe(true);
    expect(near('Sandhausen Waldstraße', 'Sandhausen')).toBe(true);
    expect(
      near('eins zwei drei vier fünf sechs sieben', 'eins zwei drei vier fünf sechs acht'),
    ).toBe(true);
    expect(near('Rathaus Sandhausen', 'Rathaus Heidelberg')).toBe(false);
    expect(near('', 'Rathaus')).toBe(false);
    expect(near('Rathaus', '')).toBe(false);
    expect(near('Bus Bahnhof', 'Bahnhof')).toBe(true);
    expect(near('Heidelberg Hauptbahnhof', 'Heidelberg Bahnhof')).toBe(true);
    expect(near('Heidelberg Hbf', 'Heidelberg Bahnhof')).toBe(true);
    expect(near('Bf', '')).toBe(false);
  });

  it('treats missing or invalid coordinates as not duplicates', () => {
    expect(stopsAreDuplicates(base, { source: 'rmv', name: base.name, lon: 8.64836 })).toBe(false);
    expect(stopsAreDuplicates({ source: 'rmv', name: base.name, lat: 49 }, base)).toBe(false);
  });

  it('uses DHID parent, platform and mode before falling back to geometry', () => {
    const a = {
      source: 'bw',
      mode: 'rail',
      parent_id: 'de:08221:1160',
      platform_id: '4:5',
      name: 'Heidelberg Hauptbahnhof',
      lat: 49.4038,
      lon: 8.6747,
    };
    expect(stopsAreDuplicates({ ...a, platform_id: '' }, { ...a, source: 'trains' })).toBe(true);
    expect(
      stopsAreDuplicates(a, {
        source: 'trains',
        mode: 'rail',
        parent_id: 'de:08221:1160',
        platform_id: '4:5',
        name: 'Other name',
        lat: 49.9,
        lon: 8.9,
      }),
    ).toBe(true);
    expect(
      stopsAreDuplicates(a, {
        source: 'trains',
        mode: 'rail',
        parent_id: 'de:08221:1160',
        platform_id: '4:6',
        name: 'Heidelberg Hauptbahnhof',
        lat: 49.4038,
        lon: 8.6747,
      }),
    ).toBe(false);
    expect(
      stopsAreDuplicates(a, {
        source: 'trains',
        mode: 'rail',
        parent_id: 'de:08221:9999',
        platform_id: '4:5',
        name: 'Heidelberg Hauptbahnhof',
        lat: 49.4038,
        lon: 8.6747,
      }),
    ).toBe(false);
    expect(
      stopsAreDuplicates(a, {
        source: 'rmv',
        mode: 'rail',
        parent_id: 'de:08221:1160',
        name: 'Heidelberg Hauptbahnhof',
        lat: 49.9,
        lon: 8.9,
      }),
    ).toBe(true);
    expect(
      stopsAreDuplicates(a, {
        source: 'rmv',
        mode: 'bus',
        name: 'Heidelberg Hauptbahnhof',
        lat: 49.4038,
        lon: 8.6747,
      }),
    ).toBe(false);
  });
});

describe('provider filter', () => {
  it('providerAllows keeps untagged sources and filters disabled ids', () => {
    expect(providerAllows(undefined)).toBe(true);
    settings.providers = [
      { id: 'bw', label: 'BW' },
      { id: 'rmv', label: 'RMV' },
    ];
    settings.current.disabledProviders = ['rmv'];
    expect(providerAllows('bw')).toBe(true);
    expect(providerAllows('rmv')).toBe(false);
  });

  it('addStopMarker skips a disabled provider', () => {
    state.stopLayer = makeLayerMock();
    settings.providers = [
      { id: 'bw', label: 'BW' },
      { id: 'rmv', label: 'RMV' },
    ];
    settings.current.disabledProviders = ['rmv'];
    stopsLayer.addStopMarker({
      lid: 'r1',
      name: 'RMV Stop',
      lat: 49.34,
      lon: 8.66,
      source: 'rmv',
    });
    expect(L.circleMarker).not.toHaveBeenCalled();
    stopsLayer.addStopMarker({
      lid: 'b1',
      name: 'BW Stop',
      lat: 49.34,
      lon: 8.66,
      source: 'bw',
    });
    expect(L.circleMarker).toHaveBeenCalledOnce();
  });

  it('update drops harvested stops from a disabled provider', () => {
    settings.providers = [
      { id: 'bw', label: 'BW' },
      { id: 'rmv', label: 'RMV' },
    ];
    settings.current.disabledProviders = ['rmv'];
    stopsLayer.update([
      {
        source: 'rmv',
        stops: [{ lid: 'r1', name: 'RMV', lat: 49.34, lon: 8.66 }],
      },
      {
        source: 'bw',
        stops: [{ lid: 'b1', name: 'BW', lat: 49.34, lon: 8.66 }],
      },
    ]);
    expect(L.circleMarker).toHaveBeenCalledOnce();
    expect(state.allStops.has('r1')).toBe(false);
    expect(state.allStops.has('b1')).toBe(true);
  });

  it('update drops a harvested stop that duplicates another source', () => {
    state.stopLayer = makeLayerMock();
    stopsLayer.addStopMarker({
      lid: 'bw1',
      name: 'Sandhausen Waldstraße',
      lat: 49.341035,
      lon: 8.64836,
      source: 'bw',
    });
    const saveSpy = vi.spyOn(stopsLayer, 'saveToCache');
    stopsLayer.update([
      {
        source: 'rmv',
        stops: [
          {
            lid: 'rmv1',
            name: 'Sandhausen, Waldstraße',
            lat: 49.341008,
            lon: 8.648459,
            source: 'rmv',
          },
        ],
      },
    ]);
    expect(L.circleMarker).toHaveBeenCalledOnce();
    expect(state.allStops.has('rmv1')).toBe(false);
    expect(saveSpy).not.toHaveBeenCalled();
    saveSpy.mockRestore();
  });

  it('reloadForProviders clears and reloads stops for the current zoom', () => {
    state.stopLayer = makeLayerMock();
    const remove = vi.fn();
    state.allStops.set('s1', { marker: { remove }, data: { lid: 's1' } });
    state.allStops.set('s2', { data: { lid: 's2' } });
    const cacheSpy = vi.spyOn(stopsLayer, 'loadFromCache').mockImplementation(() => {});
    const loadSpy = vi.spyOn(stopsLayer, 'loadAll').mockImplementation(() => {});
    stopsLayer.reloadForProviders();
    expect(remove).toHaveBeenCalledOnce();
    expect(state.allStops.size).toBe(0);
    expect(cacheSpy).toHaveBeenCalledOnce();
    expect(loadSpy).toHaveBeenCalledOnce();

    cacheSpy.mockClear();
    loadSpy.mockClear();
    state.stopLayer = null;
    stopsLayer.reloadForProviders();
    expect(cacheSpy).not.toHaveBeenCalled();
    cacheSpy.mockRestore();
    loadSpy.mockRestore();
  });

  it('reloadForProviders skips the HAFAS reload when zoomed out', () => {
    state.stopLayer = makeLayerMock();
    state.map = makeMapMock(13);
    const cacheSpy = vi.spyOn(stopsLayer, 'loadFromCache').mockImplementation(() => {});
    const loadSpy = vi.spyOn(stopsLayer, 'loadAll').mockImplementation(() => {});
    stopsLayer.reloadForProviders();
    expect(cacheSpy).toHaveBeenCalledOnce();
    expect(loadSpy).not.toHaveBeenCalled();
    cacheSpy.mockRestore();
    loadSpy.mockRestore();
  });
});

describe('stopsLayer.loadFromCache', () => {
  it('does nothing when the cache is empty', () => {
    stopsLayer.loadFromCache();
    expect(L.circleMarker).not.toHaveBeenCalled();
  });

  it('adds cached stops that are not already tracked', () => {
    localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({
        ts: Date.now(),
        stops: [
          { lid: 'a', name: 'A', lat: 49.34, lon: 8.66 },
          { lid: 'b', name: 'B', lat: 49.35, lon: 8.67 },
        ],
      }),
    );
    state.stopLayer = makeLayerMock();
    stopsLayer.loadFromCache();
    expect(L.circleMarker).toHaveBeenCalledTimes(2);
  });

  it('skips cached stops already present in state.allStops', () => {
    state.allStops.set('a', { marker: {}, data: {} });
    localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({ ts: Date.now(), stops: [{ lid: 'a', name: 'A', lat: 49, lon: 8 }] }),
    );
    state.stopLayer = makeLayerMock();
    stopsLayer.loadFromCache();
    expect(L.circleMarker).not.toHaveBeenCalled();
  });

  it('evicts and ignores an expired cache entry', () => {
    localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({ ts: Date.now() - 25 * 60 * 60 * 1000, stops: [{ lid: 'a', name: 'A' }] }),
    );
    stopsLayer.loadFromCache();
    expect(localStorage.getItem(CACHE_KEY)).toBeNull();
    expect(L.circleMarker).not.toHaveBeenCalled();
  });

  it('tolerates malformed JSON (catch → no throw, no markers)', () => {
    localStorage.setItem(CACHE_KEY, '{not json');
    expect(() => stopsLayer.loadFromCache()).not.toThrow();
    expect(L.circleMarker).not.toHaveBeenCalled();
  });

  it('handles a cache object missing the stops array (defaults to empty)', () => {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ ts: Date.now() }));
    state.stopLayer = makeLayerMock();
    expect(() => stopsLayer.loadFromCache()).not.toThrow();
    expect(L.circleMarker).not.toHaveBeenCalled();
  });
});

describe('stopsLayer.saveToCache', () => {
  it('serialises all tracked stops into localStorage', () => {
    state.allStops.set('a', { marker: {}, data: { lid: 'a', name: 'A' } });
    state.allStops.set('b', { marker: {}, data: { lid: 'b', name: 'B' } });
    stopsLayer.saveToCache();
    const raw = JSON.parse(localStorage.getItem(CACHE_KEY));
    expect(raw.stops).toHaveLength(2);
    expect(raw.stops.map((s) => s.lid).sort()).toEqual(['a', 'b']);
  });

  it('swallows a localStorage write failure (quota / disabled)', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceeded');
    });
    state.allStops.set('a', { marker: {}, data: { lid: 'a' } });
    expect(() => stopsLayer.saveToCache()).not.toThrow();
    spy.mockRestore();
  });
});

describe('stopsLayer.init', () => {
  it('creates the layer group, wires zoomend, and loads the cache', () => {
    localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({ ts: Date.now(), stops: [{ lid: 'a', name: 'A', lat: 49, lon: 8 }] }),
    );
    stopsLayer.init();
    expect(L.layerGroup).toHaveBeenCalledOnce();
    expect(state.map.on).toHaveBeenCalledWith('zoomend', expect.any(Function));
    // loadFromCache ran during init
    expect(L.circleMarker).toHaveBeenCalledTimes(1);
  });

  it('on zoomend ≥ minZoom shows the layer and loads stops in range', () => {
    getStops.mockResolvedValue({ stops: [] });
    stopsLayer.init();
    const zoomend = state.map._handlers.zoomend[0];
    state.map.getZoom.mockReturnValue(16);
    zoomend();
    expect(state.stopLayer.addTo).toHaveBeenCalled();
    expect(getStops).toHaveBeenCalled();
  });

  it('on zoomend < minZoom removes the layer', () => {
    stopsLayer.init();
    const zoomend = state.map._handlers.zoomend[0];
    state.map.getZoom.mockReturnValue(10);
    zoomend();
    expect(state.map.removeLayer).toHaveBeenCalledWith(state.stopLayer);
  });

  it('hides the layer when the page starts already below minZoom (regression)', () => {
    // zoomend only fires on a zoom CHANGE, so a page loaded below minZoom must
    // still hide the cached dots at init — not just after the first manual zoom.
    state.map = makeMapMock(10); // below minZoom (14)
    localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({ ts: Date.now(), stops: [{ lid: 'a', name: 'A', lat: 49, lon: 8 }] }),
    );
    stopsLayer.init();
    expect(state.map.removeLayer).toHaveBeenCalledWith(state.stopLayer);
  });

  it('keeps the layer visible when the page starts at or above minZoom', () => {
    // default map zoom is 15 (beforeEach) → above minZoom, layer must stay
    stopsLayer.init();
    expect(state.map.removeLayer).not.toHaveBeenCalled();
  });

  it('keeps the layer visible when the initial zoom equals minZoom (boundary)', () => {
    state.map = makeMapMock(14); // == minZoom → shown (mirrors zoomend's >= rule)
    stopsLayer.init();
    expect(state.map.removeLayer).not.toHaveBeenCalled();
  });
});

describe('stopsLayer.loadAll', () => {
  it('returns immediately when zoom is below minZoom', () => {
    state.map.getZoom.mockReturnValue(10);
    stopsLayer.loadAll(49.34, 8.66, 5000);
    expect(getStops).not.toHaveBeenCalled();
  });

  it('fetches stops and adds new ones, then persists to cache', async () => {
    getStops.mockResolvedValue({
      stops: [
        { lid: 'n1', name: 'N1', lat: 49.34, lon: 8.66 },
        { lid: 'n2', name: 'N2', lat: 49.35, lon: 8.67 },
      ],
    });
    const saveSpy = vi.spyOn(stopsLayer, 'saveToCache');
    stopsLayer.loadAll(49.34, 8.66, 5000);
    await vi.waitFor(() => expect(L.circleMarker).toHaveBeenCalledTimes(2));
    expect(saveSpy).toHaveBeenCalled();
    saveSpy.mockRestore();
  });

  it('does not persist when the fetch returns only already-known stops', async () => {
    state.allStops.set('known', { marker: {}, data: {} });
    getStops.mockResolvedValue({ stops: [{ lid: 'known', name: 'K', lat: 49, lon: 8 }] });
    const saveSpy = vi.spyOn(stopsLayer, 'saveToCache');
    stopsLayer.loadAll(49.34, 8.66, 5000);
    await vi.waitFor(() => expect(getStops).toHaveBeenCalled());
    await Promise.resolve();
    expect(saveSpy).not.toHaveBeenCalled();
    saveSpy.mockRestore();
  });

  it('drops cached server stops that are no longer in the response and updates the cache', async () => {
    localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({
        ts: Date.now(),
        stops: [
          { lid: 'oldA', name: 'Steig A', lat: 49.3029, lon: 8.6429, source: 'bw' },
          { lid: 'oldB', name: 'Steig B', lat: 49.3028, lon: 8.6433, source: 'bw' },
        ],
      }),
    );
    state.stopLayer = makeLayerMock();
    stopsLayer.loadFromCache();
    const oldA = state.allStops.get('oldA');
    const oldB = state.allStops.get('oldB');
    getStops.mockResolvedValue({
      stops: [{ lid: 'newA', name: 'Steig A', lat: 49.3029, lon: 8.6429, source: 'bw' }],
    });
    stopsLayer.loadAll(49.3029, 8.6429, 5000);
    await vi.waitFor(() => expect(state.allStops.has('newA')).toBe(true));
    expect(state.allStops.has('oldA')).toBe(false);
    expect(state.allStops.has('oldB')).toBe(false);
    expect(oldA.marker.remove).toHaveBeenCalledOnce();
    expect(oldB.marker.remove).toHaveBeenCalledOnce();
    const stored = JSON.parse(localStorage.getItem(CACHE_KEY));
    expect(stored.stops.map((s) => s.lid)).toEqual(['newA']);
  });

  it('prunes only in-radius server-cache entries and tolerates incomplete entries', async () => {
    state.stopLayer = makeLayerMock();
    const keepMarker = { remove: vi.fn() };
    state.allStops.set('present', {
      marker: keepMarker,
      data: { lid: 'present', lat: 49.3401, lon: 8.6601 },
      _serverCache: true,
    });
    state.allStops.set('far', {
      marker: { remove: vi.fn() },
      data: { lid: 'far', lat: 49.5, lon: 8.9 },
      _serverCache: true,
    });
    state.allStops.set('vehicle', {
      marker: { remove: vi.fn() },
      data: { lid: 'vehicle', lat: 49.3401, lon: 8.6601 },
      _serverCache: false,
    });
    state.allStops.set('nolat', {
      marker: { remove: vi.fn() },
      data: { lid: 'nolat', lon: 8.6601 },
      _serverCache: true,
    });
    state.allStops.set('nolon', {
      marker: { remove: vi.fn() },
      data: { lid: 'nolon', lat: 49.3401 },
      _serverCache: true,
    });
    state.allStops.set('nodata', {
      marker: { remove: vi.fn() },
      _serverCache: true,
    });
    state.allStops.set('nadata', {
      data: { lid: 'nadata', lat: 49.3401, lon: 8.6601 },
      _serverCache: true,
    });
    getStops.mockResolvedValue({
      stops: [{ lid: 'present', name: 'P', lat: 49.3401, lon: 8.6601 }],
    });
    stopsLayer.loadAll(49.34, 8.66, 5000);
    await vi.waitFor(() => expect(state.allStops.has('nadata')).toBe(false));
    expect(state.allStops.has('present')).toBe(true);
    expect(state.allStops.has('far')).toBe(true);
    expect(state.allStops.has('vehicle')).toBe(true);
    expect(state.allStops.has('nolat')).toBe(true);
    expect(state.allStops.has('nolon')).toBe(true);
    expect(state.allStops.has('nodata')).toBe(true);
    expect(keepMarker.remove).not.toHaveBeenCalled();
  });

  it('clears all cached server stops when the server builtAt changes', async () => {
    localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({
        ts: Date.now(),
        builtAt: '2026-12-17T03:00:00',
        stops: [
          { lid: 'oldNear', name: 'Alt Nah', lat: 49.3029, lon: 8.6429, source: 'bw' },
          { lid: 'oldFar', name: 'Alt Fern', lat: 49.6, lon: 9.2, source: 'bw' },
        ],
      }),
    );
    state.stopLayer = makeLayerMock();
    stopsLayer.loadFromCache();
    expect(stopsLayer._cacheBuiltAt).toBe('2026-12-17T03:00:00');
    stopsLayer.addStopMarker({
      lid: 'veh',
      name: 'Fahrzeug',
      lat: 49.3029,
      lon: 8.6429,
      source: 'bw',
    });
    const oldNear = state.allStops.get('oldNear');
    const oldFar = state.allStops.get('oldFar');
    getStops.mockResolvedValue({
      builtAt: '2026-12-18T03:00:00',
      stops: [{ lid: 'newNear', name: 'Neu Nah', lat: 49.3029, lon: 8.6429, source: 'bw' }],
    });
    stopsLayer.loadAll(49.3029, 8.6429, 5000);
    await vi.waitFor(() => expect(state.allStops.has('newNear')).toBe(true));
    expect(state.allStops.has('oldNear')).toBe(false);
    expect(state.allStops.has('oldFar')).toBe(false);
    expect(state.allStops.has('veh')).toBe(true);
    expect(oldNear.marker.remove).toHaveBeenCalledOnce();
    expect(oldFar.marker.remove).toHaveBeenCalledOnce();
    const stored = JSON.parse(localStorage.getItem(CACHE_KEY));
    expect(stored.builtAt).toBe('2026-12-18T03:00:00');
    expect(stored.stops.map((s) => s.lid).sort()).toEqual(['newNear', 'veh']);
  });

  it('keeps cached server stops outside the radius when builtAt is unchanged', async () => {
    state.stopLayer = makeLayerMock();
    const farMarker = { remove: vi.fn() };
    state.allStops.set('far', {
      marker: farMarker,
      data: { lid: 'far', lat: 49.5, lon: 8.9 },
      _serverCache: true,
    });
    stopsLayer._cacheBuiltAt = 'v1';
    getStops.mockResolvedValue({ builtAt: 'v1', stops: [] });
    stopsLayer.loadAll(49.34, 8.66, 5000);
    await vi.waitFor(() => expect(getStops).toHaveBeenCalled());
    await Promise.resolve();
    expect(state.allStops.has('far')).toBe(true);
    expect(farMarker.remove).not.toHaveBeenCalled();
  });

  it('persists a new builtAt even when the server returns no stops', async () => {
    state.stopLayer = makeLayerMock();
    const saveSpy = vi.spyOn(stopsLayer, 'saveToCache');
    stopsLayer._cacheBuiltAt = 'v1';
    getStops.mockResolvedValue({ builtAt: 'v2', stops: [] });
    stopsLayer.loadAll(49.34, 8.66, 5000);
    await vi.waitFor(() => expect(saveSpy).toHaveBeenCalled());
    expect(JSON.parse(localStorage.getItem(CACHE_KEY)).builtAt).toBe('v2');
    saveSpy.mockRestore();
  });

  it('defaults the radius to 5000 when none is given', async () => {
    getStops.mockResolvedValue({ stops: [] });
    stopsLayer.loadAll(49.34, 8.66);
    await vi.waitFor(() =>
      expect(getStops).toHaveBeenCalledWith(49.34, 8.66, 5000, null, ['bus', 'sev']),
    );
  });

  it('passes enabled provider ids to getStops when providers are loaded', async () => {
    settings.providers = [
      { id: 'bw', label: 'BW' },
      { id: 'rmv', label: 'RMV' },
    ];
    settings.current.disabledProviders = ['rmv'];
    getStops.mockResolvedValue({ stops: [] });
    stopsLayer.loadAll(49.34, 8.66, 5000);
    await vi.waitFor(() =>
      expect(getStops).toHaveBeenCalledWith(49.34, 8.66, 5000, ['bw'], ['bus', 'sev']),
    );
  });

  it('requests rail modes when trains are enabled', async () => {
    state.trainsEnabled = true;
    getStops.mockResolvedValue({ stops: [] });
    stopsLayer.loadAll(49.34, 8.66, 5000);
    await vi.waitFor(() =>
      expect(getStops).toHaveBeenCalledWith(49.34, 8.66, 5000, null, ['bus', 'sev', 'rail']),
    );
  });

  it('handles a payload with no stops array (defaults to empty, no throw)', async () => {
    getStops.mockResolvedValue({});
    stopsLayer.loadAll(49.34, 8.66, 5000);
    await vi.waitFor(() => expect(getStops).toHaveBeenCalled());
    await Promise.resolve();
    expect(L.circleMarker).not.toHaveBeenCalled();
  });

  it('swallows a rejected getStops (network error)', async () => {
    getStops.mockRejectedValue(new Error('network'));
    expect(() => stopsLayer.loadAll(49.34, 8.66, 5000)).not.toThrow();
    await vi.waitFor(() => expect(getStops).toHaveBeenCalled());
  });

  it('throttles a repeated identical key within 30s', async () => {
    getStops.mockResolvedValue({ stops: [] });
    stopsLayer.loadAll(49.34, 8.66, 5000);
    await vi.waitFor(() => expect(getStops).toHaveBeenCalledTimes(1));
    stopsLayer.loadAll(49.34, 8.66, 5000); // same key, within window → skipped
    expect(getStops).toHaveBeenCalledTimes(1);
  });

  it('re-fetches once the 30s throttle window has elapsed', async () => {
    getStops.mockResolvedValue({ stops: [] });
    stopsLayer.loadAll(49.34, 8.66, 5000);
    await vi.waitFor(() => expect(getStops).toHaveBeenCalledTimes(1));
    stopsLayer._lastFetch = Date.now() - 31000; // age the memo past the window
    stopsLayer.loadAll(49.34, 8.66, 5000);
    expect(getStops).toHaveBeenCalledTimes(2);
  });
});

describe('stopsLayer.update', () => {
  it('harvests valid stops from vehicles and persists', () => {
    const saveSpy = vi.spyOn(stopsLayer, 'saveToCache');
    stopsLayer.update([
      {
        stops: [
          { lid: 's1', name: 'S1', lat: 49.34, lon: 8.66 },
          { lid: 's2', name: 'S2', lat: 49.35, lon: 8.67 },
        ],
      },
    ]);
    expect(L.circleMarker).toHaveBeenCalledTimes(2);
    expect(saveSpy).toHaveBeenCalledOnce();
    saveSpy.mockRestore();
  });

  it('skips vehicles without a stops array', () => {
    const saveSpy = vi.spyOn(stopsLayer, 'saveToCache');
    stopsLayer.update([{ jid: 'x' }]); // no .stops
    expect(L.circleMarker).not.toHaveBeenCalled();
    expect(saveSpy).not.toHaveBeenCalled();
    saveSpy.mockRestore();
  });

  it('preserves a stop-level source over the vehicle source', () => {
    settings.providers = [
      { id: 'bw', label: 'BW' },
      { id: 'rmv', label: 'RMV' },
    ];
    settings.current.disabledProviders = ['rmv'];
    stopsLayer.update([
      {
        source: 'bw',
        stops: [{ lid: 'r1', name: 'RMV', lat: 49.34, lon: 8.66, source: 'rmv' }],
      },
    ]);
    expect(L.circleMarker).not.toHaveBeenCalled();
    expect(state.allStops.has('r1')).toBe(false);
  });

  it('skips stops with missing lid or zeroed coordinates and already-known stops', () => {
    state.allStops.set('known', { marker: {}, data: {} });
    stopsLayer.update([
      {
        stops: [
          { lid: '', lat: 49.34, lon: 8.66 }, // no lid
          { lid: 'z', lat: 0, lon: 8.66 }, // lat 0
          { lid: 'z2', lat: 49.34, lon: 0 }, // lon 0
          { lid: 'known', lat: 49.34, lon: 8.66 }, // already tracked
        ],
      },
    ]);
    expect(L.circleMarker).not.toHaveBeenCalled();
  });
});

describe('stopsLayer.updateTrainStops', () => {
  const trains = [
    {
      source: 'trains',
      stops: [{ lid: 't1', name: 'Bahnhof', lat: 49.34, lon: 8.66, platform: '5' }],
    },
  ];

  it('ignores train stops while trains are disabled', () => {
    state.trainsEnabled = false;
    stopsLayer.updateTrainStops(trains);
    expect(L.circleMarker).not.toHaveBeenCalled();
  });

  it('adds train stops as rail markers with source defaults', () => {
    state.trainsEnabled = true;
    state.stopLayer = makeLayerMock();
    stopsLayer.updateTrainStops(trains);
    expect(L.circleMarker).toHaveBeenCalledTimes(1);
    const data = state.allStops.get('t1').data;
    expect(data.source).toBe('trains');
    expect(data.mode).toBe('rail');
  });

  it('skips invalid stops, disabled sources and missing stops arrays', () => {
    state.trainsEnabled = true;
    state.stopLayer = makeLayerMock();
    settings.providers = [
      { id: 'bw', label: 'BW' },
      { id: 'rmv', label: 'RMV' },
    ];
    settings.current.disabledProviders = ['rmv'];
    stopsLayer.updateTrainStops([
      { source: 'trains' },
      {
        source: 'bw',
        stops: [
          { lid: '', lat: 49, lon: 8 },
          { lid: 'z', lat: 0, lon: 8 },
          { lid: 'z2', lat: 49, lon: 0 },
          { lid: 'r1', name: 'R', lat: 49, lon: 8, source: 'rmv' },
          {
            lid: 'r2',
            name: 'R2',
            lat: 49.01,
            lon: 8.01,
            source: 'bw',
            mode: 'sev',
            platform: 'A',
          },
        ],
      },
      { stops: [{ lid: 't3', name: 'T3', lat: 49.02, lon: 8.02 }] },
    ]);
    expect(state.allStops.has('r1')).toBe(false);
    expect(state.allStops.get('r2').data.mode).toBe('sev');
    expect(state.allStops.get('r2').data.source).toBe('bw');
    expect(state.allStops.get('t3').data.source).toBe('trains');
    expect(state.allStops.get('t3').data.mode).toBe('rail');
  });
});

describe('stopsLayer.reloadForTrainMode', () => {
  it('returns early without a stop layer', () => {
    state.stopLayer = null;
    stopsLayer.reloadForTrainMode(true);
    expect(getStops).not.toHaveBeenCalled();
  });

  it('removes rail stops and reloads when enabling trains', async () => {
    state.stopLayer = makeLayerMock();
    state.map = makeMapMock(15);
    const railMarker = { remove: vi.fn() };
    const busMarker = { remove: vi.fn() };
    state.allStops.set('rail1', { marker: railMarker, data: { lid: 'rail1', mode: 'rail' } });
    state.allStops.set('bus1', { marker: busMarker, data: { lid: 'bus1', mode: 'bus' } });
    state.allStops.set('nodata', { marker: { remove: vi.fn() }, data: null });
    state.trainsEnabled = true;
    getStops.mockResolvedValue({ stops: [] });
    stopsLayer.reloadForTrainMode(true);
    expect(railMarker.remove).toHaveBeenCalledOnce();
    expect(state.allStops.has('rail1')).toBe(false);
    expect(state.allStops.has('bus1')).toBe(true);
    expect(state.allStops.has('nodata')).toBe(true);
    await vi.waitFor(() =>
      expect(getStops).toHaveBeenCalledWith(49.34, 8.66, 1000, null, ['bus', 'sev', 'rail']),
    );
  });

  it('removes rail stops without fetching when disabling or zoomed out', () => {
    state.stopLayer = makeLayerMock();
    state.map = makeMapMock(15);
    const railMarker = { remove: vi.fn() };
    state.allStops.set('rail1', { marker: railMarker, data: { lid: 'rail1', mode: 'rail' } });
    stopsLayer.reloadForTrainMode(false);
    expect(railMarker.remove).toHaveBeenCalledOnce();
    expect(getStops).not.toHaveBeenCalled();
    state.map = makeMapMock(13);
    stopsLayer.reloadForTrainMode(true);
    expect(getStops).not.toHaveBeenCalled();
  });
});
