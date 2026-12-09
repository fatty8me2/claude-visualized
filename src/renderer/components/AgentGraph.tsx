import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { describeActivity, firstLine } from '@core/activity';
import { agentGoal } from '@core/insight';
import { GoalBadge } from './GoalBadge';
import { GraphBackdrop } from './GraphBackdrop';
import { GraphCamera, targetFor } from './GraphCamera';
import { CAMERA, intersects } from '@core/graphCamera';
import { CameraAnimator } from '../graphCamera';
import { COMPACT_LAYOUT, DEFAULT_LAYOUT, layoutAgents, type LayoutOptions } from '@core/layout';
import {
  clampZoom,
  columnsForWidth,
  createFlipGuard,
  fitScale,
  nextCardMode,
  steadySize,
  stickyScale,
  zoomAnchor,
  ZOOM,
  type CardMode,
  type StickyZoom,
} from '@core/graphZoom';
import { MAIN, type AgentNode, type SessionView } from '@core/state';
import { formatDuration, formatTokens, modeLabel, modelFamily, modelLabel } from '@core/summarize';
import { agentThroughput, formatTps } from '@core/throughput';
import { CtxChip } from './ContextMeter';
import { GraphEdges, type EdgeMeta } from './GraphEdges';
import { isLocalModel, LocalLinkLine } from './LocalBits';
import { createClock, useClockKey, type Clock } from '../clockStore';
import { agentName, displayStatus, famClass, type DisplayStatus } from '../util';
import { isWorking, workCounts } from '@core/work';
import { WorkPill } from './WorkPill';
import { MotionTracker, playMoves, trackTilt } from '../cardFx';
import { Fade, FxLayers, StatusLabel, seedOf } from './cardParts';
import { Icon } from './Icon';
import { agentBasis, agentLeftLabel, fmtClock, fmtLeft, useEtaPriors } from '../eta';
import { agentEta, type EtaPriors, type PromptEta } from '@core/eta';
import { useGraphPrefs, useGroupFolds } from '../state/graphPrefs';
import type { CmdPriors } from '@core/cmdEta';
import { agentCmdEta, cmdStripKey, cmdStripModel, sessionProject, useCmdPriors } from '../cmdEta';
import { CmdEtaStrip } from './CmdEtaStrip';

const LOCAL_ROWS_H = 30;

const SPARK_BUCKETS = 24;
const SPARK_SPAN = 12 * 60_000;

/** the drawer's width plus its margin: cards under it are scrolled clear when selected */
const DRAWER_W = 400;

function sparkCounts(activity: number[], now: number): number[] {
  const size = SPARK_SPAN / SPARK_BUCKETS;
  const counts = new Array<number>(SPARK_BUCKETS).fill(0);
  for (const t of activity) {
    const age = now - t;
    if (age < 0 || age >= SPARK_SPAN) continue;
    counts[SPARK_BUCKETS - 1 - Math.floor(age / size)]++;
  }
  return counts;
}

function Spark({ counts }: { counts: number[] }) {
  const max = Math.max(1, ...counts);
  return (
    <svg className="spark" width={40} height={14} viewBox="0 0 96 14" preserveAspectRatio="none" aria-hidden>
      {counts.map((c, i) => (c ? <rect key={i} x={i * 4} y={14 - Math.max(2, (c / max) * 14)} width={3} height={Math.max(2, (c / max) * 14)} /> : null))}
    </svg>
  );
}

/** What a bar shows beyond its status: an estimated fill (see src/core/eta.ts), always labelled as an estimate. */
interface BarEst {
  /** 0..1, already rounded */
  fraction: number;
  mode: 'est' | 'over' | 'paused' | 'done';
  /** short mono label: "~3 min left", "running long", "waiting" */
  label: string;
  title: string;
}

/** Full when finished; with an estimate a fill up to its fraction (soft shimmer on top); otherwise a soft indeterminate shimmer. */
function Bar({ status, est }: { status: DisplayStatus; est?: BarEst | null }) {
  if (est?.mode === 'done')
    return (
      <div className="bar full" title={est.title}>
        <i />
      </div>
    );
  if (status === 'done')
    return (
      <div className="bar full">
        <i />
      </div>
    );
  if (status === 'error')
    return (
      <div className="bar full" style={{ ['--fam' as string]: 'var(--err)' }}>
        <i />
      </div>
    );
  if (est && (status === 'running' || status === 'quiet' || status === 'waiting' || status === 'idle')) {
    return (
      <div className={`bar-row est-${est.mode}`} title={est.title} data-testid="eta-bar">
        <div className="bar det">
          <b style={{ width: `${Math.round(est.fraction * 100)}%` }} />
        </div>
        {est.label && <span className="eta-lbl">{est.label}</span>}
      </div>
    );
  }
  if (status === 'running' || status === 'quiet')
    return (
      <div className={`bar indet ${status === 'quiet' ? 'quiet' : ''}`}>
        <i />
      </div>
    );
  return <div className="bar" />;
}

/** the bar's estimate for a subagent at `now`; null without history */
function agentBarEst(a: AgentNode, now: number, priors: EtaPriors): { est: BarEst | null; key: string } {
  const e = a.kind === 'agent' ? agentEta(a, now, priors) : null;
  if (!e) return { est: null, key: '' };
  const label = agentLeftLabel(e);
  const fraction = e.overdue ? 0.96 : Math.round(e.fraction * 100) / 100;
  const mode = e.paused ? 'paused' : e.overdue ? 'over' : 'est';
  const title = e.paused
    ? `Waiting for you. est. ${fmtLeft(e.remaining)} of work left once it continues. ${agentBasis(e)}`
    : e.overdue
      ? `Running longer than most similar agents; the finish is a guess. ${agentBasis(e)}`
      : `est. done ${fmtClock(e.at)}, likely ${fmtClock(e.low)} – ${fmtClock(e.high)} (${e.confidence} confidence). ${agentBasis(e)}`;
  return { est: { fraction, mode, label, title }, key: `${label}|${fraction}|${mode}` };
}

/** the main card's bar, from the prompt estimate; recomputed by AgentGraph on each tick but reduced to primitives */
function promptBarEst(p: PromptEta | null | undefined, now: number): BarEst | null {
  if (p?.state === 'done') return { fraction: 1, mode: 'done', label: '', title: p.finishAt ? `prompt finished ${fmtClock(p.finishAt)}` : 'prompt finished' };
  if (!p || p.fraction == null || p.finishAt == null) return null;
  const left = p.finishAt - now;
  const paused = p.state === 'waiting';
  const label = paused ? 'waiting' : `${fmtLeft(left)} left`;
  const range = p.low != null && p.high != null ? `, likely ${fmtClock(p.low)} – ${fmtClock(p.high)}` : '';
  return {
    fraction: Math.round(p.fraction * 100) / 100,
    mode: paused ? 'paused' : 'est',
    label,
    title: `est. prompt wraps up ${fmtClock(p.finishAt)}${range} (${p.confidence} confidence)${p.basis.length ? '. ' + p.basis.join('. ') : ''}`,
  };
}

function totalTokens(a: AgentNode) {
  return a.tokens.in + a.tokens.out + a.tokens.cacheRead + a.tokens.cacheWrite;
}

interface KidStats {
  total: number;
  running: number;
}

/** everything on a card that depends on the clock; compact cards show less, so they re-render less */
function cardTime(
  a: AgentNode,
  now: number,
  kids: KidStats,
  compact: boolean,
  priors: EtaPriors,
  cmdPriors: CmdPriors,
  project: string | null,
  procStatus?: string,
) {
  const st = displayStatus(a, now, procStatus);
  // the shell command it is running, counting down to its expected end (src/core/cmdEta.ts)
  const cmd = st === 'running' || st === 'quiet' ? cmdStripModel(agentCmdEta(a, now, cmdPriors, project)) : null;
  const cmdKey = cmdStripKey(cmd);
  // open but not doing anything itself (waiting on its subagents, or quiet): the card is toned down
  const resting = (st === 'running' || st === 'quiet') && a.kind !== 'workflow' && !isWorking(a, now, kids.running, procStatus);
  const act = describeActivity(a, { now, runningChildren: kids.running, totalChildren: kids.total });
  const dur = act.since != null && now - act.since >= 1000 ? formatDuration(now - act.since) : '';
  if (compact)
    return {
      st,
      resting,
      elapsedText: '',
      act,
      dur,
      spark: [] as number[],
      bar: null as BarEst | null,
      cmd,
      key: `${st}|${resting}|${act.kind}|${act.phrase}|${dur}|${cmdKey}`,
    };
  const elapsed = (a.endedAt ?? (st === 'running' || st === 'waiting' ? now : a.lastActivity)) - a.startedAt;
  const elapsedText = formatDuration(elapsed);
  const spark = sparkCounts(a.activity, now);
  const { est, key: etaKey } = agentBarEst(a, now, priors);
  return {
    st,
    resting,
    elapsedText,
    act,
    dur,
    spark,
    bar: est,
    cmd,
    key: `${st}|${resting}|${elapsedText}|${act.kind}|${act.line}|${dur}|${spark.join(',')}|${etaKey}|${cmdKey}`,
  };
}

/** A subagent's headline is its task; seventeen cards all titled "general-purpose" say nothing. */
function headline(a: AgentNode, model: string): string {
  if (a.kind === 'main') return `${model} · main`;
  return a.description ? firstLine(a.description, 90) : agentName(a);
}

/**
 * One agent card. Memoized: it re-renders when its agent object (replaced only when that agent changed), its geometry or its
 * selection changes, or when the text it shows because of time changes (see useClockKey), not on every clock tick.
 */
const NodeCard = memo(function NodeCard({
  a,
  mode,
  kidsTotal,
  kidsRunning,
  clock,
  priors,
  cmdPriors,
  project,
  procStatus,
  mainBar,
  motion,
  x,
  y,
  w,
  h,
  selected,
  hl,
  compact,
  foldable,
  onSelect,
  onFold,
}: {
  a: AgentNode;
  mode: string;
  kidsTotal: number;
  kidsRunning: number;
  clock: Clock;
  /** history the estimates compare with (one object shared by all cards) */
  priors: EtaPriors;
  /** past shell-command durations, and the session's project, for the running-command countdown */
  cmdPriors: CmdPriors;
  project: string | null;
  /** the session's live process status (Claude Code's registry): while the main agent is busy, silence is not quiet */
  procStatus?: string;
  /** the main card's prompt estimate, as primitives-only data that changes about once a minute; null elsewhere */
  mainBar: BarEst | null;
  motion: MotionTracker;
  x: number;
  y: number;
  w: number;
  h: number;
  selected: boolean;
  hl?: boolean;
  compact: boolean;
  /** this card's finished children were expanded: offer to fold them back */
  foldable: boolean;
  onSelect: (id: string) => void;
  onFold: (id: string) => void;
}) {
  const kids = { total: kidsTotal, running: kidsRunning };
  const now = useClockKey(clock, (n) => cardTime(a, n, kids, compact, priors, cmdPriors, project, procStatus).key);
  const { st, resting, elapsedText, act, dur, spark, bar, cmd } = cardTime(a, now, kids, compact, priors, cmdPriors, project, procStatus);
  const isMain = a.kind === 'main';
  const model = a.model ? modelLabel(a.model) : a.kind === 'workflow' ? 'workflow' : '—';
  const plan = mode === 'plan';
  const goal = useMemo(() => agentGoal(a, plan), [a.toolCount, a.description, a.prompt, a.phase, a.agentType, a.kind, plan]); // eslint-disable-line react-hooks/exhaustive-deps
  const fxOn = motion.calm;
  // a finished card already says what it ended with; otherwise show the agent's own last sentence
  const says = act.kind === 'finished' || act.kind === 'idle' ? '' : firstLine(a.lastText, 120);
  const title = headline(a, model);
  const kind = isMain ? null : `${agentName(a)}${a.phase ? ` · ${a.phase}` : ''}${a.background ? ' · bg' : ''}`;
  const fold = foldable ? (
    <button
      className="fold btn-icon ghost"
      aria-label="Fold finished children"
      title="Fold the finished agents under this one back into a chip"
      onClick={(e) => {
        e.stopPropagation();
        onFold(a.id);
      }}
    >
      <Icon name="fold" size="xs" />
    </button>
  ) : null;
  const cls = `node ${famClass(a.model)} ${st === 'idle' && !isMain ? 'idle-agent' : st} ${isMain ? 'main' : ''} ${selected ? 'sel' : ''}${hl ? ' hl' : ''}${compact ? ' compact' : ''}${st === 'running' && a.currentTool ? ' tool' : ''}${resting ? ' wk-resting' : ''}`;
  const style = { left: x, top: y, width: w, height: h, ['--seed' as string]: seedOf(a.id) };

  if (compact) {
    return (
      <div className={cls} style={style} onClick={() => onSelect(a.id)} data-agent={a.id} title={a.description || undefined}>
        <FxLayers st={st} selected={selected} main={isMain} />
        <div className="row1">
          <GoalBadge goal={goal} glyphOnly />
          <span className="name">{title}</span>
          {fold}
          <StatusLabel st={st} enabled={fxOn} />
        </div>
        {cmd ? (
          <CmdEtaStrip m={cmd} variant="compact" />
        ) : (
          <div className={`now ${act.kind}`} title={act.line} data-testid="now">
            <span className="lbl">{isMain ? model : (kind ?? '')}</span>
            <span className="sep"> · </span>
            <Fade k={`${act.kind}|${act.phrase}`} enabled={fxOn}>
              {act.phrase}
            </Fade>
            {dur && <span className="dur"> · {dur}</span>}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className={cls} style={style} onClick={() => onSelect(a.id)} data-agent={a.id}>
      <FxLayers st={st} selected={selected} main={isMain} />
      <div className="row1">
        <span className="name" title={a.description || undefined}>
          {title}
        </span>
        {fold}
        <GoalBadge goal={goal} />
      </div>
      {isMain ? (
        <>
          <div className="model">{modeLabel(mode).short === 'PLAN' ? 'plan mode · reads, designs' : `building · ${modeLabel(mode).detail}`}</div>
          <div>
            <StatusLabel st={st} extra={a.effort ? ` · effort ${a.effort}` : ''} enabled={fxOn} />
          </div>
        </>
      ) : (
        <div className="model2">
          <span className="model">
            {model}
            <span className="kind"> · {kind}</span>
          </span>
          <StatusLabel st={st} enabled={fxOn} />
        </div>
      )}
      {isLocalModel(a.model) && <LocalLinkLine agent={a} />}
      <Bar status={st} est={isMain ? mainBar : bar} />
      {!isMain && <div className="desc">{(a.prompt && a.prompt !== a.description ? a.prompt : a.lastText) || ''}</div>}
      {cmd ? (
        // a subagent card gives it two lines (in place of "now" and "says"); the main card has room for one
        <CmdEtaStrip m={cmd} variant={isMain ? 'line' : 'tall'} />
      ) : (
        <div className={`now ${act.kind}`} title={act.line} data-testid="now">
          <span className="lbl">now:</span>{' '}
          <Fade k={`${act.kind}|${act.phrase}`} enabled={fxOn}>
            {act.phrase}
          </Fade>
          {dur && <span className="dur"> · {dur}</span>}
        </div>
      )}
      {!isMain && !cmd && (
        <div className="says" title={a.lastText ?? ''}>
          {says ? <>says: {says}</> : null}
        </div>
      )}
      <div className="meta">
        <span>
          {a.toolCount} tools · {elapsedText} · {formatTokens(totalTokens(a))} tok
          {(() => {
            const r = agentThroughput(a, now);
            const show = r.liveOutTps > 0.05 ? r.liveOutTps : r.avgOutTps;
            return show > 0.05 ? (
              <span
                className={r.liveOutTps > 0.05 ? 'tps-live' : undefined}
                title={`Live: ${formatTps(r.liveOutTps)} out (${formatTps(r.liveTotalTps)} total) · Avg: ${formatTps(r.avgOutTps)} out`}
              >
                {' '}
                · {formatTps(show, true)}
              </span>
            ) : null;
          })()}
        </span>
        <CtxChip agent={a} />
        <Spark counts={spark} />
      </div>
    </div>
  );
});

/** above this many running agents the cards' running effects stand still */
const MANY_RUNNING = 16;
/** overview `fill`: compact cards may grow to this scale, and the gap between generations by this many px */
const FILL_MAX_SCALE = 1.2;
const FILL_MAX_GAP = 34;
/** reserve room for the custom 10px scrollbar (theme.css) + 2px slack so fit-to-width never oscillates scrollbars on/off */
const SCROLLBAR_GUTTER = 12;
const NO_GROUPS: ReadonlySet<string> = new Set();

/** the card is fully inside the free part of the panel */
function fullyIn(box: { x: number; y: number; w: number; h: number }, wrap: HTMLElement, obscured: number): boolean {
  const m = 8;
  return (
    box.x >= wrap.scrollLeft + m &&
    box.y >= wrap.scrollTop + m &&
    box.x + box.w <= wrap.scrollLeft + wrap.clientWidth - obscured - m &&
    box.y + box.h <= wrap.scrollTop + wrap.clientHeight - m
  );
}

/** how long before the latest prompt a subagent must have finished to fold into the chip */
const FINISHED_LINGER_MS = 10 * 60_000;
/** in the overview, how long a finished subagent stays on its panel before it folds into the chip */
export const OVERVIEW_FOLD_AFTER_MS = 30_000;

export function AgentGraph({
  view,
  now,
  selectedAgent,
  onSelect,
  showFinished,
  onToggleFinished,
  highlight,
  onHoverAgent,
  extraTools,
  embedded = false,
  fill = false,
  replaying = false,
  prompt,
}: {
  view: SessionView;
  now: number;
  selectedAgent: string | null;
  onSelect: (id: string | null) => void;
  showFinished: boolean;
  onToggleFinished: () => void;
  /** agents to light up (hovering a plan step) */
  highlight?: Set<string>;
  /** pointer entered/left an agent card (null = left) */
  onHoverAgent?: (id: string | null) => void;
  /** extra buttons for the toolbar */
  extraTools?: ReactNode;
  /** overview panels: no toolbar, compact cards, scaled to fit both width and height */
  embedded?: boolean;
  /** overview panels with spare height: let the rows of the tree spread out a little (capped) */
  fill?: boolean;
  /** replaying: the backdrop stands still */
  replaying?: boolean;
  /** the current prompt's time estimate (src/core/eta.ts) for the main card's bar; overview graphs omit it */
  prompt?: PromptEta | null;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const [motion] = useState(() => new MotionTracker());
  const [cam] = useState(() => new CameraAnimator());
  const [wrapW, setWrapW] = useState(0);
  const [wrapH, setWrapH] = useState(600);
  const [prefs, setPrefs] = useGraphPrefs();
  const groups = useGroupFolds(view.id);
  const expanded = embedded ? NO_GROUPS : groups.expanded;
  const folded = embedded ? NO_GROUPS : groups.folded;
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [cardMode, setCardMode] = useState<CardMode>(embedded ? 'compact' : 'full');
  /** the overview panel's zoom, per session (see stickyScale) */
  const zoomRef = useRef<{ id: string; z: StickyZoom } | null>(null);

  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    // Changes under 2 px (sub-pixel rounding) do not re-flow the tree. Measure the full outer box (scrollbars
    // included, floored) in both overview and single-session views: otherwise a scrollbar appearing narrows the
    // container, the tree re-fits/re-flows, the scrollbar disappears, and it oscillates every frame.
    // an A -> B -> A bounce of the measured size (whatever causes it) is damped instead of re-laying the tree out every frame
    const guardW = createFlipGuard();
    const guardH = createFlipGuard();
    let cur = { w: 0, h: 600 };
    let retry = 0;
    const measure = () => {
      const r = el.getBoundingClientRect();
      const nextW = r.width > 0 ? Math.max(0, Math.floor(r.width - el.clientLeft * 2)) : el.offsetWidth || el.clientWidth;
      const nextH = r.height > 0 ? Math.max(0, Math.floor(r.height - el.clientTop * 2)) : el.offsetHeight || el.clientHeight;
      const t = performance.now();
      const okW = guardW.accept(nextW, t);
      const okH = guardH.accept(nextH, t);
      const w = okW ? steadySize(cur.w, nextW) : cur.w;
      const h = okH ? steadySize(cur.h, nextH) : cur.h;
      if (w !== cur.w) setWrapW(w);
      if (h !== cur.h) setWrapH(h);
      cur = { w, h };
      // while damping, look again once things have been quiet so the final size is still adopted
      if (!okW || !okH) {
        window.clearTimeout(retry);
        retry = window.setTimeout(measure, 600);
      }
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => {
      ro.disconnect();
      window.clearTimeout(retry);
    };
  }, [embedded]);

  // local-model cards carry two extra rows (model id, where it is loaded)
  const extra = useMemo(() => (Object.values(view.agents).some((a) => isLocalModel(a.model)) ? LOCAL_ROWS_H : 0), [view.agents]);
  // the layout depends only on the tree's structure: recompute it when that changes, not on every push
  const structureKey = useMemo(() => {
    let k = '';
    for (const a of Object.values(view.agents)) k += `${a.id}|${a.parentId}|${a.status}|${a.startedAt}\n`;
    return k;
  }, [view.agents]);
  // columns follow the real width: a wide tree wraps into more rows (and fits at a readable scale) instead of scrolling sideways
  const pad = embedded ? 14 : 36;
  // finished agents that ended well before the latest prompt are leftovers of earlier work: they fold into the "N finished"
  // chip. Tied to the prompt, not the clock, so an old or replayed session keeps the agents it ended with.
  // In the overview's small panels a finished subagent (Claude or local) folds away soon after it finishes, whatever the
  // prompt: one long prompt (an autopilot run) would otherwise keep every finished worker on screen. Stepped by 10 s so the
  // layout is not rebuilt on every tick.
  const foldByClock = embedded ? Math.floor(now / 10_000) * 10_000 - OVERVIEW_FOLD_AFTER_MS : 0;
  const staleBefore = Math.max(view.turnStartedAt ? view.turnStartedAt - FINISHED_LINGER_MS : 0, foldByClock);
  // In single-session fit mode, subtract the scrollbar gutter once from the invariant outer size so
  // vertical scrollbars appearing/disappearing never change columns, cardMode, or scale.
  const fitW = embedded ? wrapW || 1000 : wrapW > 0 ? Math.max(1, wrapW - SCROLLBAR_GUTTER) : 1000;
  const fitH = embedded ? wrapH : Math.max(1, wrapH - SCROLLBAR_GUTTER);
  const colsFor = (o: LayoutOptions) => columnsForWidth(fitW, o.nodeW, Math.max(o.gapX, 20), pad);
  const colsFull = colsFor(DEFAULT_LAYOUT);
  const colsCompact = colsFor(COMPACT_LAYOUT);
  const build = (base: LayoutOptions, rows: number, maxCols: number) =>
    layoutAgents(view.agents, {
      ...base,
      maxCols,
      nodeH: base.nodeH + rows,
      mainH: base.mainH + (rows ? rows + 22 : 0),
      showFinished,
      expanded,
      folded,
      staleBefore,
    });
  const layoutFull = useMemo(
    () => build(DEFAULT_LAYOUT, extra, colsFull),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [structureKey, extra, showFinished, expanded, folded, colsFull, staleBefore],
  );
  const wantCompact = embedded || cardMode === 'compact';
  const layoutCompact0 = useMemo(
    () => (wantCompact ? build(COMPACT_LAYOUT, 0, colsCompact) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [wantCompact, structureKey, showFinished, expanded, folded, colsCompact, staleBefore],
  );
  // fill: spend spare panel height on the gaps between generations (a little: capped), so the tree does not float in a tall panel
  const spareGap = useMemo(() => {
    if (!embedded || !fill || !layoutCompact0 || !wrapW) return 0;
    const s = Math.min(FILL_MAX_SCALE, Math.max(0.6, (wrapW - pad * 2) / layoutCompact0.width));
    const levels = new Set(layoutCompact0.nodes.map((n) => n.y)).size - 1;
    const spare = (wrapH - pad * 2) / s - layoutCompact0.height;
    return levels > 0 && spare > 0 ? Math.min(FILL_MAX_GAP, Math.floor(spare / levels)) : 0;
  }, [embedded, fill, layoutCompact0, wrapW, wrapH, pad]);
  const layoutCompact = useMemo(
    () => (spareGap > 0 ? build({ ...COMPACT_LAYOUT, gapY: COMPACT_LAYOUT.gapY + spareGap }, 0, colsCompact) : layoutCompact0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [layoutCompact0, spareGap, colsCompact],
  );

  // scale and card variant: full cards never shrink below the readable floor; past it the graph switches to compact cards
  const viewport = { w: fitW, h: fitH };
  const fitFull = fitScale({ w: layoutFull.width, h: layoutFull.height }, viewport, pad, false, 0);
  let nextMode: CardMode;
  let scale: number;
  if (embedded) {
    nextMode = 'compact';
    const l = layoutCompact ?? layoutFull;
    const fit = fitScale({ w: l.width, h: l.height }, viewport, pad, true, 0.6, fill ? FILL_MAX_SCALE : 1);
    // zoom out at once, zoom back in only after a while: no bouncing as agents spawn and fold away
    const prevZoom = zoomRef.current?.id === view.id ? zoomRef.current.z : null;
    const z = stickyScale(prevZoom, fit, now, undefined, viewport);
    zoomRef.current = { id: view.id, z };
    scale = z.scale;
  } else if (prefs.zoom === 'fit') {
    nextMode = nextCardMode(cardMode, fitFull, prefs.compact);
    scale =
      nextMode === 'full' || !layoutCompact
        ? Math.max(ZOOM.fullFloor, fitFull)
        : fitScale({ w: layoutCompact.width, h: layoutCompact.height }, viewport, pad, false, ZOOM.compactFloor);
    if (nextMode === 'full' && prefs.compact === 'on') scale = fitFull;
  } else {
    scale = clampZoom(prefs.zoom);
    nextMode = nextCardMode(cardMode, scale, prefs.compact);
  }
  // adjusting state while rendering (React re-runs this render right away): the hysteresis needs the previous mode
  if (nextMode !== cardMode) setCardMode(nextMode);
  const compact = cardMode === 'compact' && !!layoutCompact;
  const layout = compact ? layoutCompact! : layoutFull;

  const mainNode = layout.nodes.find((n) => n.id === MAIN);

  const kidStats = useMemo(() => {
    const m = new Map<string, KidStats>();
    for (const c of Object.values(view.agents)) {
      if (!c.parentId || c.parentId === c.id) continue;
      const k = m.get(c.parentId) ?? { total: 0, running: 0 };
      k.total++;
      if (c.status === 'running') k.running++;
      m.set(c.parentId, k);
    }
    return m;
  }, [view.agents]);
  // the clock is pushed to the cards through a store so a per-second tick does not re-render every card
  const priors = useEtaPriors();
  const cmdPriors = useCmdPriors();
  const project = sessionProject(view.cwd);
  // the main card's estimate, reduced to a stable object that changes only when its text does (about once a minute)
  const mainEst = embedded ? null : promptBarEst(prompt, now);
  const mainKey = mainEst ? `${mainEst.fraction}|${mainEst.mode}|${mainEst.label}|${mainEst.title}` : '';
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const mainBar = useMemo(() => mainEst, [mainKey]);
  const [clock] = useState(() => createClock(now));
  useLayoutEffect(() => {
    clock.set(now);
    clock.notify();
  }, [clock, now]);

  // what the edge layer shows per agent; the same Map object is reused until something it draws changes
  const metaRef = useRef<{ key: string; map: Map<string, EdgeMeta> }>({ key: '', map: new Map() });
  const edgeMeta = useMemo(() => {
    let key = '';
    const map = new Map<string, EdgeMeta>();
    const all = Object.values(view.agents);
    const stat = all.map((a) => displayStatus(a, now, view.proc?.status));
    // a tool call in flight makes the packets burn brighter; reported only while the edge layer is not calm (few running agents)
    const showTool = stat.filter((s) => s === 'running').length <= MANY_RUNNING;
    all.forEach((a, i) => {
      const st = stat[i];
      const fam = modelFamily(a.model);
      const tool = showTool && st === 'running' && !!a.currentTool;
      map.set(a.id, { st, fam, started: a.startedAt, tool });
      key += `${a.id}|${st}|${fam}|${a.startedAt}|${tool ? 1 : 0}\n`;
    });
    if (metaRef.current.key === key) return metaRef.current.map;
    metaRef.current = { key, map };
    return map;
  }, [view.agents, view.proc?.status, now]);
  const focus = useMemo(() => {
    if (!hoverId) return highlight;
    const s = new Set(highlight);
    s.add(hoverId);
    return s;
  }, [highlight, hoverId]);

  // what changed since the last commit, seen from here: new cards, moved cards, status changes. Bulk changes (a session switch, a
  // card-variant switch, loading hundreds of agents, replay scrubbing) plan nothing.
  // (a change of column count, from a resize, re-flows the whole tree: not a move of individual cards)
  const motionKey = `${view.id}|${compact ? 'c' : 'f'}|${compact ? colsCompact : colsFull}`;
  motion.plan(motionKey, view.agents, layout);
  useLayoutEffect(() => {
    const moves = motion.take();
    if (!embedded && canvasRef.current) playMoves(canvasRef.current, moves);
  }, [motion, view.id, view.agents, layout, embedded]);

  // hover tilt and specular highlight: written straight to the hovered card's CSS variables, never through React
  useEffect(() => {
    const el = canvasRef.current;
    if (!el || embedded) return;
    return trackTilt(el);
  }, [embedded]);

  // ---- zoom around the cursor (ctrl+wheel / pinch), drag to pan ----
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const anchor = useRef<{ x: number; y: number; scale: number; left: number; top: number } | null>(null);
  const zoomTo = useCallback(
    (next: number, cursor?: { x: number; y: number }) => {
      const el = wrapRef.current;
      if (!el) return;
      const z = clampZoom(next);
      const c = cursor ?? { x: el.clientWidth / 2, y: el.clientHeight / 2 };
      anchor.current = { x: c.x, y: c.y, scale: scaleRef.current, left: el.scrollLeft, top: el.scrollTop };
      setPrefs({ zoom: Math.round(z * 100) / 100 });
    },
    [setPrefs],
  );
  useLayoutEffect(() => {
    const el = wrapRef.current;
    const a = anchor.current;
    if (!el || !a || a.scale === scale) return;
    anchor.current = null;
    cam.cancel();
    const next = zoomAnchor({ scale: a.scale, scrollLeft: a.left, scrollTop: a.top }, scale, a, pad);
    el.scrollLeft = next.scrollLeft;
    el.scrollTop = next.scrollTop;
  }, [scale, pad, cam]);
  useEffect(() => {
    const el = wrapRef.current;
    if (!el || embedded) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const unit = e.deltaMode === 1 ? 16 : 1;
      zoomTo(scaleRef.current * Math.exp(-e.deltaY * unit * ZOOM.wheelK), { x: e.clientX - r.left, y: e.clientY - r.top });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [embedded, zoomTo]);

  const drag = useRef<{ x: number; y: number; left: number; top: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (embedded || e.button !== 0) return;
    if ((e.target as HTMLElement).closest('.node, .graph-tools, button, input')) return;
    const el = wrapRef.current!;
    drag.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop, moved: false };
    el.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    if (!d.moved) wrapRef.current!.classList.add('panning');
    d.moved = true;
    wrapRef.current!.scrollLeft = d.left - dx;
    wrapRef.current!.scrollTop = d.top - dy;
  };
  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    drag.current = null;
    wrapRef.current?.classList.remove('panning');
    if (wrapRef.current?.hasPointerCapture(e.pointerId)) wrapRef.current.releasePointerCapture(e.pointerId);
    suppressClick.current = !!d?.moved;
  };

  // ---- the camera: eased moves, fly to the selected agent, follow a new agent that spawns out of view ----
  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el || embedded) return;
    cam.attach(el);
    return () => cam.detach();
  }, [cam, embedded]);
  const geom = useRef({ layout, scale, pad });
  geom.current = { layout, scale, pad };
  const drawerPx = () => Math.min(DRAWER_W, (wrapRef.current?.clientWidth ?? 0) / 2);
  /** fly the camera to centre agent `id`; `onlyIfHidden` leaves it alone when it is already in view */
  const flyTo = useCallback(
    (id: string, obscured: number, onlyIfHidden: boolean) => {
      const wrap = wrapRef.current;
      const canvas = canvasRef.current;
      if (!wrap || !canvas) return false;
      const g = geom.current;
      const t = targetFor(wrap, canvas, g.layout, g.scale, g.pad, id, obscured);
      if (!t) return false;
      const view = { w: wrap.clientWidth, h: wrap.clientHeight };
      if (onlyIfHidden && intersects(t.box, { left: wrap.scrollLeft, top: wrap.scrollTop }, view, obscured, 12) && fullyIn(t.box, wrap, obscured)) return false;
      cam.moveTo(t.to.left, t.to.top);
      return true;
    },
    [cam],
  );
  // a selected card hidden under the drawer or off-screen is flown to (only when the selection changes)
  useEffect(() => {
    if (embedded || !selectedAgent) return;
    flyTo(selectedAgent, drawerPx(), true);
  }, [selectedAgent, embedded, flyTo]);

  // new agents: the main node pulses when it spawns a child; one that appears out of view is followed when the user is hands-off
  const haloRef = useRef<HTMLDivElement>(null);
  const seenAgents = useRef<{ id: string; ids: Set<string> } | null>(null);
  useEffect(() => {
    if (embedded) return;
    const ids = new Set(Object.keys(view.agents));
    const prev = seenAgents.current;
    seenAgents.current = { id: view.id, ids };
    if (!prev || prev.id !== view.id) return;
    const fresh = [...ids].filter((i) => !prev.ids.has(i));
    if (!fresh.length || fresh.length > 6) return;
    if (fresh.some((i) => view.agents[i]?.parentId === MAIN)) {
      const h = haloRef.current;
      if (h) {
        h.classList.remove('fire');
        void h.offsetWidth;
        h.classList.add('fire');
      }
    }
    const first = fresh.find((i) => view.agents[i]?.status === 'running');
    if (first && !selectedAgent && cam.idleFor(CAMERA.idleBeforeFollowMs) && !document.hidden) {
      // after layout has placed the new card
      requestAnimationFrame(() => flyTo(first, 0, true));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.agents, view.id, embedded]);

  const onFold = groups.fold;

  const running = Object.values(view.agents).filter((a) => a.id !== MAIN && a.status === 'running').length;
  const total = Object.keys(view.agents).length - 1;
  const fit = prefs.zoom === 'fit';

  return (
    <div
      className={`graph-wrap ${embedded ? 'embedded' : 'has-backdrop'}`}
      data-tour="graph"
      ref={wrapRef}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onClick={(e) => {
        if (suppressClick.current) {
          suppressClick.current = false;
          return;
        }
        if (!(e.target as HTMLElement).closest('.node, .graph-tools, button')) onSelect(null);
      }}
    >
      {!embedded && <GraphBackdrop layout={layout} meta={edgeMeta} resetKey={motionKey} paused={!!replaying} />}
      {!embedded && (
        <GraphCamera
          wrapRef={wrapRef}
          canvasRef={canvasRef}
          cam={cam}
          layout={layout}
          scale={scale}
          pad={pad}
          agents={view.agents}
          meta={edgeMeta}
          selected={selectedAgent}
          obscuredRight={selectedAgent ? Math.min(DRAWER_W, wrapW / 2) : 0}
          onGo={(id) => {
            flyTo(id, Math.min(DRAWER_W, wrapW / 2), false);
            onSelect(id);
          }}
        />
      )}
      {!embedded && (
        <div className="graph-tools">
          <div className="seg zoom-seg">
            <button
              className={fit ? 'on' : ''}
              onClick={() => setPrefs({ zoom: fit ? 1 : 'fit' })}
              title="Fit the graph to the panel (never smaller than readable)"
            >
              <Icon name="fit" size="xs" />
              fit
            </button>
            <button onClick={() => zoomTo(scale / ZOOM.step)} aria-label="zoom out" title="Zoom out (ctrl+wheel)">
              <Icon name="zoomOut" size="xs" />
            </button>
            <button className="zoom-pct" onClick={() => zoomTo(1)} title="Actual size (100%)" data-testid="zoom-pct">
              {Math.round(scale * 100)}%
            </button>
            <button onClick={() => zoomTo(scale * ZOOM.step)} aria-label="zoom in" title="Zoom in (ctrl+wheel)">
              <Icon name="zoomIn" size="xs" />
            </button>
          </div>
          <button className={showFinished ? '' : 'on'} onClick={onToggleFinished} title="Hide or show finished subagents">
            {showFinished ? 'hide finished' : 'show finished'}
          </button>
          {expanded.size > 0 && (
            <button onClick={groups.foldAll} title="Fold every opened group of finished agents back into its chip">
              <Icon name="fold" size="xs" />
              fold all
            </button>
          )}
          <WorkPill c={workCounts(view.agents, now, view.proc?.status)} size="lg" />
          <span
            className="badge graph-count"
            data-running={running}
            data-total={total}
            title={`${total} subagent${total === 1 ? '' : 's'} in this session, finished ones included`}
          >
            {total} subagent{total === 1 ? '' : 's'}
          </span>
          {extraTools}
        </div>
      )}
      <div
        ref={canvasRef}
        className={`graph-canvas${running > MANY_RUNNING || embedded ? ' calm' : ''}`}
        onMouseOver={(e) => {
          const id = (e.target as HTMLElement).closest<HTMLElement>('[data-agent]')?.dataset.agent ?? null;
          setHoverId(id);
          onHoverAgent?.(id);
        }}
        onMouseLeave={() => {
          setHoverId(null);
          onHoverAgent?.(null);
        }}
        style={{ width: Math.floor(layout.width * scale + pad * 2), height: Math.floor(layout.height * scale + pad * 2) }}
      >
        <div
          className="graph-scaled"
          style={{
            position: 'absolute',
            left: pad,
            top: pad,
            width: layout.width,
            height: layout.height,
            transform: `scale(${scale})`,
            transformOrigin: 'top left',
            ['--gf-s' as string]: scale,
          }}
        >
          <GraphEdges layout={layout} meta={edgeMeta} focus={focus} resetKey={motionKey} />
          {!embedded && mainNode && (
            <div
              ref={haloRef}
              className={`core-halo ${famClass(view.agents[MAIN]?.model)} ${edgeMeta.get(MAIN)?.st === 'running' ? 'live' : ''}`}
              style={{ left: mainNode.x, top: mainNode.y, width: mainNode.w, height: mainNode.h }}
              aria-hidden
            >
              <i className="core-glow" />
              <i className="core-pulse" />
              <i className="core-ring">
                <i />
              </i>
            </div>
          )}
          {layout.nodes.map((n) => {
            if (n.collapsed) {
              return (
                <div
                  key={n.id}
                  className="node collapsed"
                  data-chip={n.id}
                  style={{ left: n.x, top: n.y, width: n.w, height: n.h }}
                  title={embedded ? undefined : 'Show the finished agents in this group'}
                  onClick={(e) => {
                    if (embedded) return;
                    e.stopPropagation();
                    if (!showFinished) onToggleFinished();
                    groups.open(n.collapsed!.parentId);
                  }}
                >
                  <Icon name="done" size="xs" /> {n.collapsed.count} finished{embedded ? '' : ' · show'}
                </div>
              );
            }
            const a = view.agents[n.id];
            if (!a) return null;
            return (
              <NodeCard
                key={n.id}
                a={a}
                mode={view.mode}
                kidsTotal={kidStats.get(a.id)?.total ?? 0}
                kidsRunning={kidStats.get(a.id)?.running ?? 0}
                clock={clock}
                priors={priors}
                cmdPriors={cmdPriors}
                project={project}
                procStatus={view.proc?.status}
                mainBar={n.id === MAIN ? mainBar : null}
                motion={motion}
                x={n.x}
                y={n.y}
                w={n.w}
                h={n.h}
                selected={selectedAgent === n.id}
                hl={highlight?.has(n.id)}
                compact={compact}
                foldable={expanded.has(n.id)}
                onSelect={onSelect}
                onFold={onFold}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}
