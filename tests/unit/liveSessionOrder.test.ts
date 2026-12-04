import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EMPTY_PREFS, groupRecent, orderByIds, stabilizeLiveIds } from '@core/sessionGroups';
import { newSession, toView, type SessionSummary, type SessionView } from '@core/state';
import { SessionManager, type RemoteSource } from '../../src/main/manager';
import { loadBacklogInProcess } from '../../src/main/watcher';

const writeTranscript = (projectsRoot: string, project: string, id: string, title: string, tsMs: number) => {
  const dir = path.join(projectsRoot, project);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  const ts = new Date(tsMs).toISOString();
  const base = { sessionId: id, cwd: `/tmp/${project}`, entrypoint: 'cli' };
  const lines = [
    { ...base, type: 'user', timestamp: ts, message: { role: 'user', content: title } },
    {
      ...base,
      type: 'assistant',
      timestamp: ts,
      message: { id: `m_${id}_${tsMs}`, model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' },
    },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const d = new Date(tsMs);
  fs.utimesSync(file, d, d);
  return file;
};

const appendActivity = (file: string, id: string, text: string, tsMs: number) => {
  const ts = new Date(tsMs).toISOString();
  const line = JSON.stringify({
    sessionId: id,
    type: 'user',
    timestamp: ts,
    message: { role: 'user', content: text },
  });
  fs.appendFileSync(file, line + '\n');
  const d = new Date(tsMs);
  fs.utimesSync(file, d, d);
};

describe('stabilizeLiveIds & orderByIds', () => {
  it('keeps existing live sessions in place when their recency flips', () => {
    const first = stabilizeLiveIds([], ['a', 'b', 'c']);
    expect(first).toEqual(['a', 'b', 'c']);
    // c and b had newer activity than a: order must not change
    expect(stabilizeLiveIds(first, ['c', 'b', 'a'])).toEqual(['a', 'b', 'c']);
  });

  it('appends newly live sessions at the end and drops disappeared ones', () => {
    let order = stabilizeLiveIds([], ['a', 'b']);
    order = stabilizeLiveIds(order, ['c', 'b', 'a']);
    expect(order).toEqual(['a', 'b', 'c']);
    order = stabilizeLiveIds(order, ['c', 'a']);
    expect(order).toEqual(['a', 'c']);
    // if b becomes live again later, it propagates at the end
    order = stabilizeLiveIds(order, ['b', 'c', 'a']);
    expect(order).toEqual(['a', 'c', 'b']);
  });

  it('deduplicates ids and reorders items stably', () => {
    expect(stabilizeLiveIds(['a', 'a', 'b'], ['b', 'c', 'c', 'a'])).toEqual(['a', 'b', 'c']);
    const items = [{ id: 'c' }, { id: 'a' }, { id: 'd' }, { id: 'b' }];
    expect(orderByIds(items, ['a', 'b']).map((x) => x.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('breaks equal-mtime ties deterministically in groupRecent', () => {
    const mk = (id: string, project: string): SessionSummary => ({
      id,
      file: `/p/${id}.jsonl`,
      projectDir: project,
      project,
      cwd: `/p/${project}`,
      title: id,
      mtime: 5000,
      size: 1,
      live: false,
      entrypoint: 'cli',
    });
    const a = groupRecent([mk('s2', 'proj'), mk('s1', 'proj')], EMPTY_PREFS);
    const b = groupRecent([mk('s1', 'proj'), mk('s2', 'proj')], EMPTY_PREFS);
    expect(a.groups[0].sessions.map((s) => s.id)).toEqual(['s1', 's2']);
    expect(b.groups[0].sessions.map((s) => s.id)).toEqual(['s1', 's2']);
  });
});

describe('SessionManager stable live order', () => {
  let root: string;
  let mgr: SessionManager | null = null;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cvis-order-'));
  });
  afterEach(() => {
    mgr?.stop();
    mgr = null;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const scanAndPoll = async (m: SessionManager) => {
    const priv = m as unknown as { scan(): Promise<void>; pollAll(oc: boolean): Promise<void> };
    await priv.scan();
    await priv.pollAll(false);
  };

  it('does not reorder live sessions on new activity, appends newcomers, and drops ended sessions', async () => {
    const now = Date.now();
    const idA = '11111111-1111-4111-8111-111111111111';
    const idB = '22222222-2222-4222-8222-222222222222';
    const idC = '33333333-3333-4333-8333-333333333333';

    const fileA = writeTranscript(root, 'proj-a', idA, 'Session A', now - 20_000);
    const fileB = writeTranscript(root, 'proj-b', idB, 'Session B', now - 40_000);

    mgr = new SessionManager({ projectsRoot: root, passive: true, backlogLoader: loadBacklogInProcess });
    await scanAndPoll(mgr);

    const liveIds = () =>
      mgr!
        .getSummaries()
        .filter((s) => s.live)
        .map((s) => s.id);
    const ovIds = () => mgr!.overview().map((v) => v.id);

    // Initial order: A was newer than B
    expect(liveIds()).toEqual([idA, idB]);
    expect(ovIds()).toEqual([idA, idB]);

    // B now gets fresher activity than A: neither sidebar nor overview may jiggle
    appendActivity(fileB, idB, 'new work in B', now - 5_000);
    await scanAndPoll(mgr);
    expect(liveIds()).toEqual([idA, idB]);
    expect(ovIds()).toEqual([idA, idB]);

    // A brand-new live session C arrives with the newest mtime: it appends at the end
    writeTranscript(root, 'proj-c', idC, 'Session C', now - 1_000);
    await scanAndPoll(mgr);
    expect(liveIds()).toEqual([idA, idB, idC]);
    expect(ovIds()).toEqual([idA, idB, idC]);

    // Activity in C and A still leaves [A, B, C] completely untouched
    appendActivity(fileA, idA, 'more work in A', now);
    await scanAndPoll(mgr);
    expect(liveIds()).toEqual([idA, idB, idC]);
    expect(ovIds()).toEqual([idA, idB, idC]);

    // Session A ends and disappears from live; B and C keep their order
    mgr.ingestHook({ hook_event_name: 'SessionEnd', session_id: idA });
    await scanAndPoll(mgr);
    expect(liveIds()).toEqual([idB, idC]);
    expect(ovIds()).toEqual([idB, idC]);
  });

  it('keeps remote live sessions stable even if a remote host reorders them by recency', async () => {
    mgr = new SessionManager({ projectsRoot: root, passive: true, backlogLoader: loadBacklogInProcess });
    const emitter = new EventEmitter();
    const r1 = 'remote:dev1:r1';
    const r2 = 'remote:dev1:r2';
    const mkSum = (id: string, mtime: number): SessionSummary => ({
      id,
      file: '',
      projectDir: 'p',
      project: 'p',
      cwd: '/p',
      title: id,
      mtime,
      size: 0,
      live: true,
      entrypoint: 'cli',
      machine: 'Other Mac',
      deviceId: 'dev1',
      offlineSince: null,
    });
    const mkView = (id: string): SessionView => ({ ...toView(newSession(id)), machine: 'Other Mac' });

    let remoteSums = [mkSum(r1, 200), mkSum(r2, 100)];
    let remoteOvs = [mkView(r1), mkView(r2)];
    const fakeRemote: RemoteSource = {
      summaries: () => remoteSums,
      view: () => null,
      overview: () => remoteOvs,
      setSelected: () => {},
      setOverviewWanted: () => {},
      on: (ev, fn) => emitter.on(ev, fn),
    };
    mgr.addRemote(fakeRemote);
    emitter.emit('sessions');

    expect(
      mgr
        .getSummaries()
        .filter((s) => s.live)
        .map((s) => s.id),
    ).toEqual([r1, r2]);
    expect(mgr.overview().map((v) => v.id)).toEqual([r1, r2]);

    // Remote host flips its order when r2 has newer activity
    remoteSums = [mkSum(r2, 300), mkSum(r1, 200)];
    remoteOvs = [mkView(r2), mkView(r1)];
    emitter.emit('sessions');
    emitter.emit('overview');

    expect(
      mgr
        .getSummaries()
        .filter((s) => s.live)
        .map((s) => s.id),
    ).toEqual([r1, r2]);
    expect(mgr.overview().map((v) => v.id)).toEqual([r1, r2]);
  });
});
