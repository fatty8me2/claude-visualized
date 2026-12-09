import { describe, expect, it } from 'vitest';
import type { AgentNode } from '../../src/core/state';
import { displayStatus } from '../../src/renderer/util';

const NOW = 1_800_000_000_000;
const SEC = 1000;
const MIN = 60 * SEC;

function agent(kind: AgentNode['kind'], over: Partial<AgentNode> = {}): AgentNode {
  return {
    id: 'a1',
    parentId: null,
    kind,
    agentType: 'general-purpose',
    description: '',
    model: null,
    effort: null,
    status: 'running',
    tokens: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 },
    contextTokens: 0,
    contextAt: 0,
    contextPeak: 0,
    currentTool: null,
    toolCount: 0,
    errorCount: 0,
    startedAt: NOW - 30 * MIN,
    endedAt: null,
    lastActivity: NOW - 10 * MIN,
    activity: [],
    background: false,
    depth: 0,
    phase: null,
    parentToolUseId: null,
    lastText: null,
    lastTextAt: 0,
    toolMix: {},
    prompt: null,
    recent: [],
    files: [],
    commands: [],
    ...over,
  };
}

describe('displayStatus with the session proc status', () => {
  it('shows a main agent silent for 10 minutes as quiet without a proc status', () => {
    expect(displayStatus(agent('main'), NOW)).toBe('quiet');
  });

  it('shows it as running while the session is busy, never quiet', () => {
    expect(displayStatus(agent('main'), NOW, 'busy')).toBe('running');
  });

  it('is quiet again once the session is idle or unknown', () => {
    expect(displayStatus(agent('main'), NOW, 'idle')).toBe('quiet');
    expect(displayStatus(agent('main'), NOW, undefined)).toBe('quiet');
  });

  it('only affects the main agent: a silent subagent stays quiet even when busy', () => {
    expect(displayStatus(agent('agent'), NOW, 'busy')).toBe('quiet');
  });

  it('does not override other statuses', () => {
    expect(displayStatus(agent('main', { status: 'waiting' }), NOW, 'busy')).toBe('waiting');
    expect(displayStatus(agent('main', { endedAt: NOW, status: 'done' }), NOW, 'busy')).toBe('done');
    // a tool in flight is running either way
    expect(displayStatus(agent('main', { currentTool: { id: 't1', name: 'Bash', summary: '', since: NOW }, id: 'main' }), NOW)).toBe('running');
    expect(displayStatus(agent('main', { currentTool: { id: 't1', name: 'Bash', summary: '', since: NOW }, id: 'main' }), NOW, 'busy')).toBe('running');
  });
});
