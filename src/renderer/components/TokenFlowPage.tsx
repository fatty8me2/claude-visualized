import { useEffect, useMemo, useState } from 'react';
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
type AgentSort = 'tps' | 'avg' | 'tokens';

const WINDOWS: readonly { ms: ThroughputWindow; label: string }[] = [
  { ms: 15_000, label: '15s' },
  { ms: 30_000, label: '30s' },
  { ms: 60_000, label: '60s' },
  { ms: 0, label: 'avg' },
];

/** 60-second collective tok/s live area waveform */
function CollectiveWaveform({ bins, peak }: { bins: number[]; peak: number }) {
  const w = 320;
  const h = 54;
  const max = Math.max(1, peak, ...bins);
  const step = w / Math.max(1, bins.length - 1);
  const pts = bins.map((v, i) => {
    const x = i * step;
    const y = h - 4 - (v / max) * (h - 10);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const line = `M ${pts.join(' L ')}`;
  const area = `${line} L ${w},${h} L 0,${h} Z`;
  return (
    <div className="tf-wave" title={`Collective tok/s over the last 60s (peak ${formatTps(peak)})`}>
      <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden>
        <defs>
          <linearGradient id="tfWaveGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--opus)" stopOpacity="0.5" />
            <stop offset="100%" stopColor="var(--opus)" stopOpacity="0.02" />
          </linearGradient>
        </defs>
        <path d={area} fill="url(#tfWaveGrad)" />
        <path d={line} fill="none" stroke="var(--opus)" strokeWidth="1.75" strokeLinejoin="round" />
      </svg>
      <div className="tf-wave-cap">
        <span>60s ago</span>
        <span>peak {formatTps(peak)}</span>
        <span>now</span>
      </div>
    </div>
  );
}

/** 30-bin mini sparkline inside a model card */
function ModelSpark({ bins, family }: { bins: number[]; family: string }) {
  const max = Math.max(1, ...bins);
  return (
    <div className={`tf-mspark fam-${family}`} aria-hidden>
      {bins.map((v, i) => (
        <i key={i} className={v > 0 ? 'on' : ''} style={{ transform: `scaleY(${v > 0 ? 0.16 + 0.84 * (v / max) : 0.08})` }} />
      ))}
    </div>
  );
}

function ModelCard({ m, metric }: { m: ModelFlowNode; metric: ThroughputMetric }) {
  const pct = Math.round(m.share * 100);
  const live = m.liveTps > 0.05;
  return (
    <div className={`tf-mcard fam-${m.family} ${live ? 'live' : ''}`} data-testid={`tf-model-${m.family}`}>
      <div className="tf-mhead">
        <span className="tf-mname">
          <i className="tf-fam-dot" />
          {m.label}
        </span>
        <span className="tf-mprov">{m.provider}</span>
      </div>
      <div className="tf-mrate">
        <b className="num">{formatTps(m.tps)}</b>
        <span className="tf-mavg num" title="Average tok/s over active agent time">
          avg {formatTps(m.avgTps, true)}
        </span>
      </div>
      <div className="tf-bar-track" title={`${pct}% of ${metric === 'out' ? 'output' : 'total'} tokens`}>
        <div className="tf-bar-fill" style={{ width: `${Math.max(2, pct)}%` }} />
      </div>
      <ModelSpark bins={m.spark} family={m.family} />
      <div className="tf-mfoot num">
        <span>
          {pct}% · {formatTokens(m.metricTokens)} {metric === 'out' ? 'out' : 'tok'}
        </span>
        <span>
          {m.activeAgents > 0 ? `${m.activeAgents} active / ` : ''}
          {m.agentCount} {m.agentCount === 1 ? 'agent' : 'agents'}
        </span>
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
  const [sort, setSort] = useState<AgentSort>('tps');

  // If scope is 'all', use live overview sessions (falling back to currentSession if overview is empty)
  const views = useMemo<SessionView[]>(() => {
    if (scope === 'current') return currentSession ? [currentSession] : [];
    const live = overview ?? [];
    if (live.length > 0) return live;
    return currentSession ? [currentSession] : [];
  }, [scope, overview, currentSession]);

  const flow = useMemo(() => computeTokenFlow(views, now, { metric, windowMs, destMode }), [views, now, metric, windowMs, destMode]);

  const sortedAgents = useMemo<AgentFlowNode[]>(() => {
    const list = [...flow.agents];
    if (sort === 'avg') list.sort((a, b) => b.avgTps - a.avgTps || b.tokens - a.tokens);
    else if (sort === 'tokens') list.sort((a, b) => b.metricTokens - a.metricTokens || b.tps - a.tps);
    else list.sort((a, b) => b.tps - a.tps || b.metricTokens - a.metricTokens);
    return list;
  }, [flow.agents, sort]);

  const maxAgentTokens = Math.max(1, ...sortedAgents.map((a) => a.metricTokens));
  const loading = overview === null && !currentSession;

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
        <section className="tf-hero">
          <div className="tf-hero-main">
            <div className="tf-hero-label">
              <span className={`tf-live-dot ${flow.collectiveLiveTps > 0.05 ? 'on' : ''}`} />
              collective {metric === 'out' ? 'output' : 'total'} speed {windowMs === 0 ? '(avg)' : `(${windowMs / 1000}s)`}
            </div>
            <div className="tf-hero-big num" data-testid="tf-collective-tps">
              {formatTps(flow.collectiveTps)}
            </div>
            <div className="tf-hero-sub num">
              <span>
                session avg <b>{formatTps(flow.collectiveAvgTps)}</b>
              </span>
              <span>
                total <b>{formatTokens(flow.totalTokens)}</b> ({formatTokens(flow.totalOut)} out · {formatTokens(flow.totalCache)} cache)
              </span>
            </div>
          </div>

          <CollectiveWaveform bins={flow.timeline} peak={flow.peakTps} />

          {/* Majority Callout */}
          <div className="tf-majority" data-testid="tf-majority">
            <div className="tf-maj-title">where the majority goes</div>
            <div className="tf-maj-rows">
              <div className="tf-maj-row">
                <span className="k">top model</span>
                <b className={flow.topModel ? `fam-${flow.topModel.family}` : ''}>
                  {flow.topModel ? `${flow.topModel.label} (${Math.round(flow.topModel.share * 100)}%)` : '—'}
                </b>
              </div>
              <div className="tf-maj-row">
                <span className="k">top agent</span>
                <b>
                  {flow.topAgent
                    ? `${flow.topAgent.name === 'main' ? flow.topAgent.sessionTitle : flow.topAgent.name} (${Math.round(flow.topAgent.share * 100)}%)`
                    : '—'}
                </b>
              </div>
              <div className="tf-maj-row">
                <span className="k">{destMode === 'goal' ? 'top work' : 'top kind'}</span>
                <b>{flow.topDest ? `${flow.topDest.label} (${Math.round(flow.topDest.share * 100)}%)` : '—'}</b>
              </div>
            </div>
          </div>
        </section>

        {/* Interactive Animated Token Flow Canvas */}
        <section className="tf-card tf-flow-card">
          <div className="tf-sec-head">
            <div>
              <h3>Live Token Flow</h3>
              <span className="tf-sec-sub">
                ribbon width = share of tokens · particle speed &amp; density = tok/s · hover to trace · click an agent to open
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
              <span className="tf-sec-sub">collective tok/s and token share across every model</span>
            </div>
          </div>
          {flow.models.length === 0 ? (
            <div className="tf-empty-inline">No model usage recorded yet.</div>
          ) : (
            <div className="tf-model-grid" data-testid="tf-model-grid">
              {flow.models.map((m) => (
                <ModelCard key={m.id} m={m} metric={metric} />
              ))}
            </div>
          )}
        </section>

        {/* Individual by Agent */}
        <section className="tf-card">
          <div className="tf-sec-head">
            <div>
              <h3>By Agent</h3>
              <span className="tf-sec-sub">individual tok/s and token consumption per agent</span>
            </div>
            <div className="tf-seg" role="group" aria-label="Sort agents">
              <button className={sort === 'tps' ? 'on' : ''} onClick={() => setSort('tps')}>
                by tok/s
              </button>
              <button className={sort === 'avg' ? 'on' : ''} onClick={() => setSort('avg')}>
                by avg
              </button>
              <button className={sort === 'tokens' ? 'on' : ''} onClick={() => setSort('tokens')}>
                by tokens
              </button>
            </div>
          </div>
          {sortedAgents.length === 0 ? (
            <div className="tf-empty-inline">No agents with token usage yet.</div>
          ) : (
            <div className="tf-table-wrap">
              <table className="tf-table" data-testid="tf-agent-table">
                <thead>
                  <tr>
                    <th>agent</th>
                    <th>model</th>
                    <th>work</th>
                    <th className="r">live tok/s</th>
                    <th className="r">avg tok/s</th>
                    <th>share of tokens</th>
                    <th className="r">tokens</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedAgents.map((a) => {
                    const pct = Math.round(a.share * 100);
                    const barW = Math.max(2, Math.round((a.metricTokens / maxAgentTokens) * 100));
                    const gInfo = GOAL_INFO[a.goal];
                    return (
                      <tr key={a.key} className={a.active ? 'active' : ''} onClick={() => onShowAgent(a.sessionId, a.agentId)}>
                        <td>
                          <div className="tf-acell">
                            <i className={`tf-status-dot st-${a.status}`} />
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
                          <span className={`tf-gchip g-${a.goal}`}>{gInfo.word}</span>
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
