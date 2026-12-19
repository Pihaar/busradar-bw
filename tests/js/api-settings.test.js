import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  state,
  settings,
  SETTINGS_KEY,
  getDelayClass,
  getDelayText,
  decodePolyline,
  applyI18n,
  t,
  extractHafasMessages,
  formatTime,
} from '../../static/state.js';
import { api, urlState, trackedFetch } from '../../static/api.js';

describe('api.getStops', () => {
  var originalFetch;
  beforeEach(() => {
    originalFetch = window.fetch;
    window.fetch = vi.fn();
  });
  afterEach(() => {
    window.fetch = originalFetch;
  });

  it('calls fetch with lat/lon/radius', async () => {
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ stops: [] }) });
    await api.getStops(49.342, 8.66, 5000);
    var url = window.fetch.mock.calls[0][0];
    expect(url).toContain('lat=49.34200');
    expect(url).toContain('lon=8.66000');
    expect(url).toContain('radius=5000');
    expect(url).not.toContain('sources=');
  });

  it('passes enabled sources as a comma-separated query parameter', async () => {
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ stops: [] }) });
    await api.getStops(49.342, 8.66, 5000, ['bw', 'rmv']);
    expect(window.fetch.mock.calls[0][0]).toContain('sources=bw%2Crmv');
    await api.getStops(49.342, 8.66, 5000, []);
    expect(window.fetch.mock.calls[1][0]).toContain('sources=');
  });

  it('passes enabled modes as a comma-separated query parameter', async () => {
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ stops: [] }) });
    await api.getStops(49.342, 8.66, 5000, null, ['bus', 'sev', 'rail']);
    expect(window.fetch.mock.calls[0][0]).toContain('modes=bus%2Csev%2Crail');
    expect(window.fetch.mock.calls[0][0]).not.toContain('sources=');
  });

  it('throws on non-ok response', async () => {
    window.fetch.mockResolvedValue({ ok: false, status: 500 });
    await expect(api.getStops(49.342, 8.66, 5000)).rejects.toThrow('HTTP 500');
  });
});

describe('api.searchStops', () => {
  var originalFetch;
  beforeEach(() => {
    originalFetch = window.fetch;
    window.fetch = vi.fn();
  });
  afterEach(() => {
    window.fetch = originalFetch;
  });

  it('queries /search with the URL-encoded extId', async () => {
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ results: [] }) });
    await api.searchStops('4466857');
    expect(window.fetch.mock.calls[0][0]).toContain('/search?q=4466857');
    expect(window.fetch.mock.calls[0][0]).not.toContain('sources=');
  });

  it('appends enabled sources when provided', async () => {
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ results: [] }) });
    await api.searchStops('Sandhausen', ['bw', 'rmv']);
    expect(window.fetch.mock.calls[0][0]).toContain('&sources=bw%2Crmv');
  });

  it('appends enabled modes when provided', async () => {
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ results: [] }) });
    await api.searchStops('Sandhausen', null, ['bus', 'rail']);
    expect(window.fetch.mock.calls[0][0]).toContain('&modes=bus%2Crail');
  });

  it('throws on non-ok response', async () => {
    window.fetch.mockResolvedValue({ ok: false, status: 500 });
    await expect(api.searchStops('4466857')).rejects.toThrow('HTTP 500');
  });
});

describe('api.getJourney', () => {
  var originalFetch;
  beforeEach(() => {
    originalFetch = window.fetch;
    window.fetch = vi.fn();
  });
  afterEach(() => {
    window.fetch = originalFetch;
  });

  it('sends POST with jid in body', async () => {
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ journey: {} }) });
    await api.getJourney('1|123|0|80|20260523');
    expect(window.fetch.mock.calls[0][0]).toContain('/api/journey');
    var opts = window.fetch.mock.calls[0][1];
    expect(opts.method).toBe('POST');
    expect(JSON.parse(opts.body)).toEqual({ jid: '1|123|0|80|20260523' });
  });

  it('aborts previous user-initiated request', async () => {
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    await api.getJourney('jid1', { userInitiated: true });
    await api.getJourney('jid2', { userInitiated: true });
    expect(window.fetch).toHaveBeenCalledTimes(2);
    var firstSignal = window.fetch.mock.calls[0][1].signal;
    expect(firstSignal.aborted).toBe(true);
  });

  it('throws on non-ok response', async () => {
    window.fetch.mockResolvedValue({ ok: false, status: 500 });
    await expect(api.getJourney('jid-x')).rejects.toThrow('HTTP 500');
  });
});

describe('api.getStationBoard', () => {
  var originalFetch;
  beforeEach(() => {
    originalFetch = window.fetch;
    window.fetch = vi.fn();
  });
  afterEach(() => {
    window.fetch = originalFetch;
  });

  it('sends POST with lid, type, dur', async () => {
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ jnyL: [] }) });
    await api.getStationBoard('A=1@L=6003411@', 'DEP', 120);
    var opts = window.fetch.mock.calls[0][1];
    expect(opts.method).toBe('POST');
    var body = JSON.parse(opts.body);
    expect(body.lid).toBe('A=1@L=6003411@');
    expect(body.type).toBe('DEP');
    expect(body.dur).toBe(120);
  });

  it('sends only lid/type/dur — no auto_expand/min_results/ext_id fields', async () => {
    // The server-side auto-expand cascade is gone; the client fetches one plain
    // full window and paginates locally. getStationBoard takes 3 args only.
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    await api.getStationBoard('A=1@L=6003411@', 'DEP', 1440);
    var body = JSON.parse(window.fetch.mock.calls[0][1].body);
    expect(Object.keys(body).sort()).toEqual(['dur', 'lid', 'type']);
    expect('auto_expand' in body).toBe(false);
    expect('min_results' in body).toBe(false);
    expect('ext_id' in body).toBe(false);
  });

  it('aborts previous DEP request on new DEP call', async () => {
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    await api.getStationBoard('lid1', 'DEP', 60);
    await api.getStationBoard('lid2', 'DEP', 60);
    var firstSignal = window.fetch.mock.calls[0][1].signal;
    expect(firstSignal.aborted).toBe(true);
  });

  it('DEP and ARR use separate abort controllers', async () => {
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    await api.getStationBoard('lid1', 'DEP', 60);
    await api.getStationBoard('lid2', 'ARR', 60);
    var depSignal = window.fetch.mock.calls[0][1].signal;
    expect(depSignal.aborted).toBe(false);
  });

  it('defaults to DEP type and 60 dur', async () => {
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    await api.getStationBoard('lid1');
    var body = JSON.parse(window.fetch.mock.calls[0][1].body);
    expect(body.type).toBe('DEP');
    expect(body.dur).toBe(60);
  });

  it('includes the stop source when provided', async () => {
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    await api.getStationBoard('lid1', 'DEP', 60, 'rmv');
    var body = JSON.parse(window.fetch.mock.calls[0][1].body);
    expect(body.source).toBe('rmv');
  });

  it('throws on non-ok response', async () => {
    window.fetch.mockResolvedValue({ ok: false, status: 500 });
    await expect(api.getStationBoard('lid1', 'DEP', 60)).rejects.toThrow('HTTP 500');
  });
});

describe('api.setTrains', () => {
  var originalFetch;
  beforeEach(() => {
    originalFetch = window.fetch;
    window.fetch = vi.fn();
  });
  afterEach(() => {
    window.fetch = originalFetch;
  });

  it('POSTs the enabled flag to /stream/trains', async () => {
    window.fetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ ok: true, enabled: true, remaining: 1800 }),
    });
    const out = await api.setTrains(true);
    expect(window.fetch.mock.calls[0][0]).toContain('/stream/trains');
    const opts = window.fetch.mock.calls[0][1];
    expect(opts.method).toBe('POST');
    expect(JSON.parse(opts.body)).toEqual({ enabled: true });
    expect(out.remaining).toBe(1800);
  });

  it('sends a clamped remaining value on restore', async () => {
    window.fetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ ok: true, enabled: true, remaining: 120 }),
    });
    await api.setTrains(true, 120);
    expect(JSON.parse(window.fetch.mock.calls[0][1].body)).toEqual({
      enabled: true,
      remaining: 120,
    });
  });

  it('omits remaining on disable and clamps the upper bound', async () => {
    window.fetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ ok: true, enabled: false, remaining: 0 }),
    });
    await api.setTrains(false, 120);
    expect(JSON.parse(window.fetch.mock.calls[0][1].body)).toEqual({ enabled: false });

    await api.setTrains(true, 9999);
    expect(JSON.parse(window.fetch.mock.calls[1][1].body)).toEqual({
      enabled: true,
      remaining: 1800,
    });
  });

  it('throws on a non-ok response', async () => {
    window.fetch.mockResolvedValue({ ok: false, status: 429 });
    await expect(api.setTrains(false)).rejects.toThrow('HTTP 429');
  });
});

describe('api.getSources', () => {
  var originalFetch;
  beforeEach(() => {
    originalFetch = window.fetch;
    window.fetch = vi.fn();
  });
  afterEach(() => {
    window.fetch = originalFetch;
  });

  it('GETs the provider list', async () => {
    window.fetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ sources: [{ id: 'bw', label: 'BW' }] }),
    });
    const out = await api.getSources();
    expect(window.fetch.mock.calls[0][0]).toContain('/sources');
    expect(window.fetch.mock.calls[0][1].credentials).toBe('same-origin');
    expect(out.sources).toEqual([{ id: 'bw', label: 'BW' }]);
  });

  it('throws on a non-ok response', async () => {
    window.fetch.mockResolvedValue({ ok: false, status: 500 });
    await expect(api.getSources()).rejects.toThrow('HTTP 500');
  });
});

describe('api.selectStream (debounced)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.fetch = vi.fn();
  });
  afterEach(() => {
    vi.useRealTimers();
    delete window.fetch;
  });

  it('coalesces rapid calls into a single POST with the last selection', async () => {
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ ok: true }) });
    const p1 = api.selectStream('stationboard', 'A=1@L=1@', 'DEP', 60);
    const p2 = api.selectStream('stationboard', 'A=1@L=1@', 'DEP', 120);
    const p3 = api.selectStream('stationboard', 'A=1@L=1@', 'DEP', 300);
    // Before the debounce window elapses, no POST has gone out.
    expect(window.fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(260);
    // Exactly one POST, with the LAST selection's dur.
    expect(window.fetch).toHaveBeenCalledOnce();
    const body = JSON.parse(window.fetch.mock.calls[0][1].body);
    expect(body.selection.dur).toBe(300);
    // All three promises resolve (with the same response object).
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toEqual({ ok: true });
    expect(r2).toEqual({ ok: true });
    expect(r3).toEqual({ ok: true });
  });

  it('rejects all queued callers when the coalesced POST fails', async () => {
    window.fetch.mockResolvedValue({ ok: false, status: 500 });
    const p1 = api.selectStream('stationboard', 'A=1@L=1@', 'DEP', 60).catch((e) => e);
    const p2 = api.selectStream('stationboard', 'A=1@L=1@', 'DEP', 120).catch((e) => e);
    await vi.advanceTimersByTimeAsync(260);
    const [e1, e2] = await Promise.all([p1, p2]);
    expect(e1).toBeInstanceOf(Error);
    expect(e2).toBeInstanceOf(Error);
    expect(e1.message).toMatch(/HTTP 500/);
  });

  it('passes non-multiple-of-60 dur through unchanged so the server 422s', async () => {
    // No silent client-side clamp: a caller bug producing dur=75 must
    // surface as a server-side 422, not get rewritten to 60. The test
    // checks the wire payload, not the response (mock returns ok).
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    api.selectStream('stationboard', 'A=1@L=1@', 'DEP', 75);
    await vi.advanceTimersByTimeAsync(260);
    const body = JSON.parse(window.fetch.mock.calls[0][1].body);
    expect(body.selection.dur).toBe(75);
  });

  it('still clamps NaN/undefined dur to 60 (legitimate defensive default)', async () => {
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    api.selectStream('stationboard', 'A=1@L=1@', 'DEP', undefined);
    await vi.advanceTimersByTimeAsync(260);
    const body = JSON.parse(window.fetch.mock.calls[0][1].body);
    expect(body.selection.dur).toBe(60);
  });

  it('clamps above-1440 dur to 1440 (upper-bound defensive default)', async () => {
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    api.selectStream('stationboard', 'A=1@L=1@', 'DEP', 9999);
    await vi.advanceTimersByTimeAsync(260);
    const body = JSON.parse(window.fetch.mock.calls[0][1].body);
    expect(body.selection.dur).toBe(1440);
  });

  it('rejects all queued callers on a 401 broken-session response', async () => {
    // status 401/409 → the flush signals "broken session" as an Error so
    // .catch handlers can diagnose; the viewport POST does the real recovery.
    window.fetch.mockResolvedValue({ ok: false, status: 401 });
    const p1 = api.selectStream('journey', 'J1').catch((e) => e);
    const p2 = api.selectStream('journey', 'J1').catch((e) => e);
    await vi.advanceTimersByTimeAsync(260);
    const [e1, e2] = await Promise.all([p1, p2]);
    expect(e1).toBeInstanceOf(Error);
    expect(e1.message).toMatch(/HTTP 401 broken_session/);
    expect(e2.message).toMatch(/HTTP 401 broken_session/);
  });

  it('rejects all queued callers on a 409 broken-session response', async () => {
    window.fetch.mockResolvedValue({ ok: false, status: 409 });
    const p = api.selectStream('journey', 'J1').catch((e) => e);
    await vi.advanceTimersByTimeAsync(260);
    const e = await p;
    expect(e.message).toMatch(/HTTP 409 broken_session/);
  });

  it('rejects queued callers when the response body fails to parse as JSON', async () => {
    // r.ok but json() rejects — the inner .json().catch arm rejects the waiters.
    window.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.reject(new Error('invalid json')),
    });
    const p = api.selectStream('journey', 'J1').catch((e) => e);
    await vi.advanceTimersByTimeAsync(260);
    const e = await p;
    expect(e).toBeInstanceOf(Error);
    expect(e.message).toMatch(/invalid json/);
  });

  it('rejects queued callers when the fetch itself rejects (network error)', async () => {
    // The outer .catch arm: fetch never resolves (offline / abort).
    window.fetch.mockRejectedValue(new Error('network down'));
    const p = api.selectStream('journey', 'J1').catch((e) => e);
    await vi.advanceTimersByTimeAsync(260);
    const e = await p;
    expect(e).toBeInstanceOf(Error);
    expect(e.message).toMatch(/network down/);
  });

  it('builds a journey selection payload for type "journey"', async () => {
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    api.selectStream('journey', 'J-abc');
    await vi.advanceTimersByTimeAsync(260);
    const body = JSON.parse(window.fetch.mock.calls[0][1].body);
    expect(body.selection).toEqual({ kind: 'journey', jid: 'J-abc' });
  });

  it('builds a null selection for an unknown/none type (deselect)', async () => {
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    api.selectStream('none');
    await vi.advanceTimersByTimeAsync(260);
    const body = JSON.parse(window.fetch.mock.calls[0][1].body);
    expect(body.selection).toBeNull();
  });

  it('subscribeBoard includes the selected source in the selection', async () => {
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    api.subscribeBoard('A=1@L=1@', 'DEP', 'rmv');
    await vi.advanceTimersByTimeAsync(260);
    const body = JSON.parse(window.fetch.mock.calls[0][1].body);
    expect(body.selection).toEqual({
      kind: 'stationboard',
      lid: 'A=1@L=1@',
      board_type: 'DEP',
      dur: 120,
      source: 'rmv',
    });
  });

  it('defaults board_type to DEP when boardType is falsy', async () => {
    // b8[1]: `board_type: boardType || 'DEP'` — the falsy-boardType arm.
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    api.selectStream('stationboard', 'A=1@L=1@', '', 60);
    await vi.advanceTimersByTimeAsync(260);
    const body = JSON.parse(window.fetch.mock.calls[0][1].body);
    expect(body.selection.board_type).toBe('DEP');
  });

  it('caps the debounce queue at 64 by rejecting the oldest pending caller', async () => {
    // A tight-loop caller (compromised extension, DevTools script) keeps
    // resetting the 250ms timer so the flush never fires. Without a cap
    // the resolver/rejecter arrays grow unbounded (self-DoS in the
    // attacker's own tab, but memory pressure regardless). With the cap
    // in place the 65th call boots the 1st call out with a "superseded"
    // rejection; nothing goes to the wire yet.
    window.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    const promises = [];
    for (let i = 0; i < 65; i++) {
      // Each call schedules a new timer, so the flush stays deferred.
      promises.push(api.selectStream('stationboard', 'A=1@L=1@', 'DEP', 60).catch((e) => e));
    }
    // The oldest promise (index 0) resolves-to-error immediately when
    // the 65th call pushes it out — awaiting it must not hang.
    const oldest = await promises[0];
    expect(oldest).toBeInstanceOf(Error);
    expect(oldest.message).toMatch(/superseded/i);
    // No fetch yet; timer still hasn't fired.
    expect(window.fetch).not.toHaveBeenCalled();
    // Let the trailing edge fire so the remaining 64 waiters resolve
    // and pytest doesn't complain about unhandled rejections.
    await vi.advanceTimersByTimeAsync(260);
    expect(window.fetch).toHaveBeenCalledOnce();
  });
});

describe('urlState.saveMapPosition', () => {
  beforeEach(() => {
    state.map = {
      getCenter: () => ({ lat: 49.342, lng: 8.66 }),
      getZoom: () => 15,
    };
  });
  afterEach(() => {
    state.map = null;
  });

  it('calls replaceState with lat/lon/z', () => {
    var spy = vi.spyOn(window.history, 'replaceState');
    urlState.saveMapPosition();
    expect(spy).toHaveBeenCalledOnce();
    var hash = spy.mock.calls[0][2];
    expect(hash).toContain('lat=49.34200');
    expect(hash).toContain('lon=8.66000');
    expect(hash).toContain('z=15');
    spy.mockRestore();
  });
});

describe('settings', () => {
  beforeEach(() => {
    localStorage.clear();
    settings.current = null;
    settings.providers = [];
    settings.feedHealth = {};
    settings._onProvidersChanged = null;
    settings._saveTimer = null;
    settings._userInterpolation = true;
  });

  describe('_loadAndValidate', () => {
    it('returns empty object when nothing stored', () => {
      expect(settings._loadAndValidate()).toEqual({});
    });

    it('returns empty on corrupt JSON', () => {
      localStorage.setItem(SETTINGS_KEY, 'not json{{{');
      expect(settings._loadAndValidate()).toEqual({});
    });

    it('drops a legacy refreshInterval key without throwing (setting removed)', () => {
      localStorage.setItem(
        SETTINGS_KEY,
        JSON.stringify({ refreshInterval: 20000, theme: 'light' }),
      );
      var v = settings._loadAndValidate();
      expect(v.refreshInterval).toBeUndefined(); // legacy key ignored
      expect(v.theme).toBe('light'); // other settings still parsed
    });

    it('validates theme', () => {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ theme: 'light' }));
      expect(settings._loadAndValidate().theme).toBe('light');
    });

    it('rejects invalid theme', () => {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ theme: 'neon' }));
      expect(settings._loadAndValidate().theme).toBeUndefined();
    });

    it('validates interpolation as boolean', () => {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ interpolation: false }));
      expect(settings._loadAndValidate().interpolation).toBe(false);
    });

    it('rejects non-boolean interpolation', () => {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ interpolation: 'yes' }));
      expect(settings._loadAndValidate().interpolation).toBeUndefined();
    });

    it('validates posMode', () => {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ posMode: 'REPORT_ONLY' }));
      expect(settings._loadAndValidate().posMode).toBe('REPORT_ONLY');
    });

    it('validates lang', () => {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ lang: 'en' }));
      expect(settings._loadAndValidate().lang).toBe('en');
    });

    it('rejects invalid lang', () => {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ lang: 'fr' }));
      expect(settings._loadAndValidate().lang).toBeUndefined();
    });

    it('validates showLocation', () => {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ showLocation: true }));
      expect(settings._loadAndValidate().showLocation).toBe(true);
    });

    it('validates and deduplicates disabledProviders', () => {
      localStorage.setItem(
        SETTINGS_KEY,
        JSON.stringify({ disabledProviders: ['rmv', 'rmv', '', 7, 'x'.repeat(201)] }),
      );
      expect(settings._loadAndValidate().disabledProviders).toEqual(['rmv']);
    });

    it('rejects a non-array disabledProviders value', () => {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ disabledProviders: 'rmv' }));
      expect(settings._loadAndValidate().disabledProviders).toBeUndefined();
    });
  });

  describe('providers', () => {
    beforeEach(() => {
      document.body.innerHTML =
        '<details id="setting-providers" hidden><div id="provider-list"></div></details>';
      settings.current = { disabledProviders: [] };
    });

    it('_enabledSourceIds returns null until the provider list is loaded', () => {
      expect(settings._enabledSourceIds()).toBeNull();
      settings.providers = [
        { id: 'bw', label: 'BW' },
        { id: 'rmv', label: 'RMV' },
      ];
      expect(settings._enabledSourceIds()).toEqual(['bw', 'rmv']);
      settings.current.disabledProviders = ['rmv'];
      expect(settings._enabledSourceIds()).toEqual(['bw']);
    });

    it('renderProviders unhides and renders checked provider rows', () => {
      settings.providers = [
        { id: 'bw', label: 'Baden-Württemberg' },
        { id: 'rmv', label: 'RMV' },
      ];
      settings.current.disabledProviders = ['rmv'];
      settings.renderProviders();
      const details = document.getElementById('setting-providers');
      expect(details.hidden).toBe(false);
      const inputs = document.querySelectorAll('.provider-checkbox');
      expect(inputs).toHaveLength(2);
      expect(inputs[0].checked).toBe(true);
      expect(inputs[1].checked).toBe(false);
      expect(document.querySelectorAll('.provider-label')[1].textContent).toBe('RMV');
      inputs[1].checked = true;
      inputs[1].dispatchEvent(new Event('change'));
      expect(settings.current.disabledProviders).toEqual([]);
    });

    it('renderProviders falls back to the id when a label is missing', () => {
      settings.providers = [{ id: 'rmv' }];
      settings.renderProviders();
      expect(document.querySelector('.provider-label').textContent).toBe('rmv');
      expect(document.querySelector('.provider-checkbox').getAttribute('aria-label')).toBe('rmv');
    });

    it('renderProviders is a no-op without the submenu DOM', () => {
      document.body.innerHTML = '';
      settings.providers = [{ id: 'bw', label: 'BW' }];
      expect(() => settings.renderProviders()).not.toThrow();
    });

    it('renderProviders tolerates a missing current object', () => {
      settings.providers = [{ id: 'bw', label: 'BW' }];
      settings.current = null;
      expect(settings._enabledSourceIds()).toEqual(['bw']);
      settings.renderProviders();
      expect(document.querySelector('.provider-checkbox').checked).toBe(true);
    });

    it('renderProviders hides the submenu when no providers are available', () => {
      settings.providers = [];
      const details = document.getElementById('setting-providers');
      details.hidden = false;
      settings.renderProviders();
      expect(details.hidden).toBe(true);
      expect(document.getElementById('provider-list').children).toHaveLength(0);
    });

    it('toggling a provider persists the disabled list and notifies', () => {
      vi.useFakeTimers();
      settings.providers = [
        { id: 'bw', label: 'BW' },
        { id: 'rmv', label: 'RMV' },
      ];
      const changed = vi.fn();
      settings._onProvidersChanged = changed;
      settings.setProviderEnabled('rmv', false);
      expect(settings.current.disabledProviders).toEqual(['rmv']);
      expect(changed).toHaveBeenCalledOnce();
      settings.setProviderEnabled('rmv', true);
      expect(settings.current.disabledProviders).toEqual([]);
      vi.advanceTimersByTime(300);
      const stored = JSON.parse(localStorage.getItem(SETTINGS_KEY));
      expect(stored.disabledProviders).toEqual([]);
      vi.useRealTimers();
    });

    it('setProviderEnabled ignores an empty id or missing current state', () => {
      settings.setProviderEnabled('', false);
      expect(settings.current.disabledProviders).toEqual([]);
      settings.current = null;
      settings.setProviderEnabled('bw', false);
    });

    it('updateFeedHealth marks affected rows and getFeedWarnings respects disabled providers', () => {
      settings.providers = [
        { id: 'bw', label: 'BW' },
        { id: 'rmv', label: 'RMV' },
      ];
      settings.current = { disabledProviders: [] };
      settings.renderProviders();
      settings.updateFeedHealth([
        { id: 'bw', status: 'stale', lastRealtime: Date.now() / 1000 - 3600 },
        { id: 'rmv', status: 'ok', lastRealtime: Date.now() / 1000 },
      ]);
      const rows = [...document.querySelectorAll('.provider-row')];
      expect(rows[0].classList.contains('provider-row--warning')).toBe(true);
      expect(rows[0].querySelector('.provider-status').hidden).toBe(false);
      expect(rows[0].querySelector('.provider-status').textContent).toContain('veraltet');
      expect(rows[1].classList.contains('provider-row--warning')).toBe(false);
      expect(rows[1].querySelector('.provider-status').hidden).toBe(true);
      expect(settings.getFeedWarnings()).toEqual(['BW']);

      settings.current.disabledProviders = ['bw'];
      expect(settings.getFeedWarnings()).toEqual([]);
    });

    it('updateFeedHealth handles no_live, warnings without a timestamp and non-array input', () => {
      settings.providers = [{ id: 'bw', label: 'BW' }];
      settings.current = { disabledProviders: [] };
      settings.renderProviders();
      settings.updateFeedHealth([{ id: 'bw', status: 'no_live' }]);
      const statusEl = document.querySelector('.provider-status');
      expect(statusEl.textContent).toContain('Keine Livedaten');
      expect(statusEl.title).toBe('');
      settings.updateFeedHealth([null, { id: '', status: 'stale' }, { id: 7 }]);
      expect(settings.getFeedWarnings()).toEqual([]);
      settings.updateFeedHealth([{ id: 'bw', status: 'stale' }]);
      settings.updateFeedHealth(null);
      expect(settings.getFeedWarnings()).toEqual(['BW']);
    });

    it('updateFeedHealth treats upstream errors as warnings', () => {
      settings.providers = [{ id: 'bw', label: 'BW' }];
      settings.current = { disabledProviders: [] };
      settings.renderProviders();
      settings.updateFeedHealth([{ id: 'bw', status: 'error', lastRealtime: 123 }]);
      const statusEl = document.querySelector('.provider-status');
      expect(statusEl.textContent).toContain('Nicht erreichbar');
      expect(statusEl.title).toContain('Letztes Livedaten-Update');
      expect(settings.getFeedWarnings()).toEqual(['BW']);
    });

    it('getFeedWarnings falls back to feedHealth labels before providers are loaded', () => {
      settings.providers = [];
      settings.feedHealth = {
        bw: { id: 'bw', label: 'Baden-Württemberg', status: 'no_live' },
      };
      expect(settings.getFeedWarnings()).toEqual(['Baden-Württemberg']);
    });

    it('_renderProviderStatus is a no-op without the provider list', () => {
      document.body.innerHTML = '';
      expect(() => settings._renderProviderStatus()).not.toThrow();
    });

    it('skips provider rows without an id or status element and providers without health', () => {
      document.body.innerHTML =
        '<div id="provider-list">' +
        '<div class="provider-row"><span class="provider-status"></span></div>' +
        '<div class="provider-row" data-provider-id="bw"><span class="provider-label"></span></div>' +
        '</div>';
      settings.feedHealth = { bw: { id: 'bw', status: 'stale' } };
      settings._renderProviderStatus();
      expect(
        document
          .querySelector('[data-provider-id="bw"]')
          .classList.contains('provider-row--warning'),
      ).toBe(true);

      settings.providers = [
        { id: 'bw', label: 'BW' },
        { id: 'nw', label: 'NW' },
      ];
      settings.current = { disabledProviders: [] };
      expect(settings.getFeedWarnings()).toEqual(['BW']);
    });

    it('getFeedWarnings uses feed ids when labels are absent', () => {
      settings.providers = [];
      settings.feedHealth = { bw: { id: 'bw', status: 'stale' } };
      expect(settings.getFeedWarnings()).toEqual(['bw']);
    });

    it('tolerates a current object without a disabledProviders field', () => {
      settings.current = {};
      settings.providers = [{ id: 'bw', label: 'BW' }];
      expect(settings._enabledSourceIds()).toEqual(['bw']);
      settings.setProviderEnabled('bw', false);
      expect(settings.current.disabledProviders).toEqual(['bw']);
    });
  });

  describe('_save', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      settings.current = {
        theme: 'dark',
        interpolation: true,
        posMode: 'CALC',
        lang: 'de',
        showLocation: false,
      };
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('debounces and writes to localStorage after 300ms', () => {
      settings._save();
      expect(localStorage.getItem(SETTINGS_KEY)).toBeNull();
      vi.advanceTimersByTime(300);
      var stored = JSON.parse(localStorage.getItem(SETTINGS_KEY));
      expect(stored.theme).toBe('dark');
      expect(stored.refreshInterval).toBeUndefined();
    });

    it('_flushSave writes immediately', () => {
      settings._save();
      settings._flushSave();
      var stored = JSON.parse(localStorage.getItem(SETTINGS_KEY));
      expect(stored.theme).toBe('dark');
    });

    it('debounces multiple rapid calls into a single localStorage write', () => {
      var setSpy = vi.spyOn(localStorage, 'setItem');
      settings._save();
      settings._save();
      settings._save();
      vi.advanceTimersByTime(300);
      var calls = setSpy.mock.calls.filter(function (c) {
        return c[0] === SETTINGS_KEY;
      });
      expect(calls.length).toBe(1);
      setSpy.mockRestore();
    });

    it('swallows localStorage errors in debounced save', () => {
      var setSpy = vi.spyOn(localStorage, 'setItem').mockImplementation(function () {
        throw new Error('quota exceeded');
      });
      settings._save();
      expect(function () {
        vi.advanceTimersByTime(300);
      }).not.toThrow();
      setSpy.mockRestore();
    });
  });

  describe('_updateGroup', () => {
    beforeEach(() => {
      document.body.innerHTML =
        '<div id="test-group">' +
        '<button class="settings-opt" data-value="a" aria-checked="false"></button>' +
        '<button class="settings-opt" data-value="b" aria-checked="false"></button>' +
        '</div>';
    });

    it('activates the matching option', () => {
      settings._updateGroup('test-group', 'a');
      var btns = document.querySelectorAll('#test-group .settings-opt');
      expect(btns[0].classList.contains('settings-opt--active')).toBe(true);
      expect(btns[0].getAttribute('aria-checked')).toBe('true');
      expect(btns[1].classList.contains('settings-opt--active')).toBe(false);
      expect(btns[1].getAttribute('aria-checked')).toBe('false');
    });

    it('deactivates all when no match', () => {
      settings._updateGroup('test-group', 'nonexistent');
      var btns = document.querySelectorAll('#test-group .settings-opt');
      expect(btns[0].classList.contains('settings-opt--active')).toBe(false);
      expect(btns[1].classList.contains('settings-opt--active')).toBe(false);
    });
  });

  describe('_updateHint', () => {
    beforeEach(() => {
      settings.current = {
        theme: 'dark',
        interpolation: true,
        posMode: 'CALC',
        lang: 'de',
        showLocation: false,
      };
      document.body.innerHTML = '<div id="settings-hint" hidden></div>';
    });

    it('hides hint when no map', () => {
      state.map = null;
      settings._updateHint();
      expect(document.getElementById('settings-hint').hidden).toBe(true);
    });

    it('shows hint when zoom below threshold', () => {
      state.map = { getZoom: () => 9 };
      settings._updateHint();
      var hint = document.getElementById('settings-hint');
      expect(hint.hidden).toBe(false);
      expect(hint.textContent).toContain('⚠');
    });

    it('hides hint when zoom is high enough', () => {
      state.map = { getZoom: () => 16 };
      settings._updateHint();
      expect(document.getElementById('settings-hint').hidden).toBe(true);
    });
  });

  describe('_applyThemeAttr', () => {
    beforeEach(() => {
      settings.current = {
        theme: 'dark',
        interpolation: true,
        posMode: 'CALC',
        lang: 'de',
        showLocation: false,
      };
      document.documentElement.setAttribute('data-theme', '');
      var existing = document.getElementById('meta-theme-color');
      if (existing) existing.remove();
    });

    it('sets data-theme attribute and updates meta theme-color for dark', () => {
      var meta = document.createElement('meta');
      meta.id = 'meta-theme-color';
      meta.setAttribute('name', 'theme-color');
      meta.content = '';
      document.head.appendChild(meta);
      settings.current.theme = 'dark';
      settings._applyThemeAttr();
      expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
      expect(document.getElementById('meta-theme-color').content).toBe('#0a0e1a');
    });

    it('updates meta theme-color for light theme', () => {
      var meta = document.createElement('meta');
      meta.id = 'meta-theme-color';
      meta.setAttribute('name', 'theme-color');
      meta.content = '';
      document.head.appendChild(meta);
      settings.current.theme = 'light';
      settings._applyThemeAttr();
      expect(document.documentElement.getAttribute('data-theme')).toBe('light');
      expect(document.getElementById('meta-theme-color').content).toBe('#f5f6fa');
    });

    it('does not throw when meta-theme-color element is absent', () => {
      settings.current.theme = 'dark';
      expect(function () {
        settings._applyThemeAttr();
      }).not.toThrow();
      expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    });
  });

  describe('_applyPosModeConstraint', () => {
    beforeEach(() => {
      settings.current = {
        theme: 'dark',
        interpolation: true,
        posMode: 'CALC',
        lang: 'de',
        showLocation: false,
      };
      settings._userInterpolation = true;
      document.body.innerHTML =
        '<div id="setting-interpolation">' +
        '<button class="settings-opt" data-value="on"></button>' +
        '<button class="settings-opt" data-value="off"></button>' +
        '</div>' +
        '<div id="hint-animation-disabled" hidden></div>';
    });

    it('does not throw when the interpolation group and hint are absent', () => {
      // b115 + b117 else-arms: neither #setting-interpolation nor
      // #hint-animation-disabled in the DOM. Still updates current state.
      document.body.innerHTML = '';
      settings.current.posMode = 'REPORT_ONLY';
      expect(function () {
        settings._applyPosModeConstraint();
      }).not.toThrow();
      expect(settings.current.interpolation).toBe(false);
    });

    it('disables interpolation when posMode is REPORT_ONLY', () => {
      settings.current.posMode = 'REPORT_ONLY';
      settings._applyPosModeConstraint();
      expect(settings.current.interpolation).toBe(false);
      var group = document.getElementById('setting-interpolation');
      expect(group.getAttribute('aria-disabled')).toBe('true');
      var hint = document.getElementById('hint-animation-disabled');
      expect(hint.hidden).toBe(false);
    });

    it('enables interpolation when posMode is CALC', () => {
      settings.current.posMode = 'CALC';
      settings._applyPosModeConstraint();
      expect(settings.current.interpolation).toBe(true);
      var group = document.getElementById('setting-interpolation');
      expect(group.getAttribute('aria-disabled')).toBe('false');
    });

    it('cancels animation frames and snaps markers when REPORT_ONLY', () => {
      var cafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(function () {});
      var snapped = null;
      var entryWithFrame = {
        _animFrame: 42,
        data: { lat: 49.34, lon: 8.66 },
        marker: {
          setLatLng: function (latLng) {
            snapped = latLng;
          },
        },
      };
      var entryWithoutFrame = {
        _animFrame: null,
        data: { lat: 49.35, lon: 8.67 },
        marker: { setLatLng: function () {} },
      };
      var entryNoData = {
        _animFrame: 7,
        data: null,
        marker: {
          setLatLng: function () {
            throw new Error('should not be called');
          },
        },
      };
      state.vehicles.clear();
      state.vehicles.set('v1', entryWithFrame);
      state.vehicles.set('v2', entryWithoutFrame);
      state.vehicles.set('v3', entryNoData);

      settings.current.posMode = 'REPORT_ONLY';
      settings._applyPosModeConstraint();

      expect(cafSpy).toHaveBeenCalledWith(42);
      expect(cafSpy).toHaveBeenCalledWith(7);
      expect(entryWithFrame._animFrame).toBeNull();
      expect(entryNoData._animFrame).toBeNull();
      expect(snapped).toEqual([49.34, 8.66]);

      state.vehicles.clear();
      cafSpy.mockRestore();
    });
  });

  describe('applyTileLayers', () => {
    it('removes the OSM fallback layer when it is present', () => {
      // b108 true-arm: state.map.hasLayer(state._osmFallback) === true.
      var removed = [];
      var added = false;
      var newLayer = {
        addTo: function () {
          added = true;
        },
      };
      var oldLayer = {};
      var fallback = {};
      state._osmFallback = fallback;
      state.map = {
        hasLayer: function (l) {
          // new layer not present (so we proceed), fallback present.
          return l === fallback;
        },
        removeLayer: function (l) {
          removed.push(l);
        },
      };
      state.darkTileLayer = newLayer;
      state.lightTileLayer = oldLayer;
      settings.current = { theme: 'dark' };
      settings.applyTileLayers();
      expect(removed).toContain(fallback);
      expect(added).toBe(true);
      state._osmFallback = null;
    });

    it('returns early when no map', () => {
      state.map = null;
      settings.current = { theme: 'dark' };
      settings.applyTileLayers();
    });

    it('adds new layer and schedules old removal', () => {
      vi.useFakeTimers();
      var added = false,
        removed = false;
      var mockLayer = {
        addTo: function () {
          added = true;
        },
        once: function (ev, fn) {
          fn();
        },
      };
      var oldLayer = {};
      state.map = {
        hasLayer: function (l) {
          return l === oldLayer;
        },
        removeLayer: function () {
          removed = true;
        },
      };
      state.darkTileLayer = mockLayer;
      state.lightTileLayer = oldLayer;
      settings.current = { theme: 'dark' };
      settings.applyTileLayers();
      expect(added).toBe(true);
      expect(removed).toBe(true);
      vi.useRealTimers();
    });
  });

  describe('init', () => {
    beforeEach(() => {
      document.documentElement.setAttribute('data-theme', '');
      document.documentElement.lang = '';
    });

    it('initializes with defaults when nothing stored', () => {
      settings.init();
      expect(settings.current.posMode).toBe('CALC');
      expect(settings.current.interpolation).toBe(true);
    });

    it('detects browser language preference', () => {
      settings.init();
      var expected = (navigator.language || 'de').toLowerCase().startsWith('en') ? 'en' : 'de';
      expect(settings.current.lang).toBe(expected);
    });

    it('merges stored settings with defaults', () => {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ theme: 'light', lang: 'en' }));
      settings.init();
      expect(settings.current.theme).toBe('light');
      expect(settings.current.lang).toBe('en');
    });

    it('sets data-theme attribute on documentElement', () => {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ theme: 'dark' }));
      settings.init();
      expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    });

    it('sets document lang from settings', () => {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ lang: 'de' }));
      settings.init();
      expect(document.documentElement.lang).toBe('de');
    });

    it('disables interpolation when prefers-reduced-motion matches and no stored value', () => {
      var origMM = window.matchMedia;
      window.matchMedia = function (q) {
        if (q === '(prefers-reduced-motion: reduce)') return { matches: true };
        return { matches: false };
      };
      try {
        settings.init();
        expect(settings.current.interpolation).toBe(false);
      } finally {
        window.matchMedia = origMM;
      }
    });

    it('honors stored interpolation over prefers-reduced-motion', () => {
      var origMM = window.matchMedia;
      window.matchMedia = function (q) {
        if (q === '(prefers-reduced-motion: reduce)') return { matches: true };
        return { matches: false };
      };
      try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify({ interpolation: true }));
        settings.init();
        expect(settings.current.interpolation).toBe(true);
      } finally {
        window.matchMedia = origMM;
      }
    });

    it('falls back to light theme when prefers-color-scheme is light and nothing stored', () => {
      var origMM = window.matchMedia;
      window.matchMedia = function (q) {
        if (q === '(prefers-color-scheme: light)') return { matches: true };
        return { matches: false };
      };
      try {
        settings.init();
        expect(settings.current.theme).toBe('light');
      } finally {
        window.matchMedia = origMM;
      }
    });

    it('defaults lang to "de" when navigator.language is empty/missing', () => {
      var origNav = Object.getOwnPropertyDescriptor(navigator, 'language');
      try {
        Object.defineProperty(navigator, 'language', { value: '', configurable: true });
        settings.init();
        expect(settings.current.lang).toBe('de');
      } finally {
        if (origNav) {
          Object.defineProperty(navigator, 'language', origNav);
        }
      }
    });
  });

  describe('getDelayClass', () => {
    it('returns nodata for null/undefined', () => {
      expect(getDelayClass(null)).toBe('nodata');
      expect(getDelayClass(undefined)).toBe('nodata');
    });

    it('returns early for delay <= -2', () => {
      expect(getDelayClass(-2)).toBe('early');
      expect(getDelayClass(-3)).toBe('early');
      expect(getDelayClass(-10)).toBe('early');
    });

    it('returns ontime for delay between -1 and 2', () => {
      expect(getDelayClass(-1)).toBe('ontime');
      expect(getDelayClass(0)).toBe('ontime');
      expect(getDelayClass(2)).toBe('ontime');
    });

    it('returns delayed for delay between 3 and 5', () => {
      expect(getDelayClass(3)).toBe('delayed');
      expect(getDelayClass(5)).toBe('delayed');
    });

    it('returns major-delay for delay > 5', () => {
      expect(getDelayClass(6)).toBe('major-delay');
      expect(getDelayClass(60)).toBe('major-delay');
    });
  });

  describe('getDelayText', () => {
    beforeEach(() => {
      if (!settings.current) settings.init();
    });

    it('returns translation for null/undefined', () => {
      expect(typeof getDelayText(null)).toBe('string');
      expect(getDelayText(null).length).toBeGreaterThan(0);
      expect(typeof getDelayText(undefined)).toBe('string');
    });

    it('returns ±0 for zero delay', () => {
      expect(getDelayText(0)).toBe('±0');
    });

    it('formats positive delay with + prefix', () => {
      expect(getDelayText(3)).toBe('+3 min');
      expect(getDelayText(15)).toBe('+15 min');
    });

    it('formats negative delay without extra sign', () => {
      expect(getDelayText(-2)).toBe('-2 min');
    });
  });

  describe('decodePolyline', () => {
    it('decodes a simple polyline string', () => {
      // Encoded "_p~iF~ps|U_ulLnnqC_mqNvxq`@" — Google's standard example
      var pts = decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
      expect(pts.length).toBe(3);
      expect(pts[0][0]).toBeCloseTo(38.5, 1);
      expect(pts[0][1]).toBeCloseTo(-120.2, 1);
    });

    it('returns empty array for empty input', () => {
      expect(decodePolyline('')).toEqual([]);
    });

    it('uses custom precision when provided', () => {
      var pts = decodePolyline('_p~iF~ps|U', 1e6);
      expect(pts.length).toBe(1);
      expect(pts[0][0]).toBeCloseTo(3.85, 1);
    });

    it('decodes negative lat with positive lng (odd-lat, even-lng branches)', () => {
      // "@C" -> dlat=-1, dlng=2 (positive lat-component negative; lng positive)
      var pts = decodePolyline('@C');
      expect(pts.length).toBe(1);
      expect(pts[0][0]).toBeCloseTo(-0.00001, 5);
      expect(pts[0][1]).toBeCloseTo(0.00002, 5);
    });
  });

  describe('applyI18n', () => {
    beforeEach(() => {
      if (!settings.current) settings.init();
    });

    it('applies textContent, placeholder, and aria-label translations', () => {
      var root = document.createElement('div');
      root.innerHTML =
        '<span data-i18n="no_realtime"></span>' +
        '<input data-i18n-placeholder="no_realtime" />' +
        '<button data-i18n-aria="no_realtime"></button>';
      document.body.appendChild(root);
      try {
        applyI18n(root);
        var span = root.querySelector('[data-i18n]');
        var input = root.querySelector('[data-i18n-placeholder]');
        var btn = root.querySelector('[data-i18n-aria]');
        expect(span.textContent.length).toBeGreaterThan(0);
        expect(input.placeholder.length).toBeGreaterThan(0);
        expect(btn.getAttribute('aria-label').length).toBeGreaterThan(0);
      } finally {
        root.remove();
      }
    });

    it('falls back to "de" lang when settings.current is unset', () => {
      var saved = settings.current;
      settings.current = null;
      try {
        var root = document.createElement('div');
        applyI18n(root);
        expect(document.documentElement.lang).toBe('de');
      } finally {
        settings.current = saved;
      }
    });
  });

  describe('settings._flushSave error handling', () => {
    beforeEach(() => {
      settings.current = {
        theme: 'dark',
        interpolation: true,
        posMode: 'CALC',
        lang: 'de',
        showLocation: false,
      };
      settings._userInterpolation = true;
    });

    it('swallows localStorage errors when flushing', () => {
      vi.useFakeTimers();
      try {
        settings._save();
        var setSpy = vi.spyOn(localStorage, 'setItem').mockImplementation(function () {
          throw new Error('quota exceeded');
        });
        expect(function () {
          settings._flushSave();
        }).not.toThrow();
        setSpy.mockRestore();
      } finally {
        vi.useRealTimers();
      }
    });

    it('is a no-op when there is no pending timer', () => {
      settings._saveTimer = null;
      var setSpy = vi.spyOn(localStorage, 'setItem');
      settings._flushSave();
      expect(setSpy).not.toHaveBeenCalled();
      setSpy.mockRestore();
    });
  });

  describe('applyTileLayers theme branches', () => {
    afterEach(() => {
      state.map = null;
      state.lightTileLayer = null;
      state.darkTileLayer = null;
    });

    it('adds light layer when theme is light', () => {
      vi.useFakeTimers();
      try {
        var added = false;
        var lightLayer = {
          addTo: function () {
            added = true;
          },
          once: function () {},
        };
        var darkLayer = {};
        state.map = {
          hasLayer: function () {
            return false;
          },
          removeLayer: function () {},
        };
        state.lightTileLayer = lightLayer;
        state.darkTileLayer = darkLayer;
        settings.current = { theme: 'light' };
        settings.applyTileLayers();
        expect(added).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('returns early when new layer is already present', () => {
      var lightLayer = {
        addTo: function () {
          throw new Error('should not be called');
        },
        once: function () {},
      };
      var darkLayer = {};
      state.map = {
        hasLayer: function (l) {
          return l === lightLayer;
        },
        removeLayer: function () {},
      };
      state.lightTileLayer = lightLayer;
      state.darkTileLayer = darkLayer;
      settings.current = { theme: 'light' };
      expect(function () {
        settings.applyTileLayers();
      }).not.toThrow();
    });
  });

  describe('t() i18n helper', () => {
    it('returns key when no translation table entry exists in fallback either', () => {
      if (!settings.current) settings.init();
      var origI18N = window.I18N;
      window.I18N = { de: {}, en: {} };
      try {
        expect(t('missing_key_xyz')).toBe('missing_key_xyz');
      } finally {
        window.I18N = origI18N;
      }
    });

    it('substitutes parameters into translation strings', () => {
      if (!settings.current) settings.init();
      var origI18N = window.I18N;
      window.I18N = { de: { greet: 'Hallo {name}!' }, en: { greet: 'Hello {name}!' } };
      try {
        var prevLang = settings.current.lang;
        settings.current.lang = 'de';
        try {
          expect(t('greet', { name: 'World' })).toBe('Hallo World!');
        } finally {
          settings.current.lang = prevLang;
        }
      } finally {
        window.I18N = origI18N;
      }
    });

    it('falls back to "de" lang when settings.current is missing', () => {
      var saved = settings.current;
      settings.current = null;
      try {
        // Should not throw
        var result = t('no_realtime');
        expect(typeof result).toBe('string');
      } finally {
        settings.current = saved;
      }
    });

    it('falls back to "de" table when requested lang has no entry', () => {
      if (!settings.current) settings.init();
      var origI18N = window.I18N;
      window.I18N = { de: { foo: 'bar-de' }, en: {} };
      try {
        var prevLang = settings.current.lang;
        settings.current.lang = 'en';
        try {
          // 'foo' missing in 'en' -> falls through to 'de' table
          expect(t('foo')).toBe('bar-de');
        } finally {
          settings.current.lang = prevLang;
        }
      } finally {
        window.I18N = origI18N;
      }
    });

    it('falls back to "de" when lang is missing from I18N entirely', () => {
      if (!settings.current) settings.init();
      var origI18N = window.I18N;
      window.I18N = { de: { foo: 'bar-de' } };
      try {
        var prevLang = settings.current.lang;
        settings.current.lang = 'zz';
        try {
          expect(t('foo')).toBe('bar-de');
        } finally {
          settings.current.lang = prevLang;
        }
      } finally {
        window.I18N = origI18N;
      }
    });
  });

  describe('extractHafasMessages misc branches', () => {
    it('skips messages with non-REM/HIM type', () => {
      var result = extractHafasMessages({ remL: [], himL: [] }, [{ type: 'OTHER' }], []);
      expect(result.journeyLevel).toEqual([]);
      expect(result.perStopByLocX).toEqual({});
    });

    it('returns empty when msgL is missing', () => {
      var result = extractHafasMessages({}, null, []);
      expect(result.journeyLevel).toEqual([]);
    });
  });

  describe('formatTime offset branches', () => {
    it('returns empty for non-numeric offset prefix', () => {
      expect(formatTime('XX134500')).toBe('');
    });

    it('returns empty for non-numeric hour after offset', () => {
      // 8 chars, offset='01', hh='XX'
      expect(formatTime('01XX0000')).toBe('');
    });
  });
});

// === Connected Clients header ===
// The X-Client-Id header was an artefact of the UUID-keyed connected-clients
// counter; both are gone since the polling-to-SSE switch. Counter is now
// derived from len(SubscriberRegistry) server-side.

// === trackedFetch — transparent window.fetch wrapper for the debug dump ===
describe('trackedFetch', () => {
  let originalFetch;
  beforeEach(() => {
    originalFetch = window.fetch;
    window.fetch = vi.fn();
    state._fetchLog = [];
  });
  afterEach(() => {
    window.fetch = originalFetch;
    state._fetchLog = [];
  });

  it('records an "ok" entry and settles identically to window.fetch (2xx)', async () => {
    const resp = { ok: true, status: 200 };
    window.fetch.mockResolvedValue(resp);
    const p = trackedFetch('/api/x', { method: 'POST' });
    await expect(p).resolves.toBe(resp); // caller sees the ORIGINAL response
    const e = state._fetchLog[state._fetchLog.length - 1];
    expect(e.kind).toBe('ok');
    expect(e.status).toBe(200);
    expect(e.method).toBe('POST');
    expect(e.url).toBe('/api/x');
  });

  it('records an "http-error" entry for a non-ok response', async () => {
    window.fetch.mockResolvedValue({ ok: false, status: 503 });
    await trackedFetch('/api/y');
    const e = state._fetchLog[state._fetchLog.length - 1];
    expect(e.kind).toBe('http-error');
    expect(e.status).toBe(503);
    expect(e.method).toBe('GET'); // no opts → method defaults to GET
  });

  it('records an "abort" entry and re-rejects with the ORIGINAL error', async () => {
    const err = new Error('aborted');
    err.name = 'AbortError';
    window.fetch.mockRejectedValue(err);
    await expect(trackedFetch('/api/z')).rejects.toBe(err);
    const e = state._fetchLog[state._fetchLog.length - 1];
    expect(e.kind).toBe('abort');
    expect(e.status).toBe(0);
  });

  it('records a "network" entry for a generic rejection', async () => {
    window.fetch.mockRejectedValue(new Error('offline'));
    await expect(trackedFetch('/api/n')).rejects.toThrow('offline');
    const e = state._fetchLog[state._fetchLog.length - 1];
    expect(e.kind).toBe('network');
  });

  it('treats a falsy rejection reason as "network" (the e && ... false arm)', async () => {
    window.fetch.mockRejectedValue(null);
    await expect(trackedFetch('/api/null')).rejects.toBeNull();
    const e = state._fetchLog[state._fetchLog.length - 1];
    expect(e.kind).toBe('network');
  });

  it('caps the fetch-log ring at 60 entries', async () => {
    window.fetch.mockResolvedValue({ ok: true, status: 200 });
    state._fetchLog = Array.from({ length: 60 }, (_, i) => ({ ts: i, url: 'seed' }));
    await trackedFetch('/api/cap');
    expect(state._fetchLog).toHaveLength(60);
    expect(state._fetchLog[state._fetchLog.length - 1].url).toBe('/api/cap');
    expect(state._fetchLog[0].ts).toBe(1); // oldest seed shifted out
  });

  it('never turns a successful fetch into a rejection if the ring write throws', async () => {
    const resp = { ok: true, status: 200 };
    window.fetch.mockResolvedValue(resp);
    state._fetchLog = null; // .push throws → _recFetch swallows it
    await expect(trackedFetch('/api/guard')).resolves.toBe(resp);
  });
});
