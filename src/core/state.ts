import type { KilnInfo, ShipKind, UsageNumbers } from './events';
import type { ToolMix } from './goal';

export type AgentStatus = 'running' | 'waiting' | 'idle' | 'done' | 'error';

export interface CurrentTool {
  id: string;
  name: string;
  summary: string;
  since: number;
  /** compact tool input (strings clipped), for plain-English activity phrases */
  input?: unknown;
}

export interface RecentTool {
  id: string;
  name: string;
  summary: string;
  ts: number;
  /** null while the call is still running */
  ok: boolean | null;
  /** what a failed call said (first ~300 chars) */
  error?: string;
}

export const RECENT_CAP = 10;
export const FILES_CAP = 30;
export const COMMANDS_CAP = 10;
export const PROMPT_CAP = 600;
export const TOKEN_SAMPLES_CAP = 60;

/** One 1-second coalesced bucket of token deltas for an agent, used for live tok/s and flow charts. */
export interface TokenSample {
  /** bucket start timestamp (ms, floored to 1s) */
  ts: number;
  /** output tokens delta */
  out: number;
  /** non-cache input tokens delta */
  in: number;
  /** cache read + cache write tokens delta */
  cache: number;
}

export interface AgentNode {
  /** 'main' for the session's main agent, 'wf:<runId>' for a workflow group, else the subagent id */
  id: string;
  parentId: string | null;
  kind: 'main' | 'agent' | 'workflow';
  agentType: string;
  description: string;
  model: string | null;
  effort: string | null;
  status: AgentStatus;
  tokens: UsageNumbers;
  /** input side of the latest API message (not a sum): how full the context window is; 0 = unknown */
  contextTokens: number;
  contextAt: number;
  /** highest contextTokens ever seen (survives compaction); evidence of a 1M window */
  contextPeak: number;
  currentTool: CurrentTool | null;
  toolCount: number;
  errorCount: number;
  startedAt: number;
  endedAt: number | null;
  lastActivity: number;
  /** timestamps of recent tool starts, for the activity sparkline */
  activity: number[];
  /** recent 1s token delta buckets, oldest first, at most TOKEN_SAMPLES_CAP (for live tok/s) */
  tokenSamples?: TokenSample[];
  background: boolean;
  depth: number;
  phase: string | null;
  /** tool_use id of the spawning Agent call, used to resolve the parent lazily */
  parentToolUseId: string | null;
  lastText: string | null;
  lastTextAt: number;
  /** tool calls by category, for the goal classifier and the drawer bars */
  toolMix: ToolMix;
  /** the task: first prompt of a subagent (~600 chars), latest prompt of the main agent */
  prompt: string | null;
  /** last ~10 tool calls, oldest first */
  recent: RecentTool[];
  /** files read or edited, most recent last, at most 30 */
  files: string[];
  /** shell commands run, most recent last, at most 10 */
  commands: string[];
  /** set on a Kiln run (a task Claude handed to the local model, src/core/kiln.ts) */
  kiln?: KilnInfo;
  /** Kiln's decode tok/s of this agent's local model calls: the latest (and when it ended) and the running sum for the mean */
  decode?: { last: number; at: number; sum: number; n: number };
}

export interface TodoItem {
  id: string;
  text: string;
  status: string;
  owner: string;
  /** event time it was first seen in progress; absent when never seen in progress */
  startedAt?: number;
  /** event time it was first seen completed; absent while not completed */
  doneAt?: number;
}

/** One shipping command the main agent ran (see ShipKind): when it started, when it ended and whether it worked. */
export interface ShipEvent {
  kind: ShipKind;
  toolUseId: string;
  at: number;
  /** null while the command is still running */
  endAt: number | null;
  ok: boolean | null;
}

export const SHIP_CAP = 60;

export interface PlanInfo {
  /** markdown; null while only the file path is known */
  text: string | null;
  path: string | null;
  source: 'exit' | 'file' | 'reference' | null;
  /** event time of the newest text (file mtime for 'file') */
  at: number;
  /** when the plan was submitted (latest ExitPlanMode, else first sighting): agents that started earlier were planning, not building */
  since: number;
  /** ExitPlanMode tool_use id and whether the user approved it (null = unanswered / unknown) */
  exitToolUseId: string | null;
  approved: boolean | null;
}

export type LogKind = 'prompt' | 'tool' | 'tool-error' | 'agent' | 'done' | 'mode' | 'model' | 'text' | 'notice' | 'attention';

/** structured meaning of an 'attention' log line, for the inbox */
export type AttentionKind = 'permission' | 'notification' | 'error' | 'quota';

export interface LogEntry {
  seq: number;
  ts: number;
  agentId: string;
  kind: LogKind;
  text: string;
  attn?: AttentionKind;
}

export interface SessionState {
  id: string;
  cwd: string | null;
  title: string | null;
  titleKind: 'custom' | 'ai' | 'prompt' | null;
  version: string | null;
  entrypoint: string | null;
  gitBranch: string | null;
  mode: string;
  modeSource: 'transcript' | 'hook' | null;
  agents: Record<string, AgentNode>;
  todos: TodoItem[];
  plan: PlanInfo | null;
  /** when the user's latest prompt started the current turn (a prompt sent while the main agent is busy does not); null before the first */
  turnStartedAt: number | null;
  /** shipping commands of the main agent (commit, push, PR, release, publish), oldest first, at most SHIP_CAP */
  ship: ShipEvent[];
  log: LogEntry[];
  totals: UsageNumbers;
  costUSD: number | null;
  costByModel: Record<string, number>;
  /** last usage-limit record seen in this session's transcript */
  quota: { limitType: string; status: string; resetsAt: number | null; ts: number } | null;
  startedAt: number | null;
  lastActivity: number | null;
  ended: boolean;
  /** Claude Code's live-session registry: null = never seen in it (desktop app, older versions: timestamps decide) */
  proc: { alive: boolean; status: string; at: number } | null;
  lastHookAt: number | null;
  warnings: number;
  eventCount: number;
  /** bookkeeping, not rendered */
  internal: SessionInternal;
}

export interface PendingTool {
  agentId: string;
  name: string;
  input: unknown;
  start: number;
}

export interface SessionInternal {
  pending: Record<string, PendingTool>;
  /** tool_use ids already counted, so hook + transcript copies of one call count once */
  seenTools: Record<string, string>;
  /** per agent: msgId -> usage, so repeated per-block usage lines are counted once */
  usage: Record<string, Record<string, UsageNumbers>>;
  /** Agent tool_use id -> spawned agent id (from tool_result) */
  agentByToolUse: Record<string, string>;
  /** workflow runId -> tool_use id of the Workflow call */
  workflowToolUse: Record<string, string>;
  /** workflow task id (from task-notification) -> runId */
  workflowByTask: Record<string, string>;
  /** task id -> last notified status; notifications arrive via queue, attachment and user line */
  notified: Record<string, string>;
  logSeq: number;
  /** running sizes of seenTools / usage[agent], so the caps in the reducer don't have to count keys each time (set lazily) */
  seenCount?: number;
  usageCount?: Record<string, number>;
  /** Kiln hand-offs (delegate_task calls) by tool_use id, newest last, so the main process can attach the local model's run */
  kilnCalls?: Record<string, KilnCallRec>;
  /** Kiln harness hand-offs (mcp__harness__delegate_task calls) by tool_use id, newest last (src/core/harness.ts) */
  harnessCalls?: Record<string, HarnessCallRec>;
}

export interface HarnessCallRec {
  agentId: string;
  ts: number;
  /** the call's title and the first 300 characters of its brief */
  title: string;
  brief: string;
  cwd: string;
  endTs?: number;
  /** from the call's result, once it returned */
  taskId?: string;
}

export interface KilnCallRec {
  agentId: string;
  ts: number;
  task: string;
  cwd: string;
  /** when the call returned (its tool result); the run it started began before that */
  endTs?: number;
}

export const KILN_CALLS_CAP = 200;

/** bookkeeping caps for hours-long sessions: oldest entries go first (dedupe only needs recent ones) */
export const SEEN_TOOLS_CAP = 40_000;
export const USAGE_MSGS_CAP = 500;

export const LOG_CAP = 1500;
export const ACTIVITY_CAP = 120;
export const MAIN = 'main';

export const zeroUsage = (): UsageNumbers => ({ in: 0, out: 0, cacheRead: 0, cacheWrite: 0 });

export function newAgent(id: string, kind: AgentNode['kind'], ts: number, parentId: string | null): AgentNode {
  return {
    id,
    parentId,
    kind,
    agentType: kind === 'main' ? 'main' : kind === 'workflow' ? 'workflow' : 'agent',
    description: '',
    model: null,
    effort: null,
    status: kind === 'main' ? 'idle' : 'running',
    tokens: zeroUsage(),
    contextTokens: 0,
    contextAt: 0,
    contextPeak: 0,
    currentTool: null,
    toolCount: 0,
    errorCount: 0,
    startedAt: ts,
    endedAt: null,
    lastActivity: ts,
    activity: [],
    tokenSamples: [],
    background: false,
    depth: kind === 'main' ? 0 : 1,
    phase: null,
    parentToolUseId: null,
    lastText: null,
    lastTextAt: 0,
    toolMix: {},
    prompt: null,
    recent: [],
    files: [],
    commands: [],
  };
}

export function newSession(id: string): SessionState {
  return {
    id,
    cwd: null,
    title: null,
    titleKind: null,
    version: null,
    entrypoint: null,
    gitBranch: null,
    mode: 'default',
    modeSource: null,
    agents: { [MAIN]: newAgent(MAIN, 'main', 0, null) },
    todos: [],
    plan: null,
    turnStartedAt: null,
    ship: [],
    log: [],
    totals: zeroUsage(),
    costUSD: null,
    costByModel: {},
    quota: null,
    startedAt: null,
    lastActivity: null,
    ended: false,
    proc: null,
    lastHookAt: null,
    warnings: 0,
    eventCount: 0,
    internal: {
      pending: {},
      seenTools: {},
      usage: {},
      agentByToolUse: {},
      workflowToolUse: {},
      workflowByTask: {},
      notified: {},
      logSeq: 0,
    },
  };
}

/** The renderer-facing snapshot: everything except bookkeeping. `machine` is set on sessions of another computer (peer link). */
export type SessionView = Omit<SessionState, 'internal'> & { machine?: string };

export function toView(s: SessionState): SessionView {
  const { internal: _internal, ...view } = s;
  return view;
}

/** Running total of tool calls across every agent in a session (uncapped, unlike the log). */
export function sessionToolCount(view: Pick<SessionView, 'agents'>): number {
  let total = 0;
  for (const a of Object.values(view.agents)) {
    if (typeof a.toolCount === 'number' && Number.isFinite(a.toolCount)) total += a.toolCount;
  }
  return total;
}

/** Lightweight row for the session picker / tray. */
export interface SessionSummary {
  id: string;
  file: string;
  projectDir: string;
  project: string;
  cwd: string | null;
  title: string | null;
  /** last real activity (transcript timestamps, desktop lastActivityAt, subagent writes) */
  mtime: number;
  size: number;
  live: boolean;
  /** busy / idle from Claude Code's live-session registry; absent when the session is not in it */
  procStatus?: string;
  entrypoint: string | null;
  /** which harness wrote the session: absent = Claude Code, 'opencode' = OpenCode (src/main/opencode.ts) */
  source?: string;
  /** latest git branch seen in the transcript */
  gitBranch?: string | null;
  /** subagents whose status is still running (some may be idle: see `working`) */
  running?: number;
  /** agents doing something right now, the main agent included (core/work.ts) */
  working?: number;
  mode?: string;
  waiting?: boolean;
  /** the Claude desktop app's own id (local_…) when it knows this session */
  desktopId?: string | null;
  /** hidden in the desktop app's sidebar */
  archived?: boolean;
  /** set on sessions of another computer (peer link): its name, device id, and when the link dropped (null while online) */
  machine?: string;
  deviceId?: string;
  offlineSince?: number | null;
}
