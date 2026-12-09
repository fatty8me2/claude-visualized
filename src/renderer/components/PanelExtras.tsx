// The sections an overview panel adds as it grows (see core/panelContent.ts): the insight rail, the live feed, the plan strip and
// the agent table. Each is memoized on the session view (and a coarse clock for rates), so a panel only re-renders them when its
// own session changed.
import { memo, useEffect, useMemo, useRef, type CSSProperties } from 'react';
import { agentGoal, agentInsight } from '@core/insight';
import { computeStepStatus, planProgress, resolvePlan } from '@core/plan';
import { compactForecast, ctxTone } from '@core/panelContent';
import { formatUSD } from '@core/pricing';
import { sessionInsights } from '@core/sessionInsights';
import { MAIN, sessionToolCount, type AgentNode, type SessionView } from '@core/state';
import { formatDuration, formatTokens } from '@core/summarize';
import { GoalBadge } from './GoalBadge';
import { agentName, clock, displayStatus, famClass } from '../util';
import type { PromptEta } from '@core/eta';
import { fmtClock, fmtLeft, fmtSpan } from '../eta';

/** does the session have a plan or todo list to show? (cheap: the parse is only done when the strip renders) */
export const hasPlanSource = (v: SessionView) => !!v.plan || v.todos.length > 0;

/** text whose characters roll in when they change (a changed digit re-mounts and slides up; unchanged ones hold still) */
export const Roll = memo(function Roll({ text }: { text: string }) {
  return (
    <span className="roll" aria-label={text}>
      {[...text].map((ch, i) => (
        <span key={`${i}:${ch}`} aria-hidden style={{ '--i': i } as CSSProperties}>
          {ch}
        </span>
      ))}
    </span>
  );
});

function Spark30({ counts }: { counts: number[] }) {
  const max = Math.max(1, ...counts);
  const H = 34;
  // a line through the bar tops draws itself in; the bars grow from the baseline one after another
  const pts = counts.map((c, i) => `${i * 6 + 3},${(H - (c ? Math.max(2, (c / max) * (H - 2)) : 1)).toFixed(1)}`);
  return (
    <svg className="px-spark" viewBox={`0 0 ${counts.length * 6} ${H}`} preserveAspectRatio="none" aria-label="tool calls per minute, last 30 minutes">
      {counts.map((c, i) => {
        const h = c ? Math.max(2, (c / max) * (H - 2)) : 1;
        return (
          <rect
            key={i}
            x={i * 6 + 0.5}
            y={H - h}
            width={5}
            height={h}
            rx={1}
            style={{ '--i': i } as CSSProperties}
            className={c ? (i === counts.length - 1 ? 'now' : 'on') : ''}
          />
        );
      })}
      <polyline className="line" points={pts.join(' ')} pathLength={1} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

const rate = (n: number) => `${formatTokens(Math.round(n))}/min`;

/** B: activity sparkline, burn rate, context forecast and agent counts */
export const InsightRail = memo(function InsightRail({ v, tick, side = false }: { v: SessionView; tick: number; side?: boolean }) {
  const ins = useMemo(() => sessionInsights(v, tick), [v, tick]);
  const { pct, minutesToCompact } = ins.context;
  const tone = ctxTone(pct);
  const fc = compactForecast(minutesToCompact);
  const c = ins.agents;
  const calls = ins.toolsPerMin.reduce((n, x) => n + x, 0);
  return (
    <div className={`px-rail ${side ? 'side' : ''}`} data-testid={side ? 'px-side-rail' : 'px-rail'}>
      <div className="cell wide">
        <div className="k">activity · 30 min</div>
        <Spark30 counts={ins.toolsPerMin} />
        <div className="axis">
          <span>-30m</span>
          <span>-15m</span>
          <span>now</span>
        </div>
        <span className="sr-only">{calls} tool calls</span>
      </div>
      <div className="cell">
        <div className="k">burn rate</div>
        <div className="big">
          <Roll text={ins.burn.tokensPerMin > 0 ? rate(ins.burn.tokensPerMin) : '–'} />
        </div>
        <div className="sub">
          {ins.burn.costPerHour != null ? `est. ~${formatUSD(ins.burn.costPerHour)}/h` : 'cost unknown'} · {ins.burn.toolsPerMin.toFixed(1)} tools/min
        </div>
      </div>
      <div className="cell">
        <div className="k">main context</div>
        <div className={`big ${tone}`}>
          <Roll text={pct == null ? '–' : `${Math.round(pct)}%`} />
        </div>
        <div className="track">
          <i className={tone} style={{ '--p': Math.min(1, (pct ?? 0) / 100) } as CSSProperties} />
        </div>
        <div className={`sub ${fc.tone === 'warn' ? 'warn' : ''}`} data-testid="px-compact">
          {fc.text}
        </div>
      </div>
      <div className="cell">
        <div className="k">subagents</div>
        <div className="counts">
          <span className={c.working ? 'ok' : 'faint'} title="Subagents doing something right now">
            <b>
              <Roll text={String(c.working)} />
            </b>{' '}
            working
          </span>
          <span className={c.idle ? 'warn' : 'faint'} title="Subagents still open but doing nothing themselves: waiting on their own subagents, or quiet">
            <b>
              <Roll text={String(c.idle)} />
            </b>{' '}
            idle
          </span>
          <span className={c.waiting ? 'warn' : 'faint'}>
            <b>
              <Roll text={String(c.waiting)} />
            </b>{' '}
            waiting
          </span>
          <span className={c.done ? 'run' : 'faint'}>
            <b>
              <Roll text={String(c.done)} />
            </b>{' '}
            done
          </span>
          <span className={c.error ? 'err' : 'faint'}>
            <b>
              <Roll text={String(c.error)} />
            </b>{' '}
            failed
          </span>
        </div>
      </div>
    </div>
  );
});

/** C: colour-coded ticker of the newest log lines, filling the height it is given (older lines are clipped at the top) */
export const LiveFeed = memo(function LiveFeed({ v, count = 40, testId = 'px-feed' }: { v: SessionView; count?: number; testId?: string }) {
  const lines = useMemo(() => v.log.filter((l) => l.kind !== 'text').slice(-count), [v.log, count]);
  const toolCalls = useMemo(() => sessionToolCount({ agents: v.agents }), [v.agents]);
  // the first paint cascades the newest lines in; lines that arrive later just slide in
  const first = useRef(true);
  useEffect(() => void (first.current = false), []);
  return (
    <div className="px-feed" data-testid={testId}>
      <div className="px-title">
        <i className="live-dot" aria-hidden />
        live feed
        <span className="px-tools" data-testid={`${testId}-tools`} title="Running total of tool calls across all agents in this session">
          <b>
            <Roll text={toolCalls.toLocaleString()} />
          </b>{' '}
          {toolCalls === 1 ? 'tool call' : 'tool calls'}
        </span>
      </div>
      <div className="lines">
        {lines.length === 0 && <div className="empty-note">no activity yet</div>}
        {lines.map((l, i) => (
          <div key={l.seq} className={`ln k-${l.kind}`} style={{ '--d': first.current ? Math.max(0, 9 - (lines.length - 1 - i)) : 0 } as CSSProperties}>
            <span className="t">{clock(l.ts)}</span>
            <span className={`who ${famClass(v.agents[l.agentId]?.model)}`}>{agentName(v.agents[l.agentId])}</span>
            <span className="tx">{l.text}</span>
          </div>
        ))}
      </div>
    </div>
  );
});

/** E: the plan's steps as a strip of done / in progress / pending (only rendered when the session has a plan) */
export const PlanStrip = memo(function PlanStrip({ v }: { v: SessionView }) {
  const m = useMemo(() => {
    const r = resolvePlan(v.plan, v.todos);
    if (!r) return null;
    const agents = Object.values(v.agents).map((a) => ({
      id: a.id,
      kind: a.kind,
      agentType: a.agentType,
      description: a.description,
      status: a.status,
      lastText: a.lastText,
      prompt: a.prompt,
      startedAt: a.startedAt,
    }));
    const st = computeStepStatus(r.parsed.steps, v.todos, agents, { since: r.origin === 'todos' ? undefined : v.plan?.since });
    return { steps: r.parsed.steps, st, ...planProgress(st) };
  }, [v.plan, v.todos, v.agents]);
  if (!m || m.total === 0) return null;
  return (
    <div className="px-plan" data-testid="px-plan">
      <div className="px-title">
        plan{' '}
        <b>
          {m.done}/{m.total}
        </b>
        <span className="pbar">
          <i style={{ '--p': m.done / Math.max(1, m.total) } as CSSProperties} />
        </span>
      </div>
      <div className="steps">
        {m.steps.map((s, i) => {
          const st = m.st[i].status;
          return (
            <div key={s.id} className={`step ${st}`} title={m.st[i].reasons.join('\n')}>
              <span className="g" aria-hidden>
                {st === 'done' ? '✓' : st === 'in_progress' ? '▸' : '○'}
              </span>
              <span className="tx">{s.title || s.text}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
});

const rank = (a: AgentNode) => (a.status === 'running' ? 0 : a.status === 'waiting' ? 1 : a.status === 'error' ? 2 : 3);
/**
 * Within a status group, an order that does not change while agents work: running and waiting ones by when they started,
 * finished ones newest first. (Sorting by last activity made rows swap places on every event while several agents ran.)
 */
const steadyOrder = (x: AgentNode, y: AgentNode) =>
  (rank(x) < 2 ? x.startedAt - y.startedAt : (y.endedAt ?? y.lastActivity) - (x.endedAt ?? x.lastActivity)) || x.id.localeCompare(y.id);

/** F: running agents first, then waiting, failed and finished: goal glyph, name, what it is doing, elapsed time, tokens */
export const AgentTable = memo(function AgentTable({ v, now, rows }: { v: SessionView; now: number; rows: number }) {
  const list = useMemo(
    () =>
      Object.values(v.agents)
        .filter((a) => a.kind !== 'workflow')
        .sort((x, y) => rank(x) - rank(y) || (x.id === MAIN ? -1 : y.id === MAIN ? 1 : 0) || steadyOrder(x, y)),
    [v.agents],
  );
  const shown = list.slice(0, rows);
  const tok = (a: AgentNode) => a.tokens.in + a.tokens.out + a.tokens.cacheRead + a.tokens.cacheWrite;
  const maxTok = Math.max(1, ...list.map(tok));
  const plan = v.mode === 'plan';
  return (
    <div className="px-table" data-testid="px-table">
      <div className="px-title">
        agents <b>{list.length}</b>
      </div>
      <div className="trow th">
        <span />
        <span>agent</span>
        <span>doing</span>
        <span className="r">time</span>
        <span className="r">tokens</span>
      </div>
      {shown.map((a) => {
        const st = displayStatus(a, now, v.proc?.status);
        const end = a.endedAt ?? (a.status === 'running' ? now : a.lastActivity);
        return (
          <div key={a.id} className={`trow ${st} ${famClass(a.model)}`}>
            <GoalBadge goal={agentGoal(a, plan)} glyphOnly />
            <span className="nm" title={a.description}>
              <i className={`sd ${st}`} />
              {a.kind === 'main' ? 'main' : a.description || agentName(a)}
            </span>
            <span className="act">{agentInsight(v.agents, a, now, plan).activity.phrase}</span>
            <span className="r">{formatDuration(Math.max(0, end - a.startedAt))}</span>
            <span className="r tk" style={{ '--w': tok(a) / maxTok } as CSSProperties}>
              {formatTokens(tok(a))}
            </span>
          </div>
        );
      })}
      {list.length > shown.length && <div className="more">+{list.length - shown.length} more</div>}
    </div>
  );
});

/** the slim rail of a short, wide small-tier panel: sparkline and gauges stacked beside the graph, with the newest few log lines */
export const SideRail = memo(function SideRail({ v, tick, feed }: { v: SessionView; tick: number; feed: boolean }) {
  return (
    <aside className="ov-side" data-testid="px-side">
      <InsightRail v={v} tick={tick} side />
      {feed && <LiveFeed v={v} count={6} testId="px-side-feed" />}
    </aside>
  );
});

// ---------- the prompt's time estimate ----------

const SHIP_ORDER = ['commit', 'push', 'release'] as const;
const SHIP_WORD: Record<PromptEta['finishLine'], string> = { release: 'ready for updates', push: 'on GitHub', commit: 'committed', turn: '' };

/** the words for a prompt estimate: a short readout, a one-line mini version and the tooltip. Always an estimate ("~", "est."). */
export function promptEtaText(p: PromptEta, now: number) {
  const late = p.state === 'running' && p.finishAt != null && p.finishAt < now;
  let label: string;
  if (p.state === 'done') label = p.finishAt ? `done ${fmtClock(p.finishAt)}` : 'done';
  else if (p.state === 'waiting') label = 'waiting for you';
  else if (p.finishAt == null) label = `estimating · ${fmtSpan(now - p.startedAt)}`;
  else label = late ? 'running long' : fmtLeft(p.finishAt - now);
  const ships = p.finishLine !== 'turn' && p.shipAt != null && p.state !== 'done';
  const mini =
    p.state === 'running' && p.finishAt != null && !late
      ? `prompt ${label}${ships ? ` · ${p.finishLine} ≈ ${fmtClock(p.shipAt!)}` : ''}`
      : p.state === 'running' && p.finishAt == null
        ? `prompt ${label}`
        : label === 'running long'
          ? 'prompt running long'
          : label;
  // the overview has room for the finish time and the finish line, in the words the session's progress strip uses
  const lineStage = p.stages.find((s) => s.key === p.finishLine);
  const lineWord = SHIP_WORD[p.finishLine];
  const wide =
    p.state === 'running' && p.finishAt != null && !late
      ? `${label} · ${fmtClock(p.finishAt)}${ships && lineWord ? ` · ${lineWord} ≈ ${fmtClock(p.shipAt!)}${lineStage?.plan === 'later' ? ' after your go-ahead' : ''}` : ''}`
      : p.state === 'done' && lineWord && lineStage?.state === 'done' && lineStage.at
        ? `${label} · ${lineWord} ${fmtClock(lineStage.at)}`
        : label;
  const lines: string[] = [];
  if (p.state === 'done')
    lines.push(p.finishAt ? `This prompt finished at ${fmtClock(p.finishAt)} (took ${fmtSpan(p.finishAt - p.startedAt)})` : 'This prompt is done');
  else if (p.state === 'waiting') lines.push('Waiting for you; the estimate resumes when you answer');
  else if (p.finishAt == null) lines.push('Estimate: not enough to go on yet');
  else {
    lines.push(
      `Estimate: finishes about ${fmtClock(p.finishAt)}${p.low != null && p.high != null ? `, likely ${fmtClock(p.low)} to ${fmtClock(p.high)}` : ''}`,
    );
  }
  if (ships) lines.push(`${p.finishLine} expected about ${fmtClock(p.shipAt!)}`);
  for (const s of p.stages)
    if (s.key !== 'work')
      lines.push(`${s.key}: ${s.state}${s.plan === 'later' && s.state !== 'done' ? ' (after your go-ahead)' : ''}${s.note ? `, ${s.note}` : ''}`);
  lines.push(...p.basis);
  if (p.state !== 'done') lines.push('Estimates are statistical and can be off by a factor of two or more');
  return { label, mini, wide, late, title: lines.join('\n') };
}

/** Prompt progress for one session: a slim energy bar, the readout and (past the plain "turn" finish line) commit / push / release pips. */
export const EtaLine = memo(function EtaLine({ prompt, now, mini = false }: { prompt: PromptEta | null; now: number; mini?: boolean }) {
  const t = useMemo(() => (prompt ? promptEtaText(prompt, now) : null), [prompt, now]);
  if (!prompt || !t) return null;
  const frac = prompt.state === 'done' ? 1 : (prompt.fraction ?? 0);
  const pips =
    prompt.finishLine === 'turn'
      ? []
      : prompt.stages.filter((s) => s.key !== 'work' && SHIP_ORDER.indexOf(s.key as 'commit') <= SHIP_ORDER.indexOf(prompt.finishLine as 'commit'));
  return (
    <div
      className={`eta-line ${mini ? 'eta-mini' : ''} ${prompt.state} ${t.late ? 'late' : ''} ${prompt.finishAt == null && prompt.state === 'running' ? 'unknown' : ''}`}
      style={{ '--p': Math.min(1, Math.max(0, frac)) } as CSSProperties}
      title={t.title}
      data-testid="eta-line"
    >
      {!mini && <span className="eta-k">prompt</span>}
      <span className="eta-bar" aria-hidden>
        <i />
      </span>
      <span className="eta-read">{mini ? t.mini : t.wide}</span>
      {pips.length > 0 && (
        <span className="eta-pips" aria-label="commit, push, release">
          {pips.map((s) => (
            <i key={s.key} className={`eta-pip ${s.state} ${s.plan}`} title={`${s.key}: ${s.state}`} />
          ))}
        </span>
      )}
    </div>
  );
});
