import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseSessionRecord, pickLive, procLive, type LiveSession } from '@core/liveSessions';
import { readLiveSessions } from '../../src/main/liveSessions';

describe('parseSessionRecord', () => {
  it('parses a valid record', () => {
    const rec = parseSessionRecord({
      pid: 70013,
      sessionId: '77327a2d-55f0-4cd9-bd08-1f132313861f',
      cwd: '/Users/x/proj',
      startedAt: 1796844346939,
      kind: 'interactive',
      entrypoint: 'cli',
      status: 'busy',
      updatedAt: 1796852463198,
      statusUpdatedAt: 1796852463198,
    });
    expect(rec).toEqual({
      pid: 70013,
      sessionId: '77327a2d-55f0-4cd9-bd08-1f132313861f',
      status: 'busy',
      updatedAt: 1796852463198,
      statusUpdatedAt: 1796852463198,
      cwd: '/Users/x/proj',
      kind: 'interactive',
      entrypoint: 'cli',
    });
  });

  it('defaults missing numbers to 0 and strings to null', () => {
    const rec = parseSessionRecord({ pid: 1, sessionId: 'abc' });
    expect(rec).toEqual({
      pid: 1,
      sessionId: 'abc',
      status: 'unknown',
      updatedAt: 0,
      statusUpdatedAt: 0,
      cwd: null,
      kind: null,
      entrypoint: null,
    });
  });

  it('maps empty status to "unknown"', () => {
    const rec = parseSessionRecord({ pid: 1, sessionId: 'abc', status: '' });
    expect(rec?.status).toBe('unknown');
  });

  it('returns null for non-positive or non-integer pid', () => {
    expect(parseSessionRecord({ pid: 0, sessionId: 'a' })).toBeNull();
    expect(parseSessionRecord({ pid: -1, sessionId: 'a' })).toBeNull();
    expect(parseSessionRecord({ pid: 1.5, sessionId: 'a' })).toBeNull();
    expect(parseSessionRecord({ pid: '1', sessionId: 'a' })).toBeNull();
  });

  it('returns null for empty or missing sessionId', () => {
    expect(parseSessionRecord({ pid: 1, sessionId: '' })).toBeNull();
    expect(parseSessionRecord({ pid: 1 })).toBeNull();
  });

  it('returns null for non-object input', () => {
    expect(parseSessionRecord(null)).toBeNull();
    expect(parseSessionRecord(42)).toBeNull();
    expect(parseSessionRecord('hello')).toBeNull();
    expect(parseSessionRecord([])).toBeNull();
  });
});

describe('pickLive', () => {
  const mkRec = (sessionId: string, pid: number, alive: boolean, updatedAt: number): LiveSession => ({
    pid,
    sessionId,
    status: 'idle',
    updatedAt,
    statusUpdatedAt: updatedAt,
    cwd: null,
    kind: null,
    entrypoint: null,
    alive,
  });

  it('prefers the alive record over a dead one', () => {
    const dead = mkRec('s1', 100, false, 500);
    const alive = mkRec('s1', 200, true, 100);
    const map = pickLive([dead, alive]);
    expect(map.get('s1')?.pid).toBe(200);
  });

  it('prefers the newer updatedAt when both are alive', () => {
    const older = mkRec('s1', 100, true, 200);
    const newer = mkRec('s1', 200, true, 800);
    const map = pickLive([older, newer]);
    expect(map.get('s1')?.pid).toBe(200);
  });

  it('prefers the newer updatedAt when both are dead', () => {
    const older = mkRec('s1', 100, false, 200);
    const newer = mkRec('s1', 200, false, 800);
    const map = pickLive([newer, older]);
    expect(map.get('s1')?.pid).toBe(200);
  });

  it('keeps a single record for a unique sessionId', () => {
    const map = pickLive([mkRec('s1', 1, true, 100)]);
    expect(map.size).toBe(1);
    expect(map.get('s1')?.pid).toBe(1);
  });
});

describe('readLiveSessions', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvis-live-'));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const alwaysAlive = () => true;

  it('reads valid sessions/<pid>.json files', () => {
    const sessionsDir = path.join(tmp, 'sessions');
    fs.mkdirSync(sessionsDir);
    const data = {
      pid: 1234,
      sessionId: 'aaa-bbb-ccc',
      status: 'busy',
      updatedAt: 1000,
      statusUpdatedAt: 1000,
      cwd: '/tmp',
      kind: 'interactive',
      entrypoint: 'cli',
    };
    fs.writeFileSync(path.join(sessionsDir, '1234.json'), JSON.stringify(data));

    const map = readLiveSessions([tmp], alwaysAlive);
    expect(map.size).toBe(1);
    const rec = map.get('aaa-bbb-ccc');
    expect(rec?.pid).toBe(1234);
    expect(rec?.status).toBe('busy');
    expect(rec?.alive).toBe(true);
  });

  it('ignores .key files and non-numeric json files', () => {
    const sessionsDir = path.join(tmp, 'sessions');
    fs.mkdirSync(sessionsDir);
    fs.writeFileSync(path.join(sessionsDir, '5678.abcdef.key'), 'some key data');
    fs.writeFileSync(path.join(sessionsDir, 'notes.json'), '{}');

    const map = readLiveSessions([tmp], alwaysAlive);
    expect(map.size).toBe(0);
  });

  it('silently skips garbage json files', () => {
    const sessionsDir = path.join(tmp, 'sessions');
    fs.mkdirSync(sessionsDir);
    fs.writeFileSync(path.join(sessionsDir, '9999.json'), 'not json at all {{{');

    const map = readLiveSessions([tmp], alwaysAlive);
    expect(map.size).toBe(0);
  });

  it('skips missing sessions directory', () => {
    const map = readLiveSessions([tmp], alwaysAlive);
    expect(map.size).toBe(0);
  });

  it('handles multiple homes, skipping the one that does not exist', () => {
    const home1 = path.join(tmp, 'home1');
    const sessionsDir = path.join(home1, 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const data = {
      pid: 42,
      sessionId: 'x',
      status: 'idle',
      updatedAt: 500,
      statusUpdatedAt: 500,
      cwd: null,
      kind: null,
      entrypoint: null,
    };
    fs.writeFileSync(path.join(sessionsDir, '42.json'), JSON.stringify(data));

    const missingHome = path.join(tmp, 'does-not-exist');
    const map = readLiveSessions([missingHome, home1], alwaysAlive);
    expect(map.size).toBe(1);
    expect(map.get('x')?.pid).toBe(42);
  });

  it('marks dead sessions correctly via a fake isAlive', () => {
    const sessionsDir = path.join(tmp, 'sessions');
    fs.mkdirSync(sessionsDir);
    const data = {
      pid: 7777,
      sessionId: 'dead-session',
      status: 'idle',
      updatedAt: 200,
      statusUpdatedAt: 200,
      cwd: null,
      kind: null,
      entrypoint: null,
    };
    fs.writeFileSync(path.join(sessionsDir, '7777.json'), JSON.stringify(data));

    const map = readLiveSessions([tmp], () => false);
    const rec = map.get('dead-session');
    expect(rec?.alive).toBe(false);
  });
});

describe('procLive', () => {
  const MIN = 60_000;
  it('keeps busy sessions live however old', () => {
    expect(procLive('busy', 0, 3 * 24 * 60 * MIN, 10 * MIN)).toBe(true);
  });
  it('keeps recently idle sessions live', () => {
    expect(procLive('idle', 100 * MIN, 105 * MIN, 10 * MIN)).toBe(true);
  });
  it('drops sessions idle past the live window', () => {
    expect(procLive('idle', 0, 3 * 24 * 60 * MIN, 10 * MIN)).toBe(false);
  });
});
