import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeDeepLink } from '../../src/main/desktopSessions';
import { SessionIndexer } from '../../src/main/indexer';
import { SID, writeFixture } from '../fixtures/build';

let home: string;
let desk: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cvis-idx-'));
  desk = fs.mkdtempSync(path.join(os.tmpdir(), 'cvis-desk-'));
  process.env.CLAUDE_VIS_HOME = home;
  process.env.CLAUDE_VIS_DESKTOP_DIR = desk;
});
afterEach(() => {
  delete process.env.CLAUDE_VIS_HOME;
  delete process.env.CLAUDE_VIS_DESKTOP_DIR;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(desk, { recursive: true, force: true });
});

/** subagent files written just now would count as activity; make them old */
function ageTree(dir: string) {
  const old = new Date('2026-10-01T10:05:00Z');
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) fs.utimesSync(path.join(e.parentPath, e.name), old, old);
}

describe('session index', () => {
  it('lists sessions from several roots and keeps the newest file per id', async () => {
    // a fake HOME with ~/.claude and a Kiln account folder
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cvis-home-'));
    const primary = path.join(fakeHome, '.claude');
    const acct = path.join(fakeHome, '.kiln', 'claude-accounts', 'acct');
    const env = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CONFIG: process.env.CLAUDE_CONFIG_DIR };
    try {
      const put = (root: string, id: string, at: number) => {
        const d = path.join(root, 'projects', '-proj');
        fs.mkdirSync(d, { recursive: true });
        const f = path.join(d, `${id}.jsonl`);
        fs.writeFileSync(f, JSON.stringify({ type: 'user', sessionId: id, timestamp: new Date().toISOString(), message: { content: 'hi ' + id } }) + '\n');
        fs.utimesSync(f, new Date(at), new Date(at));
        return f;
      };
      const now = Date.now();
      put(primary, 'one', now - 5000);
      put(primary, 'dup', now - 9000);
      const newer = put(acct, 'dup', now - 1000);
      delete process.env.CLAUDE_VIS_HOME;
      delete process.env.CLAUDE_CONFIG_DIR;
      process.env.HOME = fakeHome;
      process.env.USERPROFILE = fakeHome;
      const idx = new SessionIndexer();
      expect((await idx.scan()).map((s) => s.id).sort()).toEqual(['dup', 'one']);
      // an account folder created after launch is found on the next scan
      put(acct, 'two', now - 4000);
      const list = await idx.scan();
      expect(list.map((s) => s.id).sort()).toEqual(['dup', 'one', 'two']);
      expect(list.find((s) => s.id === 'dup')?.file).toBe(newer);
      expect(await idx.locate('two')).toBe(path.join(acct, 'projects', '-proj', 'two.jsonl'));
    } finally {
      process.env.HOME = env.HOME;
      if (env.USERPROFILE === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = env.USERPROFILE;
      if (env.CONFIG !== undefined) process.env.CLAUDE_CONFIG_DIR = env.CONFIG;
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('does not call a session live just because its file was touched', async () => {
    const { mainFile, sessionDir } = writeFixture(home);
    ageTree(sessionDir);
    // the desktop app appends untimestamped bookkeeping to old transcripts, bumping mtime
    fs.appendFileSync(
      mainFile,
      JSON.stringify({ type: 'mode', mode: 'normal', sessionId: SID }) + '\n' + JSON.stringify({ type: 'atis-latch', atis: '', sessionId: SID }) + '\n',
    );
    const [s] = await new SessionIndexer().scan();
    expect(s.id).toBe(SID);
    expect(s.live).toBe(false);
    expect(s.mtime).toBeLessThan(Date.parse('2026-10-02T00:00:00Z')); // last real activity, not the touch
  });

  it('is live when a new timestamped line arrives', async () => {
    const { mainFile } = writeFixture(home);
    fs.appendFileSync(mainFile, JSON.stringify({ type: 'user', sessionId: SID, timestamp: new Date().toISOString(), message: { content: 'go on' } }) + '\n');
    const [s] = await new SessionIndexer().scan();
    expect(s.live).toBe(true);
  });

  it('maps transcripts to desktop sessions for deep links, with archive state', async () => {
    writeFixture(home);
    const d = path.join(desk, 'acct', 'org');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(
      path.join(d, 'local_abc-123.json'),
      JSON.stringify({ sessionId: 'local_abc-123', cliSessionId: SID, title: 'Desktop title', isArchived: true, lastActivityAt: Date.now() }),
    );
    const idx = new SessionIndexer();
    const [s] = await idx.scan();
    expect(s.desktopId).toBe('local_abc-123');
    expect(s.archived).toBe(true);
    expect(s.title).toBe('Desktop title');
    expect(s.live).toBe(true); // desktop lastActivityAt is real activity
    expect(claudeDeepLink(SID, idx.desktop.byCliId.get(SID))).toBe('claude://code/continue?session=local_abc-123');
    expect(claudeDeepLink('cli-only', undefined)).toBe('claude://resume?session=cli-only');
  });
});
