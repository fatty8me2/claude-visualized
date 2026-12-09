import { describe, expect, it } from 'vitest';
import { apply } from '../../src/core/reducer';
import { newSession, MAIN, type SessionState } from '../../src/core/state';
import type { AgentEvent } from '../../src/core/events';
import { procUpdate, type LiveSession } from '../../src/core/liveSessions';
import { isWorking, workCounts } from '../../src/core/work';

const ref = (agentId: string | null = null) => ({ sessionId: 's', agentId });
const ev = (ts: number, e: Record<string, unknown>, agentId: string | null = null) => ({ ts, src: 'transcript', ref: ref(agentId), ...e }) as AgentEvent;
const proc = (ts: number, alive: boolean, status: string) => ev(ts, { k: 'proc', alive, status });

function session(): SessionState {
  let s = newSession('s');
  s = apply(s, ev(1000, { k: 'prompt', text: 'go' }));
  s = apply(s, ev(1100, { k: 'tool.start', toolUseId: 'bg', name: 'Agent', input: {} }));
  s = apply(s, ev(1200, { k: 'agent.spawn', spawn: { childId: 'c1', parentToolUseId: 'bg', background: true } }));
  s = apply(s, ev(1300, { k: 'tool.start', toolUseId: 't1', name: 'Bash', input: { command: 'sleep 9' } }));
  return s;
}

describe('proc event', () => {
  it('a dead process finalizes everything but does not end the session', () => {
    const s = apply(session(), proc(5000, false, 'exited'));
    expect(s.proc).toEqual({ alive: false, status: 'exited', at: 5000 });
    expect(s.agents[MAIN].status).toBe('idle');
    expect(s.agents[MAIN].currentTool).toBeNull();
    expect(s.agents.c1.status).toBe('error');
    expect(s.internal.pending).toEqual({});
    expect(s.agents[MAIN].recent.find((r) => r.id === 't1')).toMatchObject({ ok: false, error: 'stopped' });
    expect(s.log.some((l) => l.text === 'stopped (Claude Code exited)')).toBe(true);
    expect(s.ended).toBe(false);
  });

  it('busy revives an idle main agent', () => {
    let s = apply(newSession('s'), ev(1000, { k: 'prompt', text: 'x' }));
    s = apply(s, ev(1100, { k: 'turn.end' }));
    expect(s.agents[MAIN].status).toBe('idle');
    s = apply(s, proc(5000, true, 'busy'));
    expect(s.agents[MAIN].status).toBe('running');
  });

  it('idle settles main but leaves a background subagent running', () => {
    const s = apply(session(), proc(5000, true, 'idle'));
    expect(s.agents[MAIN].status).toBe('idle');
    expect(s.agents[MAIN].currentTool?.name).toBe('Agent');
    expect(s.agents.c1.status).toBe('running');
    expect(s.internal.pending.t1).toBeUndefined();
  });
});

describe('work with registry status', () => {
  const main = { id: MAIN, parentId: null, kind: 'main' as const, status: 'running' as const, currentTool: null, lastActivity: 0 };
  it('busy ignores the quiet timeout, idle overrides', () => {
    expect(isWorking(main, 600_000)).toBe(false);
    expect(isWorking(main, 600_000, 0, 'busy')).toBe(true);
    expect(isWorking({ ...main, lastActivity: 599_000 }, 600_000, 0, 'idle')).toBe(false);
    expect(workCounts({ main }, 600_000, 'busy').working).toBe(1);
  });
});

describe('procUpdate', () => {
  const rec = (alive: boolean, status: string) =>
    ({ alive, status, pid: 1, sessionId: 's', updatedAt: 0, statusUpdatedAt: 0, cwd: null, kind: null, entrypoint: null }) as LiveSession;
  it('never seen and no record: nothing', () => expect(procUpdate(null, undefined)).toBeNull());
  it('seen alive then record vanished: exited', () => {
    expect(procUpdate({ alive: true, status: 'busy', at: 1 }, undefined)).toEqual({ alive: false, status: 'exited' });
    expect(procUpdate({ alive: false, status: 'exited', at: 1 }, undefined)).toBeNull();
  });
  it('reports changes only', () => {
    expect(procUpdate(null, rec(true, 'busy'))).toEqual({ alive: true, status: 'busy' });
    expect(procUpdate({ alive: true, status: 'busy', at: 1 }, rec(true, 'busy'))).toBeNull();
    expect(procUpdate({ alive: true, status: 'busy', at: 1 }, rec(false, 'busy'))).toEqual({ alive: false, status: 'exited' });
  });
});
