import { useEffect, useId, useMemo, useState } from 'react';
import { GOAL_INFO } from '@core/goal';
import type { SessionView } from '@core/state';
import { formatTokens } from '@core/summarize';
import {
  computeTokenFlow,
  formatTps,
  type AgentFlowNode,
  type DestMode,
  type ModelFlowNode,
  type ThroughputMetric,
  type ThroughputWindow,
} from '@core/throughput';
import { useNow, useOverview } from '../hooks';
import { Icon } from './Icon';
import { TokenFlowCanvas } from './TokenFlowCanvas';
import '../tokenFlow.css';

export type Scope = 'all' | 'current';
type AgentSort = 'live' | 'tps' | 'avg' | 'tokens';
type AgentViewMode = 'cards' | 'table';

const WINDOWS: readonly { ms: ThroughputWindow; label: string }[] = [
  { ms: 15_000, label: '15s' },
  { ms: 30_000, label: '30s' },
  { ms: 60_000, label: '60s' },
  { ms: 0, label: 'avg' },
];

/** Build a smooth Catmull-Rom -> cubic Bezier SVG path through (x, y) points. */
function smoothLinePath(pts: readonly [number, number][]): string {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  let d = `M ${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const cp1x = p1[0] + (p2[0] - p0[0]) / 6;
    const cp1y = p1[1] + (p2[1] - p0[1]) / 6;
    const cp2x = p2[0] - (p3[0] - p1[0]) / 6;
    const cp2y = p2[1] - (p3[1] - p1[1]) / 6;
    // Clamp control Y to avoid overshooting below baseline
    const minY = Math.min(p1[1], p2[1]);
    const maxY = Math.max(p1[1], p2[1]);
    const c1y = Math.max(minY - 2, Math.min(maxY + 2, cp1y));
    const c2y = Math.max(minY - 2, Math.min(maxY + 2, cp2y));
    d += ` C ${cp1x.toFixed(1)},${c1y.toFixed(1)} ${cp2x.toFixed(1)},${c2y.toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
  }
  return d;
}

/** Smooth glowing 60-second collective tok/s area waveform with interactive hover crosshair */
function CollectiveWaveform({ bins, peak, live }: { bins: number[]; peak: number; live: boolean }) {
  const uid = useId().replace(/:/g, '');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const w = 340;
  const h = 62;
  const padT = 8;
  const padB = 5;
  const max = Math.max(1, peak, ...bins);
  const step = w / Math.max(1, bins.length - 1);

  const pts = useMemo<[number, number][]>(
    () =>
      bins.map((v, i) => [
        i * step,
        h - padB - (v / max) * (h - padT - padB),
      ]),
    [bins, max, step],
  );

  const line = useMemo(() => smoothLinePath(pts), [pts]);
  const area = `${line} L ${w},${h} L 0,${h} Z`;
  const lastPt = pts[pts.length - 1] ?? [w, h - padB];
  const hoverPt = hoverIdx !== null ? pts[hoverIdx] : null;
  const hoverVal = hoverIdx !== null ? bins[hoverIdx] ?? 0 : null;
  const hoverAgo = hoverIdx !== null ? Math.max(0, bins.length - 1 - hoverIdx) : null;

  return (
    <div className={`tf-wave ${live ? 'live' : ''}`} title={`Collective tok/s over the last 60s (peak ${formatTps(peak)})`}>
      <svg
        viewBox={`0 0 ${w} ${h}`}
        preserveAspectRatio="none"
        onPointerMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
          setHoverIdx(Math.round(frac * (bins.length - 1)));
        }}
        onPointerLeave={() => setHoverIdx(null)}
      >
        <defs>
          <linearGradient id={`tfWStroke-${uid}`} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="var(--haiku)" />
            <stop offset="52%" stopColor="var(--opus)" />
            <stop offset="100%" stopColor="var(--ok)" />
          </linearGradient>
          <linearGradient id={`tfWFill-${uid}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--opus)" stopOpacity="0.44" />
            <stop offset="65%" stopColor="var(--haiku)" stopOpacity="0.12" />
            <stop offset="100%" stopColor="var(--opus)" stopOpacity="0" />
          </linearGradient>
          <filter id={`tfWGlow-${uid}`} x="-10%" y="-30%" width="120%" height="160%">
            <feGaussianBlur stdDeviation="2.4" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>
        {/* Subtle telemetry reference grid */}
        <line x1="0" y1={padT} x2={w} y2={padT} stroke="var(--line)" strokeOpacity="0.45" strokeDasharray="2 4" strokeWidth="0.75" />
        <line x1="0" y1={(padT + h - padB) / 2} x2={w} y2={(padT + h - padB) / 2} stroke="var(--line)" strokeOpacity="0.45" strokeDasharray="2 4" strokeWidth="0.75" />
        <path d={area} fill={`url(#tfWFill-${uid})`} />
        <path
          d={line}
          fill="none"
          stroke={`url(#tfWStroke-${uid})`}
          strokeWidth="2"
          strokeLinejoin="round"
          strokeLinecap="round"
          filter={`url(#tfWGlow-${uid})`}
        />
        {/* Live glowing scan tip */}
        {live && (
          <g className="tf-wave-tip">
            <circle cx={lastPt[0] - 2} cy={lastPt[1]} r="5" fill="var(--ok)" opacity="0.24" />
            <circle cx={lastPt[0] - 2} cy={lastPt[1]} r="2.4" fill="var(--ok)" />
          </g>
        )}
        {/* Hover crosshair */}
        {hoverPt && (
          <g>
            <line x1={hoverPt[0]} y1="0" x2={hoverPt[0]} y2={h} stroke="var(--text-2)" strokeOpacity="0.35" strokeDasharray="2 2" strokeWidth="1" />
            <circle cx={hoverPt[0]} cy={hoverPt[1]} r="3.5" fill="var(--text)" stroke="var(--opus)" strokeWidth="1.5" />
          </g>
        )}
      </svg>
      <div className="tf-wave-cap">
        <span>60s ago</span>
        {hoverVal !== null && hoverAgo !== null ? (
          <span className="tf-wave-hover">
            {hoverAgo === 0 ? 'now' : `-${hoverAgo}s`} · <b>{formatTps(hoverVal)}</b>
          </span>
        ) : (
          <span>
            peak <b>{formatTps(peak)}</b>
          </span>
        )}
        <span>now</span>
      </div>
    </div>
  );
}

/** Smooth glowing mini SVG sparkline used in model cards & agent dashboard */
function MiniSpark({ bins, family, compact }: { bins: number[]; family: string; compact?: boolean }) {
  const uid = useId().replace(/:/g, '');
  const w = compact ? 74 : 132;
  const h = compact ? 20 : 24;
  const max = Math.max(0.1, ...bins);
  const hasAny = bins.some((v) => v > 0.01);
  const step = w / Math.max(1, bins.length - 1);

  const pts = useMemo<[number, number][]>(
    () => bins.map((v, i) => [i * step, h - 2.5 - (v / max) * (h - 6)]),
    [bins, max, step, h],
  );
  const line = useMemo(() => smoothLinePath(pts), [pts]);
  const area = `${line} L ${w},${h} L 0,${h} Z`;
  const last = pts[pts.length - 1];

  return (
    <div className={`tf-spark-svg fam-${family} ${compact ? 'compact' : ''}`} aria-hidden>
      <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none">
        <defs>
          <linearGradient id={`tfSp-${uid}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--mc)" stopOpacity={hasAny ? '0.45' : '0.06'} />
            <stop offset="100%" stopColor="var(--mc)" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={area} fill={`url(#tfSp-${uid})`} />
        <path
          d={line}
          fill="none"
          stroke={hasAny ? 'var(--mc)' : 'var(--line-2)'}
          strokeWidth={compact ? '1.4' : '1.6'}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {hasAny && last && bins[bins.length - 1] > 0.05 && <circle cx={last[0] - 1.5} cy={last[1]} r="2" fill="var(--mc)" />}
      </svg>
    </div>
  );
}

/** Multi-segment token composition bar (Output / Input / Cache) */
function TokenMixBar({ out, input, cache, compact }: { out: number; input: number; cache: number; compact?: boolean }) {
  const total = Math.max(1, out + input + cache);
  const pOut = (out / total) * 100;
  const pIn = (input / total) * 100;
  const pCache = (cache / total) * 100;
  return (
    <div
      className={`tf-mix-bar ${compact ? 'compact' : ''}`}
      title={`Output ${formatTokens(out)} (${Math.round(pOut)}%) · Input ${formatTokens(input)} (${Math.round(pIn)}%) · Cache ${formatTokens(cache)} (${Math.round(pCache)}%)`}
    >
      {pOut > 0 && <i className="seg-out" style={{ width: `${Math.max(1.5, pOut)}%` }} />}
      {pIn > 0 && <i className="seg-in" style={{ width: `${Math.max(1.5, pIn)}%` }} />}
      {pCache > 0 && <i className="seg-cache" style={{ width: `${Math.max(1.5, pCache)}%` }} />}
    </div>
  );
}

function ModelCard({
  m,
  metric,
  selected,
  onToggleFilter,
}: {
  m: ModelFlowNode;
  metric: ThroughputMetric;
  selected: boolean;
  onToggleFilter: () => void;
}) {
  const pct = Math.round(m.share * 100);
  const live = m.liveTps > 0.05 || m.activeAgents > 0;
  return (
    <button
      type="button"
      className={`tf-mcard fam-${m.family} ${live ? 'live' : ''} ${selected ? 'selected' : ''}`}
      data-testid={`tf-model-${m.family}`}
      onClick={onToggleFilter}
      title={selected ? 'Click to show all models in Agent Dashboard' : `Click to filter Agent Dashboard to ${m.label}`}
    >
      <div className="tf-mhead">
        <span className="tf-mname">
          <i className={`tf-fam-dot ${live ? 'pulse' : ''}`} />
          <span className="tf-mname-txt">{m.label}</span>
        </span>
        <div className="tf-mhead-r">
          {live && <span className="tf-live-pill">LIVE</span>}
          <span className="tf-mprov">{m.provider}</span>
        </div>
      </div>
      <div className="tf-mrate">
        <div className="tf-mrate-l">
          <b className="num">{formatTps(m.tps)}</b>
          <span className="tf-mavg num" title="Average tok/s over active agent time">
            avg {formatTps(m.avgTps, true)}
          </span>
        </div>
        <span className="tf-mpct num">{pct}%</span>
      </div>
      <div className="tf-bar-track" title={`${pct}% of ${metric === 'out' ? 'output' : 'total'} tokens`}>
        <div className="tf-bar-fill" style={{ width: `${Math.max(2, pct)}%` }} />
      </div>
      <MiniSpark bins={m.spark} family={m.family} />
      <div className="tf-mfoot num">
        <span>
          {formatTokens(m.metricTokens)} {metric === 'out' ? 'out' : 'tok'}
        </span>
        <span>
          {m.activeAgents > 0 ? <b className="tf-mfoot-live">{m.activeAgents} live</b> : null}
          {m.activeAgents > 0 ? ' / ' : ''}
          {m.agentCount} {m.agentCount === 1 ? 'agent' : 'agents'}
        </span>
      </div>
    </button>
  );
}

function AgentCard({
  a,
  maxTokens,
  metric,
  onSelect,
}: {
  a: AgentFlowNode;
  maxTokens: number;
  metric: ThroughputMetric;
  onSelect: () => void;
}) {
  const pct = Math.round(a.share * 100);
  const relW = Math.max(3, Math.round((a.metricTokens / maxTokens) * 100));
  const gInfo = GOAL_INFO[a.goal];
  const streaming = a.liveTps > 0.05;
  const hot = streaming || a.active;
  const displayName = a.name === 'main' ? a.sessionTitle : a.name;
  const subText = a.name === 'main' ? 'main agent' : a.sessionTitle;
  const cacheTotal = a.cacheRead + a.cacheWrite;

  return (
    <div
      role="button"
      tabIndex={0}
      className={`tf-acard fam-${a.family} ${hot ? 'live' : ''} ${streaming ? 'streaming' : ''}`}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect();
        }
      }}
      title={a.description && a.description !== a.sessionTitle ? `${displayName} — ${a.description}` : `Inspect ${displayName}`}
    >
      <div className="tf-acard-top">
        <div className="tf-acard-id">
          <i className={`tf-status-dot st-${a.status} ${hot ? 'pulse' : ''}`} />
          <div className="tf-acard-titles">
            <span className="tf-acard-name">{displayName}</span>
            <span className="tf-acard-sub">
              {subText}
              {a.description && a.description !== a.sessionTitle ? ` · ${a.description}` : ''}
            </span>
          </div>
        </div>
        <div className="tf-acard-top-r">
          {streaming && <span className="tf-live-pill">LIVE</span>}
          <Icon name="chevronRight" size="xs" className="tf-acard-go" />
        </div>
      </div>

      <div className="tf-acard-chips">
        <span className={`tf-mchip fam-${a.family}`} title={a.modelLabel}>
          {a.modelLabel}
        </span>
        <span className={`tf-gchip g-${a.goal}`}>
          <Icon name={a.goal} size="xs" />
          {gInfo.word}
        </span>
      </div>

      <div className="tf-acard-telemetry">
        <div className="tf-acard-speed">
          <b className={`num ${streaming ? 'tf-hot' : ''}`}>{formatTps(streaming ? a.liveTps : a.tps)}</b>
          <span className="num">avg {formatTps(a.avgTps, true)}</span>
        </div>
        <MiniSpark bins={a.spark} family={a.family} compact />
      </div>

      <div className="tf-acard-meters">
        <div className="tf-acard-share">
          <div className={`tf-bar-track fam-${a.family}`}>
            <div className="tf-bar-fill" style={{ width: `${relW}%` }} />
          </div>
          <span className="num tf-acard-share-val">
            <b>{formatTokens(a.metricTokens)}</b> {metric === 'out' ? 'out' : 'tok'} · {pct}%
          </span>
        </div>
        <div className="tf-acard-mix">
          <TokenMixBar out={a.outTokens} input={a.inTokens} cache={cacheTotal} compact />
          <span className="tf-acard-mix-lbl num">
            <i className="k-out" />
            {formatTokens(a.outTokens)} out · <i className="k-in" />
            {formatTokens(a.inTokens)} in · <i className="k-cache" />
            {formatTokens(cacheTotal)} cache
          </span>
        </div>
      </div>
    </div>
  );
}

/**
 * The token flow page. Docked (beside "one session" / "all sessions") it starts on the scope of the page it sits next to and
 * follows it when that page changes; the scope buttons still let you look at the other one.
 */
export function TokenFlowPage({
  currentSession,
  onShowAgent,
  docked,
  defaultScope = 'all',
  onClose,
}: {
  currentSession: SessionView | null;
  onShowAgent: (sessionId: string, agentId: string | null) => void;
  docked?: boolean;
  defaultScope?: Scope;
  onClose?: () => void;
}) {
  const overview = useOverview();
  const now = useNow(1000);
  const [scope, setScope] = useState<Scope>(defaultScope);
  useEffect(() => setScope(defaultScope), [defaultScope]);
  const [metric, setMetric] = useState<ThroughputMetric>('out');
  const [windowMs, setWindowMs] = useState<ThroughputWindow>(30_000);
  const [destMode, setDestMode] = useState<DestMode>('goal');
  const [sort, setSort] = useState<AgentSort>('live');
  const [agentView, setAgentView] = useState<AgentViewMode>('cards');
  const [activeOnlyFilter, setActiveOnlyFilter] = useState(false);
  const [modelFilter, setModelFilter] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  // If scope is 'all', use live overview sessions (falling back to currentSession if overview is empty)
  const views = useMemo<SessionView[]>(() => {
    if (scope === 'current') return currentSession ? [currentSession] : [];
    const live = overview ?? [];
    if (live.length > 0) return live;
    return currentSession ? [currentSession] : [];
  }, [scope, overview, currentSession]);

  const flow = useMemo(() => computeTokenFlow(views, now, { metric, windowMs, destMode }), [views, now, metric, windowMs, destMode]);

  // Clear stale model filter if that model disappears from scope
  useEffect(() => {
    if (modelFilter && !flow.models.some((m) => m.id === modelFilter)) setModelFilter(null);
  }, [flow.models, modelFilter]);

  const filteredAgents = useMemo<AgentFlowNode[]>(() => {
    const q = query.trim().toLowerCase();
    const list = flow.agents.filter((a) => {
      if (activeOnlyFilter && !a.active && a.liveTps <= 0.05) return false;
      if (modelFilter && a.modelId !== modelFilter) return false;
      if (q) {
        const hay = `${a.name} ${a.sessionTitle} ${a.description} ${a.modelLabel} ${a.goal}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (sort === 'live') {
      list.sort((a, b) => {
        const aHot = a.liveTps > 0.05 ? 2 : a.active ? 1 : 0;
        const bHot = b.liveTps > 0.05 ? 2 : b.active ? 1 : 0;
        if (aHot !== bHot) return bHot - aHot;
        return b.tps - a.tps || b.metricTokens - a.metricTokens;
      });
    } else if (sort === 'avg') {
      list.sort((a, b) => b.avgTps - a.avgTps || b.tokens - a.tokens);
    } else if (sort === 'tokens') {
      list.sort((a, b) => b.metricTokens - a.metricTokens || b.tps - a.tps);
    } else {
      list.sort((a, b) => b.tps - a.tps || b.metricTokens - a.metricTokens);
    }
    return list;
  }, [flow.agents, sort, activeOnlyFilter, modelFilter, query]);

  const liveAgentCount = useMemo(
    () => flow.agents.filter((a) => a.active || a.liveTps > 0.05).length,
    [flow.agents],
  );
  const selectedModelObj = useMemo(
    () => (modelFilter ? flow.models.find((m) => m.id === modelFilter) ?? null : null),
    [flow.models, modelFilter],
  );
  const maxAgentTokens = Math.max(1, ...filteredAgents.map((a) => a.metricTokens));
  const loading = overview === null && !currentSession;
  const isLive = flow.collectiveLiveTps > 0.05;

  if (loading) {
    return (
      <div className="empty-state">
        <span className="loading">loading token flow…</span>
      </div>
    );
  }

  return (
    <div className={`tf-page ${docked ? 'tf-docked' : ''}`} data-testid={docked ? 'token-flow-dock' : 'token-flow-page'}>
      <div className="page-head">
        <h2>
          <Icon name="throughput" size="md" />
          {docked ? 'Token Flow' : <>Token Flow &amp; Speed</>}
        </h2>
        <span className="sub">
          {flow.sessionCount} {flow.sessionCount === 1 ? 'session' : 'sessions'} · {flow.modelCount} {flow.modelCount === 1 ? 'model' : 'models'} ·{' '}
          {flow.totalAgents} {flow.totalAgents === 1 ? 'agent' : 'agents'}
        </span>
        <div className="actions tf-controls">
          <div className="tf-seg" role="group" aria-label="Scope">
            <button className={scope === 'all' ? 'on' : ''} onClick={() => setScope('all')} data-testid="tf-scope-all">
              all live
            </button>
            <button className={scope === 'current' ? 'on' : ''} disabled={!currentSession} onClick={() => setScope('current')} data-testid="tf-scope-current">
              this session
            </button>
          </div>
          <div className="tf-seg" role="group" aria-label="Metric">
            <button
              className={metric === 'out' ? 'on' : ''}
              onClick={() => setMetric('out')}
              title="Output / generation tokens per second"
              data-testid="tf-metric-out"
            >
              output tok/s
            </button>
            <button
              className={metric === 'total' ? 'on' : ''}
              onClick={() => setMetric('total')}
              title="All tokens per second (input + output + cache)"
              data-testid="tf-metric-total"
            >
              total tok/s
            </button>
          </div>
          <div className="tf-seg" role="group" aria-label="Window">
            {WINDOWS.map((w) => (
              <button
                key={w.ms}
                className={windowMs === w.ms ? 'on' : ''}
                onClick={() => setWindowMs(w.ms)}
                title={w.ms === 0 ? 'Session active average tok/s' : `Rolling ${w.label} live window`}
                data-testid={`tf-win-${w.label}`}
              >
                {w.label}
              </button>
            ))}
          </div>
          {onClose && (
            <button className="btn-icon ghost" onClick={onClose} aria-label="close token flow" title="Close the token flow panel" data-testid="tf-dock-close">
              <Icon name="close" />
            </button>
          )}
        </div>
      </div>

      <div className="tf-scroll">
        {/* Hero Telemetry Strip */}
        <section className={`tf-hero ${isLive ? 'live' : ''}`}>
          <div className="tf-hero-main">
            <div className="tf-hero-label">
              <span className={`tf-live-dot ${isLive ? 'on' : ''}`} />
              <span>
                collective {metric === 'out' ? 'output' : 'total'} speed {windowMs === 0 ? '(avg)' : `(${windowMs / 1000}s)`}
              </span>
              {liveAgentCount > 0 && (
                <span className="tf-hero-badge num">
                  {liveAgentCount} live
                </span>
              )}
            </div>
            <div className={`tf-hero-big num ${isLive ? 'hot' : ''}`} data-testid="tf-collective-tps">
              {formatTps(flow.collectiveTps)}
            </div>
            <div className="tf-hero-sub num">
              <span>
                avg <b>{formatTps(flow.collectiveAvgTps)}</b>
              </span>
              <span>
                total <b>{formatTokens(flow.totalTokens)}</b>
              </span>
            </div>
            <div className="tf-hero-mix">
              <TokenMixBar out={flow.totalOut} input={flow.totalIn} cache={flow.totalCache} />
              <div className="tf-hero-mix-cap num">
                <span>
                  <i className="k-out" />
                  {formatTokens(flow.totalOut)} out
                </span>
                <span>
                  <i className="k-in" />
                  {formatTokens(flow.totalIn)} in
                </span>
                <span>
                  <i className="k-cache" />
                  {formatTokens(flow.totalCache)} cache
                </span>
              </div>
            </div>
          </div>

          <CollectiveWaveform bins={flow.timeline} peak={flow.peakTps} live={isLive} />

          {/* Majority Callout with Share Bars */}
          <div className="tf-majority" data-testid="tf-majority">
            <div className="tf-maj-title">where the majority goes</div>
            <div className="tf-maj-rows">
              <div className="tf-maj-item">
                <div className="tf-maj-row">
                  <span className="k">top model</span>
                  <b className={flow.topModel ? `fam-${flow.topModel.family}` : ''}>
                    {flow.topModel ? flow.topModel.label : '—'}
                  </b>
                  <span className="tf-maj-pct num">{flow.topModel ? `${Math.round(flow.topModel.share * 100)}%` : ''}</span>
                </div>
                <div className={`tf-maj-bar ${flow.topModel ? `fam-${flow.topModel.family}` : ''}`}>
                  <i style={{ width: `${flow.topModel ? Math.max(4, Math.round(flow.topModel.share * 100)) : 0}%` }} />
                </div>
              </div>

              <div className="tf-maj-item">
                <div className="tf-maj-row">
                  <span className="k">top agent</span>
                  <b>
                    {flow.topAgent ? (flow.topAgent.name === 'main' ? flow.topAgent.sessionTitle : flow.topAgent.name) : '—'}
                  </b>
                  <span className="tf-maj-pct num">{flow.topAgent ? `${Math.round(flow.topAgent.share * 100)}%` : ''}</span>
                </div>
                <div className={`tf-maj-bar ${flow.topAgent ? `fam-${flow.topAgent.family}` : ''}`}>
                  <i style={{ width: `${flow.topAgent ? Math.max(4, Math.round(flow.topAgent.share * 100)) : 0}%` }} />
                </div>
              </div>

              <div className="tf-maj-item">
                <div className="tf-maj-row">
                  <span className="k">{destMode === 'goal' ? 'top work' : 'top kind'}</span>
                  <b className={flow.topDest ? `g-${flow.topDest.colorKey}` : ''}>
                    {flow.topDest ? flow.topDest.label : '—'}
                  </b>
                  <span className="tf-maj-pct num">{flow.topDest ? `${Math.round(flow.topDest.share * 100)}%` : ''}</span>
                </div>
                <div className={`tf-maj-bar ${flow.topDest ? `g-${flow.topDest.colorKey}` : 'fam-fable'}`}>
                  <i style={{ width: `${flow.topDest ? Math.max(4, Math.round(flow.topDest.share * 100)) : 0}%` }} />
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Interactive Animated Photon Conduit Token Flow Canvas */}
        <section className="tf-card tf-flow-card">
          <div className="tf-sec-head">
            <div className="tf-sec-title">
              <h3>
                <span className={`tf-live-dot ${isLive ? 'on' : ''}`} />
                Live Token Flow
              </h3>
              <span className="tf-sec-sub">
                conduit energy &amp; plasma speed = tok/s · hover any node or stream to trace end-to-end · click an agent to inspect
              </span>
            </div>
            <div className="tf-seg" role="group" aria-label="Destination grouping">
              <button className={destMode === 'goal' ? 'on' : ''} onClick={() => setDestMode('goal')} data-testid="tf-dest-goal">
                by work
              </button>
              <button className={destMode === 'kind' ? 'on' : ''} onClick={() => setDestMode('kind')} data-testid="tf-dest-kind">
                by token type
              </button>
            </div>
          </div>
          <TokenFlowCanvas
            flow={flow}
            destLabel={destMode === 'goal' ? 'Where Tokens Go (Work)' : 'Where Tokens Go (Type)'}
            onSelectAgent={(sid, aid) => onShowAgent(sid, aid)}
          />
        </section>

        {/* Collective by Model */}
        <section className="tf-card">
          <div className="tf-sec-head">
            <div>
              <h3>By Model</h3>
              <span className="tf-sec-sub">collective tok/s and token share across every model · click a card to filter agents</span>
            </div>
            {selectedModelObj && (
              <button className="tf-filter-pill" onClick={() => setModelFilter(null)}>
                <span>model: {selectedModelObj.label}</span>
                <Icon name="close" size="xs" />
              </button>
            )}
          </div>
          {flow.models.length === 0 ? (
            <div className="tf-empty-inline">No model usage recorded yet.</div>
          ) : (
            <div className="tf-model-grid" data-testid="tf-model-grid">
              {flow.models.map((m) => (
                <ModelCard
                  key={m.id}
                  m={m}
                  metric={metric}
                  selected={modelFilter === m.id}
                  onToggleFilter={() => setModelFilter((cur) => (cur === m.id ? null : m.id))}
                />
              ))}
            </div>
          )}
        </section>

        {/* Overhauled Agent Dashboard */}
        <section className="tf-card tf-agent-dash">
          <div className="tf-sec-head">
            <div className="tf-dash-title">
              <div className="tf-dash-title-row">
                <h3>Agent Dashboard</h3>
                {liveAgentCount > 0 && (
                  <span className="tf-dash-live-badge num">
                    <i className="tf-live-dot on" />
                    {liveAgentCount} active
                  </span>
                )}
                <span className="tf-dash-count num">
                  {filteredAgents.length}
                  {filteredAgents.length !== flow.agents.length ? ` / ${flow.agents.length}` : ''}
                </span>
              </div>
              <span className="tf-sec-sub">live per-agent throughput, 60s sparkline, token mix and share · click any agent to open</span>
            </div>

            <div className="tf-dash-controls">
              {flow.agents.length > 3 && (
                <div className="tf-search">
                  <Icon name="search" size="xs" />
                  <input
                    type="text"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="filter agents…"
                    aria-label="Filter agents"
                  />
                  {query && (
                    <button type="button" className="tf-search-clear" onClick={() => setQuery('')} aria-label="Clear filter">
                      <Icon name="close" size="xs" />
                    </button>
                  )}
                </div>
              )}

              <div className="tf-seg" role="group" aria-label="Filter active agents">
                <button className={!activeOnlyFilter ? 'on' : ''} onClick={() => setActiveOnlyFilter(false)}>
                  all
                </button>
                <button className={activeOnlyFilter ? 'on' : ''} onClick={() => setActiveOnlyFilter(true)}>
                  live ({liveAgentCount})
                </button>
              </div>

              <div className="tf-seg" role="group" aria-label="Sort agents">
                <button className={sort === 'live' ? 'on' : ''} onClick={() => setSort('live')}>
                  live first
                </button>
                <button className={sort === 'tps' ? 'on' : ''} onClick={() => setSort('tps')}>
                  tok/s
                </button>
                <button className={sort === 'avg' ? 'on' : ''} onClick={() => setSort('avg')}>
                  avg
                </button>
                <button className={sort === 'tokens' ? 'on' : ''} onClick={() => setSort('tokens')}>
                  tokens
                </button>
              </div>

              <div className="tf-seg" role="group" aria-label="Dashboard layout">
                <button
                  className={agentView === 'cards' ? 'on' : ''}
                  onClick={() => setAgentView('cards')}
                  title="Telemetry card grid"
                  aria-label="Card grid view"
                >
                  <Icon name="overview" size="xs" />
                </button>
                <button
                  className={agentView === 'table' ? 'on' : ''}
                  onClick={() => setAgentView('table')}
                  title="Compact table view"
                  aria-label="Compact table view"
                >
                  <Icon name="checklist" size="xs" />
                </button>
              </div>
            </div>
          </div>

          {filteredAgents.length === 0 ? (
            <div className="tf-empty-inline">
              {flow.agents.length === 0
                ? 'No agents with token usage yet.'
                : 'No agents match the active filters.'}
              {(activeOnlyFilter || modelFilter || query) && (
                <button
                  type="button"
                  className="tf-reset-btn"
                  onClick={() => {
                    setActiveOnlyFilter(false);
                    setModelFilter(null);
                    setQuery('');
                  }}
                >
                  reset filters
                </button>
              )}
            </div>
          ) : agentView === 'cards' ? (
            <div className="tf-agent-grid" data-testid="tf-agent-table">
              {filteredAgents.map((a) => (
                <AgentCard
                  key={a.key}
                  a={a}
                  maxTokens={maxAgentTokens}
                  metric={metric}
                  onSelect={() => onShowAgent(a.sessionId, a.agentId)}
                />
              ))}
            </div>
          ) : (
            <div className="tf-table-wrap">
              <table className="tf-table" data-testid="tf-agent-table">
                <thead>
                  <tr>
                    <th>agent</th>
                    <th>model</th>
                    <th>work</th>
                    <th>60s</th>
                    <th className="r">live tok/s</th>
                    <th className="r">avg tok/s</th>
                    <th>share of tokens</th>
                    <th className="r">tokens</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredAgents.map((a) => {
                    const pct = Math.round(a.share * 100);
                    const barW = Math.max(2, Math.round((a.metricTokens / maxAgentTokens) * 100));
                    const gInfo = GOAL_INFO[a.goal];
                    return (
                      <tr key={a.key} className={a.active || a.liveTps > 0.05 ? 'active' : ''} onClick={() => onShowAgent(a.sessionId, a.agentId)}>
                        <td>
                          <div className="tf-acell">
                            <i className={`tf-status-dot st-${a.status} ${a.active || a.liveTps > 0.05 ? 'pulse' : ''}`} />
                            <div className="tf-anames">
                              <span className="tf-aname">{a.name === 'main' ? a.sessionTitle : a.name}</span>
                              <span className="tf-asub">
                                {a.name === 'main' ? 'main agent' : a.sessionTitle}
                                {a.description && a.description !== a.sessionTitle ? ` · ${a.description}` : ''}
                              </span>
                            </div>
                          </div>
                        </td>
                        <td>
                          <span className={`tf-mchip fam-${a.family}`}>{a.modelLabel}</span>
                        </td>
                        <td>
                          <span className={`tf-gchip g-${a.goal}`}>
                            <Icon name={a.goal} size="xs" />
                            {gInfo.word}
                          </span>
                        </td>
                        <td>
                          <MiniSpark bins={a.spark} family={a.family} compact />
                        </td>
                        <td className={`r num ${a.liveTps > 0.05 ? 'tf-hot' : 'muted'}`}>{formatTps(a.liveTps)}</td>
                        <td className="r num muted">{formatTps(a.avgTps)}</td>
                        <td className="tf-share-col">
                          <div className="tf-share-row">
                            <div className={`tf-bar-track fam-${a.family}`}>
                              <div className="tf-bar-fill" style={{ width: `${barW}%` }} />
                            </div>
                            <span className="num tf-pct">{pct}%</span>
                          </div>
                        </td>
                        <td
                          className="r num"
                          title={`out ${formatTokens(a.outTokens)} · in ${formatTokens(a.inTokens)} · cache ${formatTokens(a.cacheRead + a.cacheWrite)}`}
                        >
                          {formatTokens(a.metricTokens)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
