import { describe, expect, it } from 'vitest';
import { apply } from '@core/reducer';
import { MAIN, newSession } from '@core/state';
import { normalizeLine } from '@core/normalize';
import type { AgentEvent } from '@core/events';

const T = Date.parse('2026-11-15T12:00:00Z');
const SID = 's1';

/** A user line that interrupts a request */
const interruptLine = (ts: number, agentId?: string) =>
  JSON.stringify({
    type: 'user',
    timestamp: new Date(ts).toISOString(),
    sessionId: SID,
    ...(agentId ? { isSidechain: true, agentId } : {}),
    message: {
      role: 'user',
      content: [{ type: 'text', text: '[Request interrupted by user]' }],
    },
  });

function fold(events: AgentEvent[]) {
  let s = newSession(SID);
  for (const e of events) s = apply(s, e);
  return s;
}

const ref = (agentId: string | null) => ({ sessionId: SID, agentId });
const start = (ts: number, agentId: string | null, id: string): AgentEvent => ({
  k: 'tool.start',
  ts,
  src: 'transcript',
  ref: ref(agentId),
  toolUseId: id,
  name: 'Bash',
  input: {},
});

describe('interrupt handling', () => {
  it('main agent interrupted mid tool goes idle, clears currentTool, and does not log as a prompt', () => {
    const events = [start(T, null, 't1'), ...normalizeLine(interruptLine(T + 1000), { sessionId: SID, agentId: null })];
    const s = fold(events);

    // main agent should be idle, not running
    expect(s.agents[MAIN]).toMatchObject({ status: 'idle', currentTool: null });

    // no pending tools
    expect(Object.keys(s.internal.pending)).toHaveLength(0);

    // the interrupt line should NOT appear as a prompt in the log
    const promptLines = s.log.filter((l) => l.kind === 'prompt');
    expect(promptLines).toHaveLength(0);

    // but there should be a notice
    const notices = s.log.filter((l) => l.kind === 'notice' && l.text === 'interrupted');
    expect(notices.length).toBeGreaterThan(0);
  });

  it('subagent transcript interrupt marks the subagent as error', () => {
    const events = [start(T, 'sub', 't1'), ...normalizeLine(interruptLine(T + 1000, 'sub'), { sessionId: SID, agentId: 'sub' })];
    const s = fold(events);

    // subagent should be error, not running
    expect(s.agents.sub).toMatchObject({ status: 'error', currentTool: null });

    // no pending tools for the subagent
    expect(Object.keys(s.internal.pending)).toHaveLength(0);

    // should log 'done' with 'interrupted'
    const doneLogs = s.log.filter((l) => l.kind === 'done' && l.agentId === 'sub');
    expect(doneLogs.some((l) => l.text === 'interrupted')).toBe(true);
  });

  it('background subagent survives a main interrupt', () => {
    const events = [
      start(T, null, 't1'),
      // create a background subagent (spawned by main)
      {
        k: 'agent.spawn' as const,
        ts: T + 100,
        src: 'transcript' as const,
        ref: ref(null),
        spawn: {
          childId: 'bg',
          background: true,
        },
      },
      // some activity on the background agent
      {
        k: 'text' as const,
        ts: T + 200,
        src: 'transcript' as const,
        ref: ref('bg'),
        role: 'assistant' as const,
        preview: 'working',
        endTurn: false,
      },
      // interrupt the main agent
      ...normalizeLine(interruptLine(T + 300), { sessionId: SID, agentId: null }),
    ];
    const s = fold(events);

    // main should be idle
    expect(s.agents[MAIN].status).toBe('idle');

    // background subagent should still be running (not interrupted)
    expect(s.agents.bg.status).toBe('running');
  });

  it('a new prompt after the interrupt makes main running again', () => {
    const events = [
      start(T, null, 't1'),
      ...normalizeLine(interruptLine(T + 1000), { sessionId: SID, agentId: null }),
      // user sends a new prompt 5 seconds later
      {
        k: 'prompt' as const,
        ts: T + 6000,
        src: 'transcript' as const,
        ref: ref(null),
        text: 'try again',
      },
    ];
    const s = fold(events);

    // main should be running again after the new prompt
    expect(s.agents[MAIN].status).toBe('running');
  });
});
