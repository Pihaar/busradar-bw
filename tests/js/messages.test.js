import { describe, it, expect } from 'vitest';
import { extractHafasMessages, summarizeStopChanges, collapseReplacementStops } from './utils.js';

describe('extractHafasMessages', () => {
  function makeCommon(remL, himL) {
    return { remL: remL || [], himL: himL || [] };
  }

  function makeMsg(type, opts) {
    return Object.assign({ type: type }, opts);
  }

  it('returns empty for null/undefined inputs', () => {
    expect(extractHafasMessages(null, null, null)).toEqual({ journeyLevel: [], perStopByLocX: {} });
    expect(extractHafasMessages(undefined, undefined, undefined)).toEqual({
      journeyLevel: [],
      perStopByLocX: {},
    });
    expect(extractHafasMessages({}, [], [])).toEqual({ journeyLevel: [], perStopByLocX: {} });
  });

  it('filters IGNORE_CODES (ae, au, az, ai, ac, ib, ic, ad, ii, ij) case-insensitive', () => {
    var codes = [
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
      'AE',
      'Au',
      'IB',
      'AD',
      'II',
    ];
    var remL = codes.map(function (c) {
      return { code: c, txtN: 'text for ' + c };
    });
    var msgL = codes.map(function (_, i) {
      return makeMsg('REM', { remX: i });
    });
    var result = extractHafasMessages(makeCommon(remL), msgL, []);
    expect(result.journeyLevel).toHaveLength(0);
  });

  it('filters Fahrtart-classification text regardless of code', () => {
    // HAFAS rotates the code letters (ae → ad → …); guard by txtN pattern.
    var remL = [
      { code: 'xx', txtN: 'Fahrtart L' },
      { code: 'yy', txtN: 'Fahrtart X' },
      { code: 'zz', txtN: 'Fahrtart LS' },
      { code: 'qq', txtN: 'fahrtart LM' }, // case-insensitive
    ];
    var msgL = remL.map(function (_, i) {
      return makeMsg('REM', { remX: i });
    });
    var result = extractHafasMessages(makeCommon(remL), msgL, []);
    expect(result.journeyLevel).toHaveLength(0);
  });

  it('filters vehicle-dimension text regardless of code', () => {
    var remL = [
      { code: 'xx', txtN: 'Türbreite des Fahrzeugs in mm 1350' },
      { code: 'yy', txtN: 'Fahrzeugbreite in mm 2500' },
      { code: 'zz', txtN: 'Fahrzeuglänge IN MM 12000' },
    ];
    var msgL = remL.map(function (_, i) {
      return makeMsg('REM', { remX: i });
    });
    var result = extractHafasMessages(makeCommon(remL), msgL, []);
    expect(result.journeyLevel).toHaveLength(0);
  });

  it('filters "Ohne Einstiegshilfe" negative-accessibility text', () => {
    var remL = [{ code: 'xx', txtN: 'Ohne Einstiegshilfe' }];
    var msgL = [makeMsg('REM', { remX: 0 })];
    var result = extractHafasMessages(makeCommon(remL), msgL, []);
    expect(result.journeyLevel).toHaveLength(0);
  });

  it('keeps visible codes (BE, BR, text, KB, s)', () => {
    var remL = [
      { code: 'BE', txtN: 'Behindertengerecht' },
      { code: 'BR', txtN: 'Rollstuhlplatz' },
      {
        code: 'text.journeystop.product.or.direction.changes.journey.message',
        txtN: 'Linienänderung',
      },
      { code: 'KB', txtN: 'Klimaanlage' },
    ];
    var msgL = remL.map(function (_, i) {
      return makeMsg('REM', { remX: i });
    });
    var result = extractHafasMessages(makeCommon(remL), msgL, []);
    expect(result.journeyLevel).toHaveLength(4);
    expect(result.journeyLevel[0].text).toBe('Behindertengerecht');
  });

  it('labels known internal type I metadata, drops unknown internal entries', () => {
    var remL = [
      { type: 'I', code: 'RT', txtN: '38428' },
      { type: 'I', code: 'FD', txtN: '038428' },
      { type: 'I', code: 'KA', txtN: '0;0;0;0;0;0 (Bruchsal - Lingenfeld)' },
      { type: 'I', code: 'XX', txtN: 'not for users' },
    ];
    var msgL = remL.map(function (_, i) {
      return makeMsg('REM', { remX: i });
    });
    var result = extractHafasMessages(makeCommon(remL), msgL, []);
    expect(
      result.journeyLevel.map(function (m) {
        return m.text;
      }),
    ).toEqual([
      'Zugnummer: 38428',
      'Fahrzeugumlauf: 038428',
      'Kursabschnitt: 0;0;0;0;0;0 (Bruchsal - Lingenfeld)',
    ]);
  });

  it('truncates txtN > 500 chars (trim before slice)', () => {
    var longText = '  ' + 'A'.repeat(600) + '  ';
    var remL = [{ code: 'BE', txtN: longText }];
    var msgL = [makeMsg('REM', { remX: 0 })];
    var result = extractHafasMessages(makeCommon(remL), msgL, []);
    expect(result.journeyLevel[0].text.length).toBe(500);
    expect(result.journeyLevel[0].text).toBe('A'.repeat(500));
  });

  it('treats fLocX < 0 as journeyLevel', () => {
    var remL = [{ code: 'BE', txtN: 'test' }];
    var msgL = [makeMsg('REM', { remX: 0, fLocX: -1, tLocX: 5 })];
    var result = extractHafasMessages(makeCommon(remL), msgL, [{ locX: 0 }, { locX: 5 }]);
    expect(result.journeyLevel).toHaveLength(1);
    expect(Object.keys(result.perStopByLocX)).toHaveLength(0);
  });

  it('treats fLocX > tLocX as journeyLevel', () => {
    var remL = [{ code: 'BE', txtN: 'test' }];
    var msgL = [makeMsg('REM', { remX: 0, fLocX: 5, tLocX: 2 })];
    var result = extractHafasMessages(makeCommon(remL), msgL, [{ locX: 0 }, { locX: 10 }]);
    expect(result.journeyLevel).toHaveLength(1);
  });

  it('Rundkurs: firstLocX === lastLocX → journeyLevel', () => {
    var remL = [{ code: 'BE', txtN: 'test' }];
    var stopL = [{ locX: 3 }, { locX: 5 }, { locX: 3 }];
    var msgL = [makeMsg('REM', { remX: 0, fLocX: 3, tLocX: 3 })];
    var result = extractHafasMessages(makeCommon(remL), msgL, stopL);
    expect(result.journeyLevel).toHaveLength(1);
  });

  it('per-stop: scoped message placed at fLocX only', () => {
    var remL = [{ code: 'BE', txtN: 'platform change' }];
    var stopL = [{ locX: 0 }, { locX: 1 }, { locX: 2 }, { locX: 3 }];
    var msgL = [makeMsg('REM', { remX: 0, fLocX: 1, tLocX: 2 })];
    var result = extractHafasMessages(makeCommon(remL), msgL, stopL);
    expect(result.journeyLevel).toHaveLength(0);
    expect(result.perStopByLocX[1]).toHaveLength(1);
    expect(result.perStopByLocX[1][0].text).toBe('platform change');
  });

  it('dedup by code+text for journey-level', () => {
    var remL = [{ code: 'BE', txtN: 'same text' }];
    var msgL = [makeMsg('REM', { remX: 0 }), makeMsg('REM', { remX: 0 })];
    var result = extractHafasMessages(makeCommon(remL), msgL, []);
    expect(result.journeyLevel).toHaveLength(1);
  });

  it('dedup by code+text for per-stop', () => {
    var remL = [{ code: 'BE', txtN: 'same text' }];
    var stopL = [{ locX: 0 }, { locX: 5 }];
    var msgL = [
      makeMsg('REM', { remX: 0, fLocX: 2, tLocX: 3 }),
      makeMsg('REM', { remX: 0, fLocX: 2, tLocX: 3 }),
    ];
    var result = extractHafasMessages(makeCommon(remL), msgL, stopL);
    expect(result.perStopByLocX[2]).toHaveLength(1);
  });

  it('HIM: extracts head text', () => {
    var himL = [{ head: 'Bauarbeiten Hauptstraße' }];
    var msgL = [makeMsg('HIM', { himX: 0 })];
    var result = extractHafasMessages(makeCommon([], himL), msgL, []);
    expect(result.journeyLevel).toHaveLength(1);
    expect(result.journeyLevel[0].text).toBe('Bauarbeiten Hauptstraße');
  });

  it('HIM: himX out of bounds → graceful skip', () => {
    var himL = [{ head: 'only one' }];
    var msgL = [makeMsg('HIM', { himX: 99 })];
    var result = extractHafasMessages(makeCommon([], himL), msgL, []);
    expect(result.journeyLevel).toHaveLength(0);
  });

  it('HIM: common.himL missing → graceful skip', () => {
    var msgL = [makeMsg('HIM', { himX: 0 })];
    var result = extractHafasMessages({}, msgL, []);
    expect(result.journeyLevel).toHaveLength(0);
  });

  it('REM: remX out of bounds → graceful skip', () => {
    var remL = [{ code: 'BE', txtN: 'only one' }];
    var msgL = [makeMsg('REM', { remX: 99 })];
    var result = extractHafasMessages(makeCommon(remL), msgL, []);
    expect(result.journeyLevel).toHaveLength(0);
  });

  it('strips control characters (0x00-0x1F, 0x7F)', () => {
    var remL = [{ code: 'BE', txtN: 'Hello\x00World\x1F!\x7F' }];
    var msgL = [makeMsg('REM', { remX: 0 })];
    var result = extractHafasMessages(makeCommon(remL), msgL, []);
    expect(result.journeyLevel[0].text).toBe('Hello World !');
  });

  it('skips whitespace-only text', () => {
    var remL = [{ code: 'BE', txtN: '   \t  ' }];
    var msgL = [makeMsg('REM', { remX: 0 })];
    var result = extractHafasMessages(makeCommon(remL), msgL, []);
    expect(result.journeyLevel).toHaveLength(0);
  });

  it('handles code: null and code: 0 without TypeError', () => {
    var remL = [
      { code: null, txtN: 'null code' },
      { code: 0, txtN: 'zero code' },
    ];
    var msgL = [makeMsg('REM', { remX: 0 }), makeMsg('REM', { remX: 1 })];
    var result = extractHafasMessages(makeCommon(remL), msgL, []);
    expect(result.journeyLevel).toHaveLength(2);
  });

  it('skips REM with no txtN', () => {
    var remL = [{ code: 'BE' }];
    var msgL = [makeMsg('REM', { remX: 0 })];
    var result = extractHafasMessages(makeCommon(remL), msgL, []);
    expect(result.journeyLevel).toHaveLength(0);
  });

  it('appends a second distinct scoped message to an existing per-stop bucket', () => {
    // b82 false-arm: two DIFFERENT messages both scoped to the same fLocX.
    // The first creates perStopByLocX[1]; the second finds it already present
    // (dedup does not fire — distinct code+text) and pushes onto it.
    var remL = [
      { code: 'BE', txtN: 'platform change A' },
      { code: 'BR', txtN: 'platform change B' },
    ];
    var stopL = [{ locX: 0 }, { locX: 1 }, { locX: 2 }, { locX: 3 }];
    var msgL = [
      makeMsg('REM', { remX: 0, fLocX: 1, tLocX: 2 }),
      makeMsg('REM', { remX: 1, fLocX: 1, tLocX: 2 }),
    ];
    var result = extractHafasMessages(makeCommon(remL), msgL, stopL);
    expect(result.perStopByLocX[1]).toHaveLength(2);
    expect(result.perStopByLocX[1][0].text).toBe('platform change A');
    expect(result.perStopByLocX[1][1].text).toBe('platform change B');
  });

  it('summarizeStopChanges lists cancelled and added names once', () => {
    var common = { locL: [{ name: 'A' }, { name: 'B' }] };
    var stopL = [
      { locX: 0, dCncl: true },
      { locX: 0, aCncl: true },
      { locX: 1, isAdd: true },
      { locX: 1, isAdd: true },
      { locX: 99 },
      null,
    ];
    expect(summarizeStopChanges(common, stopL)).toEqual({
      cancelled: ['A'],
      additional: ['B'],
      replaced: [],
    });
  });

  it('summarizeStopChanges flags a cancelled stop with an added replacement', () => {
    var common = { locL: [{ name: 'A' }] };
    var stopL = [
      { locX: 0, dCncl: true },
      { locX: 0, isAdd: true },
    ];
    expect(summarizeStopChanges(common, stopL)).toEqual({
      cancelled: ['A'],
      additional: ['A'],
      replaced: ['A'],
    });
  });

  it('summarizeStopChanges tolerates missing common/stop data and nameless stops', () => {
    expect(summarizeStopChanges(null, null)).toEqual({
      cancelled: [],
      additional: [],
      replaced: [],
    });
    expect(summarizeStopChanges({ locL: [] }, [{ locX: 0, dCncl: true }])).toEqual({
      cancelled: [],
      additional: [],
      replaced: [],
    });
  });

  it('collapseReplacementStops merges cancelled+added pairs into changed stops', () => {
    var common = { locL: [{ name: 'A' }, { name: 'B' }, { name: 'C' }, { name: 'D' }] };
    var added = { locX: 1, dTimeS: '104800', isAdd: true };
    var stopL = [
      { locX: 0, dTimeS: '100000' },
      { locX: 1, dTimeS: '104400', dCncl: true, aCncl: true },
      added,
      { locX: 2, dTimeS: '110000', dCncl: true },
      { locX: 3, dTimeS: '120000', isAdd: true },
      null,
      { locX: 99 },
    ];
    var out = collapseReplacementStops(common, stopL);
    expect(out.map((s) => s && s.locX)).toEqual([0, 1, 2, 3, null, 99]);
    expect(out[1].isChanged).toBe(true);
    expect(out[1].isAdd).toBe(true);
    expect(out[1].dTimeS).toBe('104800');
    expect(added.isChanged).toBeUndefined();
    expect(out[2].dCncl).toBe(true);
    expect(out[3].isChanged).toBeUndefined();
  });

  it('collapseReplacementStops pairs one added stop once and prefers the nearest add', () => {
    var common = { locL: [{ name: 'A' }] };
    var out1 = collapseReplacementStops(common, [
      { locX: 0, dCncl: true },
      { locX: 0, dCncl: true },
      { locX: 0, isAdd: true },
    ]);
    // first cancel pairs with the only add; second cancel stays cancelled.
    expect(out1.map((s) => [s.locX, !!s.isChanged, !!s.dCncl, !!s.isAdd])).toEqual([
      [0, false, true, false],
      [0, true, false, true],
    ]);
    var out2 = collapseReplacementStops(common, [
      { locX: 0, dCncl: true },
      { locX: 0, isAdd: true },
      { locX: 0, isAdd: true },
    ]);
    // nearest add is changed; the other remains a genuine additional stop.
    expect(out2.map((s) => [s.locX, !!s.isChanged, !!s.isAdd])).toEqual([
      [0, true, true],
      [0, false, true],
    ]);
    expect(collapseReplacementStops(null, null)).toEqual([]);
  });

  it('non-Rundkurs, fLocX <= firstLocX but tLocX < lastLocX → per-stop (right && arm)', () => {
    // firstLocX !== lastLocX (linear route), so the journey-wide test uses
    // `msg.fLocX <= firstLocX && msg.tLocX >= lastLocX`. The left side is TRUE
    // here, forcing evaluation of the right side, which is FALSE → the message
    // is scoped to a stop rather than journey-wide.
    var remL = [{ code: 'BE', txtN: 'partial cover' }];
    var stopL = [{ locX: 2 }, { locX: 3 }, { locX: 4 }, { locX: 8 }];
    // fLocX=1 <= firstLocX=2 (true) AND tLocX=5 >= lastLocX=8 (false) → scoped
    var msgL = [makeMsg('REM', { remX: 0, fLocX: 1, tLocX: 5 })];
    var result = extractHafasMessages(makeCommon(remL), msgL, stopL);
    expect(result.journeyLevel).toHaveLength(0);
    expect(result.perStopByLocX[1]).toHaveLength(1);
    expect(result.perStopByLocX[1][0].text).toBe('partial cover');
  });
});
