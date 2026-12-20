import { describe, it, expect, beforeEach } from 'vitest';
import { state, findVehicleEntry } from '../../static/state.js';

describe('findVehicleEntry', () => {
  beforeEach(() => {
    state.vehicles = new Map();
    state.trains = new Map();
  });

  it('returns null without a JID', () => {
    expect(findVehicleEntry(null)).toBeNull();
    expect(findVehicleEntry('')).toBeNull();
  });

  it('finds a bus entry in state.vehicles', () => {
    const entry = { data: { line: '721' } };
    state.vehicles.set('B1', entry);
    expect(findVehicleEntry('B1')).toBe(entry);
  });

  it('finds a train entry in state.trains', () => {
    const entry = { data: { line: 'S3' } };
    state.trains.set('T1', entry);
    expect(findVehicleEntry('T1')).toBe(entry);
  });

  it('returns null when neither map contains the JID', () => {
    expect(findVehicleEntry('UNKNOWN')).toBeNull();
  });
});
