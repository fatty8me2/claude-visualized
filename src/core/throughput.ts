// Live and average token throughput (tok/s) and token-flow analytics across agents, models and sessions.
// Pure: no Electron, no DOM.

import { GOAL_INFO, type Goal } from './goal';
import { agentGoal } from './insight';
import { classifyModel, type ModelProvider } from './models';
import { MAIN, type AgentNode, type AgentStatus, type SessionView } from './state';
import { modelFamily, type ModelFamily } from './summarize';
import { isWorking } from './work';

export type ThroughputMetric = 'out' | 'total';
/** Rolling window in ms; 0 means each agent's active-session average. */
export type ThroughputWindow = 15_000 | 30_000 | 60_000 | 0;
export type DestMode = 'goal' | 'kind';

export const DEFAULT_WINDOW_MS: ThroughputWindow = 30_000;

export interface AgentRate {
  /** output tokens/sec over the live rolling window */
  liveOutTps: number;
  /** all tokens/sec (in + out + cache) over the live rolling window */
  liveTotalTps: number;
  /** output tokens/sec averaged over the agent's active span */
  avgOutTps: number;
  /** all tokens/sec averaged over the agent's active span */
  avgTotalTps: number;
  /** selected-window output tok/s */
  outTps: number;
  /** selected-window total tok/s */
  totalTps: number;
  /** true when the output rate is Kiln's reported decode tok/s (a local model), not tokens over wall-clock time */
  kilnReported: boolean;
}

export interface ModelFlowNode {
  id: string;
  label: string;
  family: ModelFamily;
  provider: ModelProvider;
  /** active metric tok/s for the selected window */
  tps: number;
  liveTps: number;
  avgTps: number;
  /** token count for the selected metric (out or total) */
  metricTokens: number;
  /** total tokens (in + out + cacheRead + cacheWrite) */
  tokens: number;
  outTokens: number;
  inTokens: number;
  cacheTokens: number;
  /** share of collective metricTokens (0..1) */
  share: number;
  /** share of collective tps (0..1) */
  tpsShare: number;
  agentCount: number;
  activeAgents: number;
  /** 30 bins (2s each over the last 60s), tok/s per bin */
  spark: number[];
}

export interface AgentFlowNode {
  key: string;
  sessionId: string;
  sessionTitle: string;
  agentId: string;
  name: string;
  description: string;
  modelId: string;
  modelLabel: string;
  family: ModelFamily;
  goal: Goal;
  status: AgentStatus;
  active: boolean;
  tps: number;
  liveTps: number;
  avgTps: number;
  metricTokens: number;
  tokens: number;
  outTokens: number;
  inTokens: number;
  cacheRead: number;
  cacheWrite: number;
  share: number;
  /** 20 bins (3s each over the last 60s), tok/s per bin */
  spark: number[];
}

export interface DestFlowNode {
  id: string;
  label: string;
  colorKey: string;
  tps: number;
  tokens: number;
  share: number;
}

export interface FlowLink {
  from: string;
  to: string;
  tokens: number;
  tps: number;
  family: ModelFamily;
}

export interface TokenFlowSnapshot {
  collectiveTps: number;
  collectiveLiveTps: number;
  collectiveAvgTps: number;
  peakTps: number;
  metricTokens: number;
  totalTokens: number;
  totalOut: number;
  totalIn: number;
  totalCache: number;
  activeAgents: number;
  totalAgents: number;
  modelCount: number;
  sessionCount: number;
  /** 60 bins (1s each over the last 60s), collective tok/s */
  timeline: number[];
  models: ModelFlowNode[];
  agents: AgentFlowNode[];
  destinations: DestFlowNode[];
  topModel: ModelFlowNode | null;
  topAgent: AgentFlowNode | null;
  topDest: DestFlowNode | null;
  modelToAgent: FlowLink[];
  agentToDest: FlowLink[];
}

export interface TokenFlowOptions {
  metric?: ThroughputMetric;
  windowMs?: ThroughputWindow;
  destMode?: DestMode;
}

export function totalAgentTokens(a: Pick<AgentNode, 'tokens'>): number {
  return a.tokens.in + a.tokens.out + a.tokens.cacheRead + a.tokens.cacheWrite;
}

export function formatTps(tps: number, compact = false): string {
  const unit = compact ? 't/s' : 'tok/s';
  if (!Number.isFinite(tps) || tps <= 0.05) return `0 ${unit}`;
  if (tps < 10) return `${tps.toFixed(1)} ${unit}`;
  if (tps < 1000) return `${Math.round(tps)} ${unit}`;
  if (tps < 1_000_000) return `${(tps / 1000).toFixed(1)}K ${unit}`;
  return `${(tps / 1_000_000).toFixed(1)}M ${unit}`;
}

/** Active duration in seconds for averaging an agent's lifetime tok/s. */
function activeSpanSec(a: AgentNode, now: number): number {
  if (a.kiln && a.kiln.seconds > 0) return Math.max(0.5, a.kiln.seconds);
  if (!a.startedAt) return 1;
  const recent = a.status === 'running' && now - a.lastActivity <= 10_000;
  const end = a.endedAt ?? (recent ? Math.max(a.lastActivity, now) : Math.max(a.lastActivity, a.startedAt));
  return Math.max(1, (end - a.startedAt) / 1000);
}

/** Live and lifetime average tok/s for a single agent. */
export function agentThroughput(a: AgentNode, now: number, windowMs: ThroughputWindow = DEFAULT_WINDOW_MS): AgentRate {
  const spanSec = activeSpanSec(a, now);
  const totalTok = totalAgentTokens(a);
  // a local model's output rate is Kiln's decode speed (output tokens over generation time), the number Kiln shows:
  // tokens over the window would count prefill and tool time too
  const decode = a.decode && a.decode.n > 0 ? a.decode : null;
  const avgOutTps = decode ? decode.sum / decode.n : a.kiln && a.kiln.tokensPerSec > 0 ? a.kiln.tokensPerSec : a.tokens.out / spanSec;
  const avgTotalTps = totalTok / spanSec;

  const liveWindow = windowMs > 0 ? windowMs : DEFAULT_WINDOW_MS;
  const cutoff = now - liveWindow;
  const ceiling = now + 2000;
  let winOut = 0;
  let winTotal = 0;
  const samples = a.tokenSamples;
  if (samples && samples.length > 0) {
    for (let i = samples.length - 1; i >= 0; i--) {
      const s = samples[i];
      if (s.ts < cutoff) break;
      if (s.ts > ceiling) continue;
      winOut += s.out;
      winTotal += s.out + s.in + s.cache;
    }
  }

  let denomSec = liveWindow / 1000;
  if (a.startedAt > 0 && now > a.startedAt && now - a.startedAt < liveWindow) {
    denomSec = Math.max(1, (now - a.startedAt) / 1000);
  }

  let liveOutTps = winOut / denomSec;
  let liveTotalTps = winTotal / denomSec;
  let kilnReported = false;

  if (decode && (winOut > 0 || decode.at >= cutoff)) {
    // Kiln's latest call speed while the model is working (what its speed meter shows between calls)
    liveTotalTps += decode.last - liveOutTps;
    liveOutTps = decode.last;
    kilnReported = true;
  } else if (liveOutTps === 0 && a.kiln && !a.kiln.finished && a.kiln.tokensPerSec > 0) {
    liveOutTps = a.kiln.tokensPerSec;
    liveTotalTps = a.kiln.tokensPerSec;
    kilnReported = true;
  }

  const outTps = windowMs === 0 ? avgOutTps : liveOutTps;
  const totalTps = windowMs === 0 ? avgTotalTps : liveTotalTps;

  return { liveOutTps, liveTotalTps, avgOutTps, avgTotalTps, outTps, totalTps, kilnReported };
}

/** Collective tok/s across every agent in one session. */
export function sessionThroughput(
  view: Pick<SessionView, 'agents'>,
  now: number,
  windowMs: ThroughputWindow = DEFAULT_WINDOW_MS,
): { liveOutTps: number; liveTotalTps: number; avgOutTps: number; avgTotalTps: number; outTps: number; totalTps: number } {
  let liveOutTps = 0;
  let liveTotalTps = 0;
  let avgOutTps = 0;
  let avgTotalTps = 0;
  let outTps = 0;
  let totalTps = 0;
  for (const a of Object.values(view.agents)) {
    const r = agentThroughput(a, now, windowMs);
    liveOutTps += r.liveOutTps;
    liveTotalTps += r.liveTotalTps;
    avgOutTps += r.avgOutTps;
    avgTotalTps += r.avgTotalTps;
    outTps += r.outTps;
    totalTps += r.totalTps;
  }
  return { liveOutTps, liveTotalTps, avgOutTps, avgTotalTps, outTps, totalTps };
}

function shortSessionTitle(v: SessionView): string {
  if (v.title) return v.title;
  if (v.cwd) {
    const parts = v.cwd.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] ?? v.id.slice(0, 8);
  }
  return v.id.slice(0, 8);
}

function shortAgentName(a: AgentNode): string {
  if (a.kind === 'main') return 'main';
  if (a.agentType === 'kiln') return 'Kiln';
  if (a.agentType === 'kiln-worker') return 'Kiln worker';
  if (a.agentType === 'kiln-helper') return 'Kiln helper';
  return a.agentType || 'agent';
}

const KIND_DESTS: readonly { id: string; label: string; colorKey: string }[] = [
  { id: 'kind:out', label: 'Output', colorKey: 'out' },
  { id: 'kind:cacheRead', label: 'Cache read', colorKey: 'cacheRead' },
  { id: 'kind:cacheWrite', label: 'Cache write', colorKey: 'cacheWrite' },
  { id: 'kind:in', label: 'Input', colorKey: 'in' },
];

/**
 * Compute collective, per-model, per-agent and destination token flow across one or many sessions.
 */
export function computeTokenFlow(views: readonly SessionView[], now: number, opts: TokenFlowOptions = {}): TokenFlowSnapshot {
  const metric: ThroughputMetric = opts.metric ?? 'out';
  const windowMs: ThroughputWindow = opts.windowMs ?? DEFAULT_WINDOW_MS;
  const destMode: DestMode = opts.destMode ?? 'goal';

  const timeline = new Array<number>(60).fill(0);
  const nowSec = Math.floor(now / 1000) * 1000;
  const timelineStart = nowSec - 59_000;

  interface ModelAcc {
    id: string;
    label: string;
    family: ModelFamily;
    provider: ModelProvider;
    tps: number;
    liveTps: number;
    avgTps: number;
    metricTokens: number;
    tokens: number;
    outTokens: number;
    inTokens: number;
    cacheTokens: number;
    agentCount: number;
    activeAgents: number;
    spark: number[];
  }

  const modelMap = new Map<string, ModelAcc>();
  const agents: AgentFlowNode[] = [];
  const destMap = new Map<string, DestFlowNode>();
  const modelToAgent: FlowLink[] = [];
  const agentToDest: FlowLink[] = [];

  let collectiveTps = 0;
  let collectiveLiveTps = 0;
  let collectiveAvgTps = 0;
  let metricTokensSum = 0;
  let totalTokens = 0;
  let totalOut = 0;
  let totalIn = 0;
  let totalCache = 0;
  let activeAgents = 0;

  const ensureDest = (id: string, label: string, colorKey: string): DestFlowNode => {
    let d = destMap.get(id);
    if (!d) {
      d = { id, label, colorKey, tps: 0, tokens: 0, share: 0 };
      destMap.set(id, d);
    }
    return d;
  };

  for (const v of views) {
    const sTitle = shortSessionTitle(v);
    const mainModel = v.agents[MAIN]?.model ?? null;
    for (const a of Object.values(v.agents)) {
      const aTotal = totalAgentTokens(a);
      const aOut = a.tokens.out;
      const aIn = a.tokens.in;
      const aCache = a.tokens.cacheRead + a.tokens.cacheWrite;
      const aMetric = metric === 'out' ? aOut : aTotal;
      const working = isWorking(a, now, 0, v.proc?.status);

      // Skip workflow container nodes with no tokens of their own
      if (a.kind === 'workflow' && aTotal === 0) continue;

      const rate = agentThroughput(a, now, windowMs);
      const tps = metric === 'out' ? rate.outTps : rate.totalTps;
      const liveTps = metric === 'out' ? rate.liveOutTps : rate.liveTotalTps;
      const avgTps = metric === 'out' ? rate.avgOutTps : rate.avgTotalTps;

      // Skip completely empty inactive agents unless they are the main agent
      if (aTotal === 0 && tps === 0 && !working && a.kind !== 'main') continue;

      const rawModel = a.model || mainModel;
      const mc = classifyModel(rawModel);
      const family = modelFamily(rawModel);
      const mLabel = mc.label === '—' ? 'Unknown model' : mc.label;
      const mId = `model:${mLabel.toLowerCase()}`;

      let mAcc = modelMap.get(mId);
      if (!mAcc) {
        mAcc = {
          id: mId,
          label: mLabel,
          family,
          provider: mc.provider,
          tps: 0,
          liveTps: 0,
          avgTps: 0,
          metricTokens: 0,
          tokens: 0,
          outTokens: 0,
          inTokens: 0,
          cacheTokens: 0,
          agentCount: 0,
          activeAgents: 0,
          spark: new Array<number>(30).fill(0),
        };
        modelMap.set(mId, mAcc);
      }

      mAcc.tps += tps;
      mAcc.liveTps += liveTps;
      mAcc.avgTps += avgTps;
      mAcc.metricTokens += aMetric;
      mAcc.tokens += aTotal;
      mAcc.outTokens += aOut;
      mAcc.inTokens += aIn;
      mAcc.cacheTokens += aCache;
      mAcc.agentCount += 1;
      if (working) {
        mAcc.activeAgents += 1;
        activeAgents += 1;
      }

      // Accumulate 1s timeline, 2s per-model sparkline & 3s per-agent sparkline from samples
      const agentSpark = new Array<number>(20).fill(0);
      if (a.tokenSamples) {
        for (const s of a.tokenSamples) {
          if (s.ts < timelineStart || s.ts > nowSec + 1000) continue;
          const val = metric === 'out' ? s.out : s.out + s.in + s.cache;
          if (val <= 0) continue;
          const secIdx = Math.min(59, Math.max(0, Math.floor((s.ts - timelineStart) / 1000)));
          timeline[secIdx] += val;
          const sparkIdx = Math.min(29, Math.floor(secIdx / 2));
          mAcc.spark[sparkIdx] += val / 2; // 2-second bin -> tok/s
          const aSparkIdx = Math.min(19, Math.floor(secIdx / 3));
          agentSpark[aSparkIdx] += val / 3; // 3-second bin -> tok/s
        }
      }

      collectiveTps += tps;
      collectiveLiveTps += liveTps;
      collectiveAvgTps += avgTps;
      metricTokensSum += aMetric;
      totalTokens += aTotal;
      totalOut += aOut;
      totalIn += aIn;
      totalCache += aCache;

      const goal = agentGoal(a).goal;
      const key = `${v.id}:${a.id}`;
      const aNode: AgentFlowNode = {
        key,
        sessionId: v.id,
        sessionTitle: sTitle,
        agentId: a.id,
        name: shortAgentName(a),
        description: a.description || (a.kind === 'main' ? sTitle : ''),
        modelId: mId,
        modelLabel: mLabel,
        family,
        goal,
        status: a.status,
        active: working,
        tps,
        liveTps,
        avgTps,
        metricTokens: aMetric,
        tokens: aTotal,
        outTokens: aOut,
        inTokens: aIn,
        cacheRead: a.tokens.cacheRead,
        cacheWrite: a.tokens.cacheWrite,
        share: 0,
        spark: agentSpark,
      };
      agents.push(aNode);

      if (aMetric > 0 || tps > 0) {
        modelToAgent.push({ from: mId, to: key, tokens: Math.max(aMetric, tps), tps, family });
      }

      if (destMode === 'goal') {
        const gInfo = GOAL_INFO[goal];
        const dId = `goal:${goal}`;
        const d = ensureDest(dId, gInfo.word, goal);
        d.tokens += aMetric;
        d.tps += tps;
        if (aMetric > 0 || tps > 0) {
          agentToDest.push({ from: key, to: dId, tokens: Math.max(aMetric, tps), tps, family });
        }
      } else {
        // Token kind breakdown: always show where ALL tokens (output / cacheRead / cacheWrite / input) go
        const parts: [string, number][] = [
          ['kind:out', a.tokens.out],
          ['kind:cacheRead', a.tokens.cacheRead],
          ['kind:cacheWrite', a.tokens.cacheWrite],
          ['kind:in', a.tokens.in],
        ];
        const partSum = aTotal || 1;
        for (const [kId, val] of parts) {
          if (val <= 0) continue;
          const meta = KIND_DESTS.find((x) => x.id === kId)!;
          const d = ensureDest(meta.id, meta.label, meta.colorKey);
          const linkTps = tps * (val / partSum);
          d.tokens += val;
          d.tps += linkTps;
          agentToDest.push({ from: key, to: meta.id, tokens: val, tps: linkTps, family });
        }
      }
    }
  }

  const denomTokens = metricTokensSum || 1;
  const denomTps = collectiveTps || 1;

  const models: ModelFlowNode[] = [...modelMap.values()]
    .map((m) => ({
      ...m,
      share: metricTokensSum > 0 ? m.metricTokens / denomTokens : 0,
      tpsShare: collectiveTps > 0 ? m.tps / denomTps : 0,
    }))
    .sort((a, b) => b.tps - a.tps || b.metricTokens - a.metricTokens || a.label.localeCompare(b.label));

  for (const a of agents) {
    a.share = metricTokensSum > 0 ? a.metricTokens / denomTokens : 0;
  }
  agents.sort((a, b) => b.tps - a.tps || b.metricTokens - a.metricTokens || a.key.localeCompare(b.key));

  const destSum = [...destMap.values()].reduce((s, d) => s + d.tokens, 0) || 1;
  const destinations: DestFlowNode[] = [...destMap.values()]
    .map((d) => ({ ...d, share: d.tokens / destSum }))
    .sort((a, b) => b.tokens - a.tokens || b.tps - a.tps);

  let peakTps = collectiveTps;
  for (const b of timeline) if (b > peakTps) peakTps = b;

  const topModel = models.reduce<ModelFlowNode | null>((best, m) => (!best || m.metricTokens > best.metricTokens ? m : best), null);
  const topAgent = agents.reduce<AgentFlowNode | null>((best, a) => (!best || a.metricTokens > best.metricTokens ? a : best), null);
  const topDest = destinations[0] ?? null;

  return {
    collectiveTps,
    collectiveLiveTps,
    collectiveAvgTps,
    peakTps,
    metricTokens: metricTokensSum,
    totalTokens,
    totalOut,
    totalIn,
    totalCache,
    activeAgents,
    totalAgents: agents.length,
    modelCount: models.length,
    sessionCount: views.length,
    timeline,
    models,
    agents,
    destinations,
    topModel,
    topAgent,
    topDest,
    modelToAgent,
    agentToDest,
  };
}
