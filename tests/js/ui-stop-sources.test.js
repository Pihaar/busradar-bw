import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { buildPanelDom, wireUiRefs } from './ui-dom.js';

globalThis.L = {
  latLng: (lat, lon) => ({ lat, lng: lon }),
  circleMarker: vi.fn(() => ({ addTo: vi.fn(), remove: vi.fn() })),
};

const selectStream = vi.fn(() => Promise.resolve());
const subscribeBoard = vi.fn(() => Promise.resolve({}));
const getStationBoard = vi.fn();
vi.mock('../../static/api.js', () => ({
  trackedFetch: (...a) => window.fetch(...a),
  api: {
    subscribeBoard: (...a) => subscribeBoard(...a),
    getStationBoard: (...a) => getStationBoard(...a),
    selectStream: (...a) => selectStream(...a),
  },
  urlState: { push: vi.fn(), replace: vi.fn() },
}));
vi.mock('../../static/map.js', () => ({
  markers: { updateAll: vi.fn(), highlightSelected: vi.fn() },
  stopsLayer: { update: vi.fn(), addStopMarker: vi.fn(), saveToCache: vi.fn() },
}));
vi.mock('../../static/status.js', () => ({ announce: vi.fn() }));

const { ui } = await import('../../static/ui.js');
const { state, settings } = await import('../../static/state.js');

function settle() {
  return new Promise((r) => setTimeout(r, 0));
}

beforeEach(() => {
  vi.clearAllMocks();
  buildPanelDom();
  wireUiRefs(ui);
  state.serverTimeMin = 720;
  state.serverTimeStamp = Date.now();
  state._stationDepHorizon = 0;
  state._activeStationBoardType = 'DEP';
  settings.providers = [
    { id: 'bw', label: 'Baden-Württemberg' },
    { id: 'rmv', label: '' },
  ];
  state.selectedStop = null;
  vi.spyOn(ui, 'discoverPlatforms').mockImplementation(() => {});
  vi.spyOn(ui, 'buildLineFilter').mockImplementation(() => {});
  vi.spyOn(ui, 'addLoadMoreButton').mockImplementation(() => {});
  vi.spyOn(ui, 'renderDepartures').mockReturnValue([{}]);
});

afterEach(() => vi.restoreAllMocks());

describe('stop source picker', () => {
  it('returns safely when the picker DOM element is missing', () => {
    document.body.innerHTML = '';
    expect(() => ui._hideStopSources()).not.toThrow();
    expect(() => ui._renderStopSources({ lid: 'a' })).not.toThrow();
  });

  it('hides the picker when there are no alternates', () => {
    ui._hideStopSources();
    const el = document.getElementById('stop-sources');
    expect(el.hidden).toBe(true);
    expect(el.children).toHaveLength(0);
    ui._renderStopSources({ lid: 'a', source: 'bw', name: 'Halt' });
    expect(el.hidden).toBe(true);
    expect(el.children).toHaveLength(0);
  });

  it('renders alternates, labels sources and switches on click', () => {
    const loc = {
      lid: 'bw1',
      source: 'bw',
      name: 'Wiesloch-Walldorf Bahnhof',
      platform: 'A',
      mode: 'bus',
    };
    const rmv = {
      lid: 'rmv1',
      source: 'rmv',
      name: 'Wiesloch-Walldorf, Bf',
      platform: '',
    };
    const trains = {
      lid: 't1',
      source: 'trains',
      name: 'Gleis',
      platform: '5',
      mode: 'rail',
    };
    const other = { lid: 'x1', source: 'custom', name: 'Custom', platform: '' };
    const nameless = { lid: 'x2', source: 'bw' };
    loc.alternates = [rmv, trains, other, nameless];
    const showSpy = vi.spyOn(ui, 'showStationBoard').mockImplementation(() => {});
    ui._renderStopSources(loc);
    const el = document.getElementById('stop-sources');
    expect(el.hidden).toBe(false);
    const buttons = Array.from(el.querySelectorAll('button'));
    expect(buttons.map((b) => b.textContent)).toEqual([
      'Baden-Württemberg (Steig A)',
      'rmv',
      'Züge (Gleis 5)',
      'CUSTOM',
      'Baden-Württemberg',
    ]);
    expect(buttons[0].classList.contains('stop-source-btn--active')).toBe(true);
    expect(buttons[4].title).toBe('');
    buttons[0].click();
    expect(showSpy).not.toHaveBeenCalled();
    buttons[1].click();
    expect(showSpy).toHaveBeenCalledWith(rmv, true);
    expect(rmv._stopGroup).toBeUndefined();
    // Re-rendering from the stored group keeps the picker available.
    ui._renderStopSources(rmv);
    const active = document.querySelector('#stop-sources .stop-source-btn--active');
    expect(active.textContent).toBe('rmv');
  });

  it('handles an alternate without a source and reuses the stored group', () => {
    const loc = { lid: 'a', name: 'A', alternates: [{ lid: 'b', name: 'B' }] };
    const alt = loc.alternates[0];
    const showSpy = vi.spyOn(ui, 'showStationBoard').mockImplementation(() => {});
    ui._renderStopSources(loc);
    const buttons = Array.from(document.querySelectorAll('#stop-sources button'));
    expect(buttons[0].textContent).toBe('');
    buttons[1].click();
    expect(showSpy).toHaveBeenCalledWith(alt, true);
    ui._renderStopSources(alt);
    expect(document.getElementById('stop-sources').hidden).toBe(false);
  });
});

describe('source-aware board loading', () => {
  it('passes the stop source to getStationBoard and subscribeBoard', async () => {
    const stop = { lid: 'lid1', source: 'rmv', name: 'Halt', platform: '2' };
    state.selectedStop = stop;
    state._activeStationBoardType = 'DEP';
    getStationBoard.mockResolvedValueOnce({ jnyL: [], common: {} });
    await ui.loadDepartures(stop, '', true);
    await settle();
    expect(getStationBoard).toHaveBeenCalledWith('lid1', 'DEP', 1440, 'rmv');
    expect(subscribeBoard).toHaveBeenCalledWith('lid1', 'DEP', 'rmv');
  });

  it('prefers board_source over source', async () => {
    const stop = { lid: 'lid2', source: 'bw', board_source: 'trains', name: 'Bf' };
    state.selectedStop = stop;
    state._activeStationBoardType = 'DEP';
    getStationBoard.mockResolvedValueOnce({ jnyL: [], common: {} });
    await ui.loadDepartures(stop, '', true);
    await settle();
    expect(getStationBoard).toHaveBeenCalledWith('lid2', 'DEP', 1440, 'trains');
    expect(subscribeBoard).toHaveBeenCalledWith('lid2', 'DEP', 'trains');
  });

  it('discards a response for a previous source on the same lid', async () => {
    const stop = { lid: 'lid3', source: 'bw', name: 'Halt' };
    state.selectedStop = { lid: 'lid3', source: 'rmv', name: 'Halt' };
    getStationBoard.mockResolvedValueOnce({ jnyL: [], common: {} });
    await ui.loadDepartures(stop, '', true);
    await settle();
    expect(ui.renderDepartures).not.toHaveBeenCalled();
  });

  it('discards an error for a previous source on the same lid', async () => {
    const stop = { lid: 'lid4', source: 'bw', name: 'Halt' };
    state.selectedStop = { lid: 'lid4', source: 'rmv', name: 'Halt' };
    state._stationDepRetryAt = 0;
    getStationBoard.mockRejectedValueOnce(new Error('boom'));
    await ui.loadDepartures(stop, '', true);
    await settle();
    expect(state._stationDepRetryAt).toBe(0);
  });

  it('showStationBoard uses Gleis wording for rail platforms', () => {
    state.map = {
      getCenter: () => ({ lat: 49.3, lng: 8.6 }),
      getZoom: () => 14,
    };
    state.panelState = 'hidden';
    vi.spyOn(ui, '_disableFollow').mockImplementation(() => {});
    vi.spyOn(ui, 'clearRoute').mockImplementation(() => {});
    vi.spyOn(ui, 'setTabMode').mockImplementation(() => {});
    vi.spyOn(ui, 'switchTab').mockImplementation(() => {});
    vi.spyOn(ui, 'hideLineFilter').mockImplementation(() => {});
    vi.spyOn(ui, 'loadDepartures').mockReturnValue({ finally: (cb) => cb() });
    vi.spyOn(ui, '_renderStopSources').mockImplementation(() => {});
    ui.showStationBoard({
      lid: 'rail1',
      name: 'Heidelberg Hauptbahnhof',
      platform: '5',
      mode: 'rail',
      lat: 49.3,
      lon: 8.6,
    });
    expect(ui.detailDir.textContent).toBe('Heidelberg Hauptbahnhof (Gleis 5)');
    expect(ui._renderStopSources).toHaveBeenCalled();
  });
});
