import { useEffect, useMemo, useRef, useState } from 'react';
import type { AgentFlowNode, DestFlowNode, FlowLink, ModelFlowNode, TokenFlowSnapshot } from '@core/throughput';
import { formatTps } from '@core/throughput';
import { formatTokens } from '@core/summarize';
import type { ModelFamily } from '@core/summarize';

const MAX_AGENTS_SHOWN = 9;
const OTHER_AGENTS_ID = '__others__';

type RGB = readonly [number, number, number];

const FAMILY_HEX: Record<ModelFamily, string> = {
  opus: '#b49cff',
  sonnet: '#f0956a',
  haiku: '#7aa7ff',
  fable: '#6fd08c',
  gemini: '#5cd6d6',
  local: '#5fc7d9',
  inkling: '#e08ad0',
  other: '#a8a3b8',
};

const DEST_HEX: Record<string, string> = {
  // goals
  search: '#5fc7d9',
  research: '#e08ad0',
  plan: '#f2c45a',
  build: '#6fd08c',
  test: '#f0925f',
  review: '#8fb5ff',
  debug: '#ff6b7a',
  docs: '#b5c98a',
  workflow: '#a79fbd',
  general: '#9e95b8',
  // token kinds
  out: '#6fd08c',
  cacheRead: '#7aa7ff',
  cacheWrite: '#b49cff',
  in: '#f0956a',
};

const STATUS_HEX: Record<string, string> = {
  running: '#6fd08c',
  waiting: '#f2c45a',
  done: '#7aa7ff',
  error: '#ff6b7a',
  idle: '#645c78',
};

const rgbCache = new Map<string, RGB>();

function hexToRgb(hex: string): RGB {
  const hit = rgbCache.get(hex);
  if (hit) return hit;
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const n = parseInt(full, 16);
  const out: RGB = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  rgbCache.set(hex, out);
  return out;
}

function rgba(c: RGB, a: number): string {
  return `rgba(${c[0]},${c[1]},${c[2]},${a})`;
}

function lerpRgb(a: RGB, b: RGB, t: number): RGB {
  const k = Math.max(0, Math.min(1, t));
  return [
    Math.round(a[0] + (b[0] - a[0]) * k),
    Math.round(a[1] + (b[1] - a[1]) * k),
    Math.round(a[2] + (b[2] - a[2]) * k),
  ];
}

function mixWhite(c: RGB, k: number): RGB {
  return [
    Math.round(c[0] + (255 - c[0]) * k),
    Math.round(c[1] + (255 - c[1]) * k),
    Math.round(c[2] + (255 - c[2]) * k),
  ];
}

interface LayoutNode {
  id: string;
  col: 0 | 1 | 2;
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
  rgb: RGB;
  label: string;
  sublabel: string;
  tps: number;
  liveTps: number;
  avgTps: number;
  metricTokens: number;
  tokens: number;
  share: number;
  active: boolean;
  isTop: boolean;
  status: string;
  agent?: AgentFlowNode;
  model?: ModelFlowNode;
  dest?: DestFlowNode;
}

interface LayoutRibbon {
  key: string;
  stage: 0 | 1; // 0 = model->agent, 1 = agent->dest
  from: LayoutNode;
  to: LayoutNode;
  y0a: number;
  y0b: number;
  y1a: number;
  y1b: number;
  tokens: number;
  tps: number;
  colorFrom: string;
  colorTo: string;
  rgbFrom: RGB;
  rgbTo: RGB;
}

interface LayoutResult {
  nodes: LayoutNode[];
  ribbons: LayoutRibbon[];
  nodeById: Map<string, LayoutNode>;
  ribbonByKey: Map<string, LayoutRibbon>;
  wide: boolean;
  col0X: number;
  col1X: number;
  col1W: number;
  col2X: number;
  barW: number;
  padTop: number;
}

interface Particle {
  ribbonKey: string;
  t: number;
  speed: number;
  targetSpeed: number;
  lane: number;
  wobbleAmp: number;
  wobbleFreq: number;
  wobblePhase: number;
  tailLen: number;
  size: number;
  alpha: number;
  kind: 'comet' | 'spark';
  supercharged: boolean;
}

interface ImpactFlare {
  x: number;
  y: number;
  rgb: RGB;
  age: number;
  life: number;
  intensity: number;
  side: 'in' | 'out';
  sparks: { vx: number; vy: number; r: number }[];
}

interface HoverTarget {
  kind: 'node' | 'ribbon';
  node?: LayoutNode;
  ribbon?: LayoutRibbon;
  x: number;
  y: number;
}

function buildLayout(flow: TokenFlowSnapshot, width: number, height: number): LayoutResult {
  const wide = width >= 620;
  const padTop = 44;
  const padBot = 18;
  const usableH = Math.max(160, height - padTop - padBot);

  const barW = wide ? 12 : 10;
  let col0X: number;
  let col1X: number;
  let col1W: number;
  let col2X: number;

  if (wide) {
    const leftGutter = Math.round(Math.max(122, Math.min(184, width * 0.165)));
    const rightGutter = Math.round(Math.max(114, Math.min(162, width * 0.145)));
    col0X = leftGutter;
    col2X = Math.round(width - rightGutter - barW);
    const span = Math.max(160, col2X - (col0X + barW));
    col1W = Math.round(Math.max(124, Math.min(186, span * 0.24)));
    col1X = Math.round(col0X + barW + (span - col1W) / 2);
  } else {
    const padX = 14;
    col0X = padX;
    col1W = barW;
    col1X = Math.round(width * 0.48 - barW / 2);
    col2X = Math.round(width - padX - barW);
  }

  // Middle column: top N agents + optional "+M others"
  const rawAgents = flow.agents.filter((a) => a.metricTokens > 0 || a.tps > 0 || a.active);
  const topAgents = rawAgents.slice(0, MAX_AGENTS_SHOWN);
  const restAgents = rawAgents.slice(MAX_AGENTS_SHOWN);
  const topAgentKeys = new Set(topAgents.map((a) => a.key));

  // Blended visual weight so high-tps streaming nodes aren't squished into unreadable slivers next to huge idle totals
  const visualWeight = (metricTokens: number, tps: number, active: boolean): number => {
    const tokPart = Math.pow(Math.max(metricTokens, 1), 0.72);
    const livePart = tps > 0.05 ? Math.pow(tps * 85, 0.8) : active ? 18 : 0;
    return Math.max(1, tokPart + livePart);
  };

  const middleItems: {
    id: string;
    label: string;
    sublabel: string;
    color: string;
    weight: number;
    tps: number;
    liveTps: number;
    avgTps: number;
    metricTokens: number;
    tokens: number;
    share: number;
    active: boolean;
    status: string;
    agent?: AgentFlowNode;
  }[] = topAgents.map((a) => ({
    id: a.key,
    label: a.name === 'main' ? a.sessionTitle : a.name,
    sublabel: a.name === 'main' ? 'main agent' : a.sessionTitle,
    color: FAMILY_HEX[a.family] ?? FAMILY_HEX.other,
    weight: visualWeight(a.metricTokens, a.tps, a.active),
    tps: a.tps,
    liveTps: a.liveTps,
    avgTps: a.avgTps,
    metricTokens: a.metricTokens,
    tokens: a.tokens,
    share: a.share,
    active: a.active || a.liveTps > 0.05,
    status: a.status,
    agent: a,
  }));

  if (restAgents.length > 0) {
    const rMetric = restAgents.reduce((s, a) => s + a.metricTokens, 0);
    const rTok = restAgents.reduce((s, a) => s + a.tokens, 0);
    const rTps = restAgents.reduce((s, a) => s + a.tps, 0);
    const rLive = restAgents.reduce((s, a) => s + a.liveTps, 0);
    const rAvg = restAgents.reduce((s, a) => s + a.avgTps, 0);
    const rShare = restAgents.reduce((s, a) => s + a.share, 0);
    const rActive = restAgents.some((a) => a.active || a.liveTps > 0.05);
    middleItems.push({
      id: OTHER_AGENTS_ID,
      label: `+${restAgents.length} other agents`,
      sublabel: 'combined',
      color: '#8a82a0',
      weight: visualWeight(rMetric, rTps, rActive),
      tps: rTps,
      liveTps: rLive,
      avgTps: rAvg,
      metricTokens: rMetric,
      tokens: rTok,
      share: rShare,
      active: rActive,
      status: rActive ? 'running' : 'done',
    });
  }

  const layoutColumn = <T extends { id: string; weight: number }>(
    items: T[],
    minHeight: number,
    make: (item: T, y: number, h: number, idx: number) => LayoutNode,
  ): LayoutNode[] => {
    if (items.length === 0) return [];
    const gap = items.length > 7 ? 7 : items.length > 4 ? 10 : 14;
    const totalGap = gap * Math.max(0, items.length - 1);
    const avail = Math.max(items.length * 16, usableH - totalGap);
    // Reserve an exact floor height for every item first, then distribute remaining space by weight.
    // This guarantees sum(finalHs) + totalGap <= usableH with zero bottom clipping!
    const floorH = Math.min(minHeight, Math.floor(avail / items.length));
    const extra = Math.max(0, avail - floorH * items.length);
    const sumW = items.reduce((s, it) => s + it.weight, 0) || 1;
    const finalHs = items.map((it) => floorH + (it.weight / sumW) * extra);
    const totalH = finalHs.reduce((s, h) => s + h, 0) + totalGap;
    let y = padTop + Math.max(0, (usableH - totalH) / 2);
    return items.map((it, i) => {
      const h = finalHs[i];
      const node = make(it, y, h, i);
      y += h + gap;
      return node;
    });
  };

  const modelItems = flow.models
    .filter((m) => m.metricTokens > 0 || m.tps > 0 || m.activeAgents > 0)
    .map((m) => ({
      id: m.id,
      weight: visualWeight(m.metricTokens, m.tps, m.activeAgents > 0 || m.liveTps > 0.05),
      m,
    }));

  const destItems = flow.destinations
    .filter((d) => d.tokens > 0 || d.tps > 0)
    .map((d) => ({
      id: d.id,
      weight: visualWeight(d.tokens, d.tps, d.tps > 0.05),
      d,
    }));

  const col0 = layoutColumn(modelItems, wide ? 34 : 24, (it, y, h, i) => {
    const color = FAMILY_HEX[it.m.family] ?? FAMILY_HEX.other;
    return {
      id: it.id,
      col: 0,
      x: col0X,
      y,
      w: barW,
      h,
      color,
      rgb: hexToRgb(color),
      label: it.m.label,
      sublabel: `${it.m.agentCount} ${it.m.agentCount === 1 ? 'agent' : 'agents'}`,
      tps: it.m.tps,
      liveTps: it.m.liveTps,
      avgTps: it.m.avgTps,
      metricTokens: it.m.metricTokens,
      tokens: it.m.tokens,
      share: it.m.share,
      active: it.m.activeAgents > 0 || it.m.liveTps > 0.05,
      isTop: i === 0 && modelItems.length > 1,
      status: it.m.activeAgents > 0 || it.m.liveTps > 0.05 ? 'running' : 'done',
      model: it.m,
    };
  });

  const col1 = layoutColumn(middleItems, wide ? 34 : 22, (it, y, h, i) => ({
    id: it.id,
    col: 1,
    x: col1X,
    y,
    w: col1W,
    h,
    color: it.color,
    rgb: hexToRgb(it.color),
    label: it.label,
    sublabel: it.sublabel,
    tps: it.tps,
    liveTps: it.liveTps,
    avgTps: it.avgTps,
    metricTokens: it.metricTokens,
    tokens: it.tokens,
    share: it.share,
    active: it.active,
    isTop: i === 0 && middleItems.length > 1,
    status: it.status,
    agent: it.agent,
  }));

  const col2 = layoutColumn(destItems, wide ? 34 : 24, (it, y, h, i) => {
    const color = DEST_HEX[it.d.colorKey] ?? '#9e95b8';
    return {
      id: it.id,
      col: 2,
      x: col2X,
      y,
      w: barW,
      h,
      color,
      rgb: hexToRgb(color),
      label: it.d.label,
      sublabel: i === 0 ? 'majority' : '',
      tps: it.d.tps,
      liveTps: it.d.tps,
      avgTps: it.d.tps,
      metricTokens: it.d.tokens,
      tokens: it.d.tokens,
      share: it.d.share,
      active: it.d.tps > 0.05,
      isTop: i === 0,
      status: it.d.tps > 0.05 ? 'running' : 'done',
      dest: it.d,
    };
  });

  const nodes = [...col0, ...col1, ...col2];
  const nodeById = new Map<string, LayoutNode>(nodes.map((n) => [n.id, n]));

  const mergeLinks = (links: FlowLink[], mapFrom: boolean, mapTo: boolean): FlowLink[] => {
    const acc = new Map<string, FlowLink>();
    for (const l of links) {
      const from = mapFrom && !topAgentKeys.has(l.from) ? OTHER_AGENTS_ID : l.from;
      const to = mapTo && !topAgentKeys.has(l.to) ? OTHER_AGENTS_ID : l.to;
      const k = `${from}>>${to}`;
      const prev = acc.get(k);
      if (prev) {
        prev.tokens += l.tokens;
        prev.tps += l.tps;
      } else {
        acc.set(k, { from, to, tokens: l.tokens, tps: l.tps, family: l.family });
      }
    }
    return [...acc.values()];
  };

  const m2a = mergeLinks(flow.modelToAgent, false, true);
  const a2d = mergeLinks(flow.agentToDest, true, false);

  const ribbons: LayoutRibbon[] = [];

  const placeBandSet = (links: FlowLink[], stage: 0 | 1) => {
    const outSum = new Map<string, number>();
    const inSum = new Map<string, number>();
    const valid = links.filter((l) => nodeById.has(l.from) && nodeById.has(l.to) && (l.tokens > 0 || l.tps > 0));
    const linkWeight = (l: FlowLink) => Math.max(l.tokens, l.tps * 25, 1);

    for (const l of valid) {
      const w = linkWeight(l);
      outSum.set(l.from, (outSum.get(l.from) ?? 0) + w);
      inSum.set(l.to, (inSum.get(l.to) ?? 0) + w);
    }

    valid.sort((a, b) => {
      const fa = nodeById.get(a.from)!.y;
      const fb = nodeById.get(b.from)!.y;
      if (fa !== fb) return fa - fb;
      return nodeById.get(a.to)!.y - nodeById.get(b.to)!.y;
    });

    const outCursor = new Map<string, number>();
    const inCursor = new Map<string, number>();

    for (const l of valid) {
      const from = nodeById.get(l.from)!;
      const to = nodeById.get(l.to)!;
      const w = linkWeight(l);
      const fTotal = outSum.get(l.from) || 1;
      const tTotal = inSum.get(l.to) || 1;
      const fOff = outCursor.get(l.from) ?? 0;
      const tOff = inCursor.get(l.to) ?? 0;
      // Leave tiny inset on tall cards so ribbons dock neatly inside the port face
      const fPad = from.col === 1 && wide ? 4 : 1;
      const tPad = to.col === 1 && wide ? 4 : 1;
      const fUsable = Math.max(4, from.h - fPad * 2);
      const tUsable = Math.max(4, to.h - tPad * 2);
      const fH = Math.max(3, (w / fTotal) * fUsable);
      const tH = Math.max(3, (w / tTotal) * tUsable);
      outCursor.set(l.from, fOff + fH);
      inCursor.set(l.to, tOff + tH);

      ribbons.push({
        key: `${l.from}>>${l.to}`,
        stage,
        from,
        to,
        y0a: from.y + fPad + Math.min(fOff, fUsable - 2),
        y0b: from.y + fPad + Math.min(fOff + fH, fUsable),
        y1a: to.y + tPad + Math.min(tOff, tUsable - 2),
        y1b: to.y + tPad + Math.min(tOff + tH, tUsable),
        tokens: l.tokens,
        tps: l.tps,
        colorFrom: from.color,
        colorTo: to.color,
        rgbFrom: from.rgb,
        rgbTo: to.rgb,
      });
    }
  };

  placeBandSet(m2a, 0);
  placeBandSet(a2d, 1);

  const ribbonByKey = new Map<string, LayoutRibbon>(ribbons.map((r) => [r.key, r]));

  return { nodes, ribbons, nodeById, ribbonByKey, wide, col0X, col1X, col1W, col2X, barW, padTop };
}

function cubicAt(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
}

function truncate(ctx: CanvasRenderingContext2D, text: string, maxW: number): string {
  if (maxW <= 10) return '';
  if (ctx.measureText(text).width <= maxW) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(text.slice(0, mid) + '…').width <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? text.slice(0, lo) + '…' : '';
}

/** Trace full end-to-end 2-hop chain for a hovered node or ribbon. */
function computeHighlightSet(
  hover: HoverTarget | null,
  ribbons: LayoutRibbon[],
): { nodes: Set<string>; ribbons: Set<string> } | null {
  if (!hover) return null;
  const hNodes = new Set<string>();
  const hRibbons = new Set<string>();

  if (hover.kind === 'ribbon' && hover.ribbon) {
    const r = hover.ribbon;
    hRibbons.add(r.key);
    hNodes.add(r.from.id);
    hNodes.add(r.to.id);
    // Also softly trace the connected half-chain through the agent
    const agentId = r.stage === 0 ? r.to.id : r.from.id;
    for (const other of ribbons) {
      if (other.from.id === agentId || other.to.id === agentId) {
        hRibbons.add(other.key);
        hNodes.add(other.from.id);
        hNodes.add(other.to.id);
      }
    }
    return { nodes: hNodes, ribbons: hRibbons };
  }

  if (hover.kind === 'node' && hover.node) {
    const id = hover.node.id;
    const col = hover.node.col;
    hNodes.add(id);

    if (col === 1) {
      // Agent: direct incoming models and outgoing destinations
      for (const r of ribbons) {
        if (r.from.id === id || r.to.id === id) {
          hRibbons.add(r.key);
          hNodes.add(r.from.id);
          hNodes.add(r.to.id);
        }
      }
    } else if (col === 0) {
      // Model -> Agents -> Destinations
      const midAgents = new Set<string>();
      for (const r of ribbons) {
        if (r.from.id === id) {
          hRibbons.add(r.key);
          hNodes.add(r.to.id);
          midAgents.add(r.to.id);
        }
      }
      for (const r of ribbons) {
        if (midAgents.has(r.from.id)) {
          hRibbons.add(r.key);
          hNodes.add(r.to.id);
        }
      }
    } else {
      // Destination <- Agents <- Models
      const midAgents = new Set<string>();
      for (const r of ribbons) {
        if (r.to.id === id) {
          hRibbons.add(r.key);
          hNodes.add(r.from.id);
          midAgents.add(r.from.id);
        }
      }
      for (const r of ribbons) {
        if (midAgents.has(r.to.id)) {
          hRibbons.add(r.key);
          hNodes.add(r.from.id);
        }
      }
    }
    return { nodes: hNodes, ribbons: hRibbons };
  }

  return null;
}

/** Distance from point (px, py) to ribbon center curve + half-thickness check. */
function hitTestRibbon(px: number, py: number, r: LayoutRibbon): boolean {
  const x0 = r.from.x + r.from.w;
  const x1 = r.to.x;
  if (px < x0 - 4 || px > x1 + 4) return false;
  const t = Math.max(0, Math.min(1, (px - x0) / Math.max(1, x1 - x0)));
  const ya = cubicAt(r.y0a, r.y0a, r.y1a, r.y1a, t);
  const yb = cubicAt(r.y0b, r.y0b, r.y1b, r.y1b, t);
  const pad = Math.max(4, (14 - (yb - ya)) / 2);
  return py >= ya - pad && py <= yb + pad;
}

export function TokenFlowCanvas({
  flow,
  destLabel,
  onSelectAgent,
}: {
  flow: TokenFlowSnapshot;
  destLabel: string;
  onSelectAgent?: (sessionId: string, agentId: string) => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [wrapW, setWrapW] = useState(860);
  const [hover, setHover] = useState<HoverTarget | null>(null);
  const hoverRef = useRef<HoverTarget | null>(null);
  hoverRef.current = hover;

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => {
      const w = Math.max(360, el.clientWidth);
      setWrapW((prev) => (prev === w ? prev : w));
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, []);

  // Size canvas height smoothly to the busiest column so glass agent cards always have generous breathing room
  const size = useMemo(() => {
    const rawAgents = flow.agents.filter((a) => a.metricTokens > 0 || a.tps > 0 || a.active);
    const col1Count = Math.min(MAX_AGENTS_SHOWN, rawAgents.length) + (rawAgents.length > MAX_AGENTS_SHOWN ? 1 : 0);
    const col0Count = flow.models.filter((m) => m.metricTokens > 0 || m.tps > 0 || m.activeAgents > 0).length;
    const col2Count = flow.destinations.filter((d) => d.tokens > 0 || d.tps > 0).length;
    const maxCol = Math.max(3, col0Count, col1Count, col2Count);
    const wide = wrapW >= 620;
    const perRow = wide ? 44 : 34;
    const minH = 68 + maxCol * perRow;
    const aspectH = Math.round(wrapW * (wide ? 0.43 : 0.62));
    const h = Math.max(340, Math.min(540, Math.max(aspectH, minH)));
    return { w: wrapW, h };
  }, [wrapW, flow.agents, flow.models, flow.destinations]);

  const layout = useMemo(() => buildLayout(flow, size.w, size.h), [flow, size.w, size.h]);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const flowMetaRef = useRef({
    collectiveTps: flow.collectiveTps,
    collectiveLiveTps: flow.collectiveLiveTps,
    activeAgents: flow.activeAgents,
    totalAgents: flow.totalAgents,
    modelCount: flow.modelCount,
    totalTokens: flow.totalTokens,
  });
  flowMetaRef.current = {
    collectiveTps: flow.collectiveTps,
    collectiveLiveTps: flow.collectiveLiveTps,
    activeAgents: flow.activeAgents,
    totalAgents: flow.totalAgents,
    modelCount: flow.modelCount,
    totalTokens: flow.totalTokens,
  };

  // Persistent animation state across 1s React ticks (ZERO particle reset stutter!)
  const particlesRef = useRef<Particle[]>([]);
  const flaresRef = useRef<ImpactFlare[]>([]);
  const prevTpsRef = useRef<Map<string, number>>(new Map());
  const nodeAlphaRef = useRef<Map<string, number>>(new Map());
  const ribbonAlphaRef = useRef<Map<string, number>>(new Map());

  // Reconcile particles smoothly whenever layout / throughput changes
  useEffect(() => {
    const { ribbons } = layout;
    const maxTps = Math.max(1, ...ribbons.map((r) => r.tps));
    const maxTok = Math.max(1, ...ribbons.map((r) => r.tokens));
    const validKeys = new Set(ribbons.map((r) => r.key));

    // Keep surviving particles from existing ribbons so motion never teleports!
    const byRibbon = new Map<string, Particle[]>();
    for (const p of particlesRef.current) {
      if (!validKeys.has(p.ribbonKey)) continue;
      let arr = byRibbon.get(p.ribbonKey);
      if (!arr) {
        arr = [];
        byRibbon.set(p.ribbonKey, arr);
      }
      arr.push(p);
    }

    const next: Particle[] = [];
    const nextPrevTps = new Map<string, number>();

    for (const r of ribbons) {
      const live = r.tps > 0.05;
      const rateFactor = live ? Math.min(1, Math.log10(1 + r.tps) / Math.log10(1 + Math.max(maxTps, 55))) : 0;
      const shareFactor = r.tokens / maxTok;

      // Comets + micro-sparks scale dynamically with throughput
      const wantComets = live
        ? Math.max(3, Math.min(18, Math.round(3 + rateFactor * 11 + shareFactor * 4)))
        : Math.max(1, Math.min(3, Math.round(1 + shareFactor * 2)));
      const wantSparks = live ? Math.max(2, Math.min(14, Math.round(2 + rateFactor * 10))) : shareFactor > 0.2 ? 1 : 0;

      const baseSpeed = live ? 0.22 + rateFactor * 0.56 : 0.055 + shareFactor * 0.03;
      const baseTail = live ? 0.065 + rateFactor * 0.085 : 0.045;

      const existing = byRibbon.get(r.key) ?? [];
      const existingComets = existing.filter((p) => p.kind === 'comet' && !p.supercharged);
      const existingSparks = existing.filter((p) => p.kind === 'spark');
      const existingSurges = existing.filter((p) => p.supercharged);

      // Update targetSpeed smoothly on surviving particles
      for (const p of existingComets.slice(0, wantComets)) {
        p.targetSpeed = baseSpeed * (0.86 + (p.wobblePhase % 0.28));
        p.tailLen = baseTail * (0.85 + (p.lane * 0.3));
        p.size = live ? 2.0 + rateFactor * 1.65 : 1.45;
        p.alpha = live ? 0.72 + rateFactor * 0.28 : 0.34;
        next.push(p);
      }
      for (let i = existingComets.length; i < wantComets; i++) {
        const lane = 0.14 + Math.random() * 0.72;
        next.push({
          ribbonKey: r.key,
          t: (i + Math.random() * 0.75) / wantComets,
          speed: baseSpeed * (0.84 + Math.random() * 0.32),
          targetSpeed: baseSpeed * (0.84 + Math.random() * 0.32),
          lane,
          wobbleAmp: 0.03 + Math.random() * 0.055,
          wobbleFreq: 1.8 + Math.random() * 2.4,
          wobblePhase: Math.random() * Math.PI * 2,
          tailLen: baseTail * (0.85 + Math.random() * 0.3),
          size: live ? 2.0 + rateFactor * 1.65 : 1.45,
          alpha: live ? 0.72 + rateFactor * 0.28 : 0.34,
          kind: 'comet',
          supercharged: false,
        });
      }

      for (const p of existingSparks.slice(0, wantSparks)) {
        p.targetSpeed = baseSpeed * (1.2 + (p.wobblePhase % 0.45));
        p.alpha = live ? 0.52 + rateFactor * 0.38 : 0.22;
        next.push(p);
      }
      for (let i = existingSparks.length; i < wantSparks; i++) {
        next.push({
          ribbonKey: r.key,
          t: Math.random(),
          speed: baseSpeed * (1.2 + Math.random() * 0.5),
          targetSpeed: baseSpeed * (1.2 + Math.random() * 0.5),
          lane: 0.08 + Math.random() * 0.84,
          wobbleAmp: 0.05 + Math.random() * 0.08,
          wobbleFreq: 3.5 + Math.random() * 3.5,
          wobblePhase: Math.random() * Math.PI * 2,
          tailLen: 0.025 + Math.random() * 0.025,
          size: 0.9 + Math.random() * 0.8,
          alpha: live ? 0.52 + rateFactor * 0.38 : 0.22,
          kind: 'spark',
          supercharged: false,
        });
      }

      // Keep active surge comets until they finish their pass
      for (const p of existingSurges) next.push(p);

      // Detect live throughput surge -> launch extra supercharged plasma packets!
      const prevTps = prevTpsRef.current.get(r.key);
      if (prevTps !== undefined && r.tps > prevTps * 1.25 + 2 && r.tps > 3 && existingSurges.length < 4) {
        const burstCount = Math.min(3, 1 + Math.floor(rateFactor * 2.5));
        for (let b = 0; b < burstCount; b++) {
          next.push({
            ribbonKey: r.key,
            t: b * 0.035,
            speed: Math.min(1.05, baseSpeed * 1.55),
            targetSpeed: Math.min(1.05, baseSpeed * 1.55),
            lane: 0.22 + Math.random() * 0.56,
            wobbleAmp: 0.025,
            wobbleFreq: 2.2,
            wobblePhase: Math.random() * Math.PI * 2,
            tailLen: 0.14,
            size: 3.3,
            alpha: 1,
            kind: 'comet',
            supercharged: true,
          });
        }
      }

      nextPrevTps.set(r.key, r.tps);
    }

    prevTpsRef.current = nextPrevTps;
    particlesRef.current = next;
  }, [layout]);

  // Main 60fps Photonics Canvas Loop (pauses automatically when offscreen or hidden)
  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    let raf = 0;
    let lastTs = performance.now();
    let visible = true;

    const io =
      typeof IntersectionObserver !== 'undefined'
        ? new IntersectionObserver((entries) => {
            visible = entries[entries.length - 1]?.isIntersecting ?? true;
            if (visible && !document.hidden && !raf && !reducedMotion) {
              lastTs = performance.now();
              raf = requestAnimationFrame(draw);
            }
          })
        : null;
    io?.observe(wrap);

    const onVis = () => {
      if (!document.hidden && visible && !raf && !reducedMotion) {
        lastTs = performance.now();
        raf = requestAnimationFrame(draw);
      }
    };
    document.addEventListener('visibilitychange', onVis);

    const spawnFlare = (x: number, y: number, rgb: RGB, intensity: number, side: 'in' | 'out') => {
      const flares = flaresRef.current;
      if (flares.length > 44) return;
      const sparkCount = intensity > 0.65 ? 3 : 2;
      const sparks: { vx: number; vy: number; r: number }[] = [];
      for (let i = 0; i < sparkCount; i++) {
        const dirX = side === 'in' ? -(14 + Math.random() * 26) : 14 + Math.random() * 26;
        const dirY = (Math.random() - 0.5) * 46;
        sparks.push({ vx: dirX, vy: dirY, r: 0.9 + Math.random() * 1.1 });
      }
      flares.push({ x, y, rgb, age: 0, life: 0.36 + intensity * 0.2, intensity, side, sparks });
    };

    const draw = (nowTs: number) => {
      raf = 0;
      const dt = Math.min(0.05, Math.max(0.001, (nowTs - lastTs) / 1000));
      lastTs = nowTs;
      const time = reducedMotion ? 0 : nowTs / 1000;

      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const { w, h } = size;
      const cw = Math.round(w * dpr);
      const ch = Math.round(h * dpr);
      if (canvas.width !== cw || canvas.height !== ch) {
        canvas.width = cw;
        canvas.height = ch;
      }

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const L = layoutRef.current;
      const { nodes, ribbons, ribbonByKey, wide } = L;
      const meta = flowMetaRef.current;
      const hi = computeHighlightSet(hoverRef.current, ribbons);
      const anyLive = meta.collectiveLiveTps > 0.05 || ribbons.some((r) => r.tps > 0.05);
      const globalEnergy = Math.min(1, Math.log10(1 + meta.collectiveTps) / 2.6);

      // Smoothly interpolate per-node and per-ribbon focus weights
      const lerpK = reducedMotion ? 1 : 1 - Math.exp(-11 * dt);
      for (const n of nodes) {
        const target = !hi || hi.nodes.has(n.id) ? 1 : 0.16;
        const cur = nodeAlphaRef.current.get(n.id) ?? target;
        nodeAlphaRef.current.set(n.id, cur + (target - cur) * lerpK);
      }
      for (const r of ribbons) {
        const target = !hi || hi.ribbons.has(r.key) ? 1 : 0.08;
        const cur = ribbonAlphaRef.current.get(r.key) ?? target;
        ribbonAlphaRef.current.set(r.key, cur + (target - cur) * lerpK);
      }

      // ================================================================
      // LAYER 0: Deep Atmospheric Stage + Nebula + Telemetry Dot Matrix
      // ================================================================
      const bgGrad = ctx.createLinearGradient(0, 0, w, h);
      bgGrad.addColorStop(0, '#0c0a14');
      bgGrad.addColorStop(0.5, '#100d1b');
      bgGrad.addColorStop(1, '#0b0a13');
      ctx.fillStyle = bgGrad;
      ctx.fillRect(0, 0, w, h);

      // Ambient nebula blooms behind hot models & hot destinations
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      for (const n of nodes) {
        if (n.col === 1 && !n.active) continue;
        if (!n.active && !n.isTop) continue;
        const focus = nodeAlphaRef.current.get(n.id) ?? 1;
        const pulse = 0.82 + 0.18 * Math.sin(time * 1.4 + n.y * 0.02);
        const cx = n.x + n.w / 2;
        const cy = n.y + n.h / 2;
        const rad = (n.col === 1 ? 120 : 185) * (0.85 + globalEnergy * 0.3);
        const alpha = (n.active ? 0.11 : 0.055) * pulse * focus;
        const ng = ctx.createRadialGradient(cx, cy, 0, cx, cy, rad);
        ng.addColorStop(0, rgba(n.rgb, alpha));
        ng.addColorStop(0.5, rgba(n.rgb, alpha * 0.35));
        ng.addColorStop(1, rgba(n.rgb, 0));
        ctx.fillStyle = ng;
        ctx.fillRect(cx - rad, cy - rad, rad * 2, rad * 2);
      }
      ctx.restore();

      // Precision telemetry dot-grid with subtle crosshair fiducials
      const gridStep = 24;
      ctx.fillStyle = 'rgba(155, 146, 210, 1)';
      for (let gy = 20, j = 0; gy < h - 8; gy += gridStep, j++) {
        for (let gx = 16, i = 0; gx < w - 8; gx += gridStep, i++) {
          const breathe = 0.78 + 0.22 * Math.sin(time * 0.65 + i * 0.24 + j * 0.19);
          ctx.globalAlpha = 0.085 * breathe;
          ctx.fillRect(gx - 0.6, gy - 0.6, 1.2, 1.2);
          if ((i & 3) === 0 && (j & 3) === 0) {
            ctx.globalAlpha = 0.14 * breathe;
            ctx.fillRect(gx - 3, gy - 0.5, 6, 1);
            ctx.fillRect(gx - 0.5, gy - 3, 1, 6);
          }
        }
      }
      ctx.globalAlpha = 1;

      // Subtle vertical stage dividers separating gutters & center deck
      if (wide) {
        ctx.save();
        ctx.strokeStyle = 'rgba(138, 130, 160, 0.09)';
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 5]);
        for (const gx of [L.col0X + L.barW / 2, L.col1X + L.col1W / 2, L.col2X + L.barW / 2]) {
          ctx.beginPath();
          ctx.moveTo(gx, L.padTop - 8);
          ctx.lineTo(gx, h - 10);
          ctx.stroke();
        }
        ctx.restore();
      }

      // Periodic subtle photon scan beam sweeping left -> right when live
      if (!reducedMotion && anyLive) {
        const cycle = (time * 0.14) % 1;
        if (cycle < 0.65) {
          const p = cycle / 0.65;
          const sx = -120 + p * (w + 240);
          ctx.save();
          ctx.globalCompositeOperation = 'lighter';
          const sg = ctx.createLinearGradient(sx - 90, 0, sx + 12, 0);
          sg.addColorStop(0, 'rgba(180, 156, 255, 0)');
          sg.addColorStop(0.86, 'rgba(180, 156, 255, 0.04)');
          sg.addColorStop(0.97, 'rgba(140, 225, 255, 0.085)');
          sg.addColorStop(1, 'rgba(140, 225, 255, 0)');
          ctx.fillStyle = sg;
          ctx.fillRect(sx - 90, L.padTop - 6, 102, h - L.padTop);
          ctx.restore();
        }
      }

      // ================================================================
      // LAYER 1: Sculpted Fiber-Optic Conduits (Ribbons + Filaments + Surges)
      // ================================================================
      const maxRibbonTps = Math.max(1, ...ribbons.map((r) => r.tps));

      for (const r of ribbons) {
        const focus = ribbonAlphaRef.current.get(r.key) ?? 1;
        const x0 = r.from.x + r.from.w;
        const x1 = r.to.x;
        const dx = x1 - x0;
        const cx1 = x0 + dx * 0.46;
        const cx2 = x1 - dx * 0.46;
        const live = r.tps > 0.05;
        const rateN = live ? Math.min(1, Math.log10(1 + r.tps) / Math.log10(1 + Math.max(maxRibbonTps, 50))) : 0;
        const midRgb = lerpRgb(r.rgbFrom, r.rgbTo, 0.5);

        // 1A. Translucent glass channel body
        const bodyAlpha = (live ? 0.19 + rateN * 0.16 : 0.1) * (hi && hi.ribbons.has(r.key) ? 1.55 : focus);
        const grad = ctx.createLinearGradient(x0, 0, x1, 0);
        grad.addColorStop(0, rgba(r.rgbFrom, Math.min(0.55, bodyAlpha * 1.15)));
        grad.addColorStop(0.5, rgba(midRgb, Math.min(0.45, bodyAlpha * 0.85)));
        grad.addColorStop(1, rgba(r.rgbTo, Math.min(0.55, bodyAlpha * 1.15)));

        ctx.beginPath();
        ctx.moveTo(x0, r.y0a);
        ctx.bezierCurveTo(cx1, r.y0a, cx2, r.y1a, x1, r.y1a);
        ctx.lineTo(x1, r.y1b);
        ctx.bezierCurveTo(cx2, r.y1b, cx1, r.y0b, x0, r.y0b);
        ctx.closePath();
        ctx.fillStyle = grad;
        ctx.fill();

        // 1B. Travelling luminous surge wave inside active ribbons (additive)
        if (live && focus > 0.2 && !reducedMotion) {
          ctx.save();
          ctx.globalCompositeOperation = 'lighter';
          ctx.clip(); // clips to the ribbon path we just constructed!
          const waveSpeed = 0.28 + rateN * 0.48;
          const phase = (time * waveSpeed + (r.y0a * 0.013 + r.stage * 0.43)) % 1.4 - 0.2;
          const wx = x0 + dx * phase;
          const span = Math.max(60, dx * 0.34);
          const wg = ctx.createLinearGradient(wx - span, 0, wx + span, 0);
          const waveCol = mixWhite(lerpRgb(r.rgbFrom, r.rgbTo, Math.max(0, Math.min(1, phase))), 0.22);
          const waveA = (0.09 + rateN * 0.14) * focus;
          wg.addColorStop(0, rgba(waveCol, 0));
          wg.addColorStop(0.5, rgba(waveCol, waveA));
          wg.addColorStop(1, rgba(waveCol, 0));
          ctx.fillStyle = wg;
          ctx.fillRect(x0, Math.min(r.y0a, r.y1a) - 4, dx, Math.max(r.y0b, r.y1b) - Math.min(r.y0a, r.y1a) + 8);
          ctx.restore();
        }

        // 1C. Internal fiber-optic light strands along the ribbon lanes
        const avgThick = ((r.y0b - r.y0a) + (r.y1b - r.y1a)) / 2;
        const strandCount = live ? Math.max(2, Math.min(5, Math.round(avgThick / 10))) : avgThick > 12 ? 2 : 1;
        if (focus > 0.15) {
          ctx.save();
          ctx.globalCompositeOperation = 'lighter';
          const strandGrad = ctx.createLinearGradient(x0, 0, x1, 0);
          const strandBaseA = (live ? 0.16 + rateN * 0.2 : 0.06) * (hi && hi.ribbons.has(r.key) ? 1.7 : focus);
          strandGrad.addColorStop(0, rgba(mixWhite(r.rgbFrom, 0.25), strandBaseA));
          strandGrad.addColorStop(0.5, rgba(mixWhite(midRgb, 0.3), strandBaseA * 1.15));
          strandGrad.addColorStop(1, rgba(mixWhite(r.rgbTo, 0.25), strandBaseA));
          ctx.strokeStyle = strandGrad;
          ctx.lineWidth = live ? 0.95 : 0.65;

          for (let s = 0; s < strandCount; s++) {
            const lane = (s + 1) / (strandCount + 1);
            const sy0 = r.y0a + (r.y0b - r.y0a) * lane;
            const sy1 = r.y1a + (r.y1b - r.y1a) * lane;
            ctx.beginPath();
            ctx.moveTo(x0, sy0);
            ctx.bezierCurveTo(cx1, sy0, cx2, sy1, x1, sy1);
            ctx.stroke();
          }
          ctx.restore();
        }

        // 1D. Specular glass rim edges (crisp top & bottom borders)
        const rimAlpha = (hi && hi.ribbons.has(r.key) ? 0.72 : live ? 0.24 + rateN * 0.22 : 0.08) * focus;
        if (rimAlpha > 0.02) {
          const rimGrad = ctx.createLinearGradient(x0, 0, x1, 0);
          rimGrad.addColorStop(0, rgba(mixWhite(r.rgbFrom, 0.2), rimAlpha));
          rimGrad.addColorStop(1, rgba(mixWhite(r.rgbTo, 0.2), rimAlpha));
          ctx.strokeStyle = rimGrad;
          ctx.lineWidth = hi && hi.ribbons.has(r.key) ? 1.35 : 0.75;
          ctx.beginPath();
          ctx.moveTo(x0, r.y0a);
          ctx.bezierCurveTo(cx1, r.y0a, cx2, r.y1a, x1, r.y1a);
          ctx.moveTo(x0, r.y0b);
          ctx.bezierCurveTo(cx1, r.y0b, cx2, r.y1b, x1, r.y1b);
          ctx.stroke();
        }
      }

      // ================================================================
      // LAYER 2: Multi-Tier Plasma Comets, Micro-Sparks & Impact Flares
      // ================================================================
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';

      const particles = particlesRef.current;
      const keepParticles: Particle[] = [];

      for (const p of particles) {
        const r = ribbonByKey.get(p.ribbonKey);
        if (!r) continue;

        const focus = ribbonAlphaRef.current.get(r.key) ?? 1;
        const x0 = r.from.x + r.from.w;
        const x1 = r.to.x;
        const dx = x1 - x0;
        const cx1 = x0 + dx * 0.46;
        const cx2 = x1 - dx * 0.46;

        // Smooth speed transitions
        p.speed += (p.targetSpeed - p.speed) * Math.min(1, dt * 4);

        if (!reducedMotion) {
          const prevT = p.t;
          p.t += p.speed * dt;
          if (p.t >= 1) {
            // Spawn an impact energy flare at the destination docking port!
            if (r.tps > 0.05 && focus > 0.35 && (p.kind === 'comet' || p.supercharged)) {
              const hitLane = Math.max(0.08, Math.min(0.92, p.lane));
              const hitY = r.y1a + (r.y1b - r.y1a) * hitLane;
              spawnFlare(x1, hitY, r.rgbTo, p.supercharged ? 1 : Math.min(0.85, p.speed * 1.1), 'in');
            }
            if (p.supercharged) {
              // One-shot surge comet dissolves cleanly on impact
              continue;
            }
            p.t -= 1;
            // Subtle departure flare at launch port
            if (r.tps > 8 && focus > 0.4 && p.kind === 'comet' && Math.random() < 0.35) {
              const launchY = r.y0a + (r.y0b - r.y0a) * p.lane;
              spawnFlare(x0, launchY, r.rgbFrom, 0.4, 'out');
            }
          } else if (prevT < 0.02 && p.t >= 0.02 && p.supercharged) {
            const launchY = r.y0a + (r.y0b - r.y0a) * p.lane;
            spawnFlare(x0, launchY, r.rgbFrom, 0.75, 'out');
          }
        }
        keepParticles.push(p);

        if (focus < 0.12) continue;

        const samplePos = (tVal: number): [number, number] => {
          const tc = Math.max(0, Math.min(1, tVal));
          const weave = Math.sin(tc * Math.PI) * Math.sin(tc * p.wobbleFreq * Math.PI + p.wobblePhase + time * 1.6) * p.wobbleAmp;
          const lane = Math.max(0.06, Math.min(0.94, p.lane + weave));
          const y0 = r.y0a + (r.y0b - r.y0a) * lane;
          const y1 = r.y1a + (r.y1b - r.y1a) * lane;
          const px = cubicAt(x0, cx1, cx2, x1, tc);
          const py = cubicAt(y0, y0, y1, y1, tc);
          return [px, py];
        };

        const edgeFade = Math.min(1, p.t * 10, (1 - p.t) * 10);
        const alpha = p.alpha * edgeFade * focus * (hi && hi.ribbons.has(r.key) ? 1.25 : 1);
        if (alpha <= 0.01) continue;

        const [hx, hy] = samplePos(p.t);
        const headRgb = lerpRgb(r.rgbFrom, r.rgbTo, p.t);

        if (p.kind === 'spark') {
          // Twinkling fast micro-photon streak
          const twinkle = 0.65 + 0.35 * Math.sin(time * 9 + p.wobblePhase * 3);
          const sa = Math.min(1, alpha * twinkle);
          const [tx, ty] = samplePos(Math.max(0, p.t - p.tailLen));
          ctx.strokeStyle = rgba(mixWhite(headRgb, 0.45), sa * 0.85);
          ctx.lineWidth = p.size;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(tx, ty);
          ctx.lineTo(hx, hy);
          ctx.stroke();

          ctx.fillStyle = `rgba(255,255,255,${sa * 0.9})`;
          ctx.beginPath();
          ctx.arc(hx, hy, p.size * 0.65, 0, Math.PI * 2);
          ctx.fill();
          continue;
        }

        // ---- Plasma Comet with Curved Bezier Wake ----
        const segs = p.supercharged ? 9 : 6;
        const pts: [number, number, number][] = [];
        for (let s = 0; s <= segs; s++) {
          const frac = s / segs; // 0 = tail tip, 1 = comet head
          const st = Math.max(0, p.t - p.tailLen * (1 - frac));
          const [sx, sy] = samplePos(st);
          pts.push([sx, sy, st]);
        }

        ctx.lineCap = 'round';
        // Outer colored plasma wake (tapered segments with smooth RGB transition)
        for (let s = 0; s < segs; s++) {
          const frac = (s + 1) / segs;
          const segRgb = lerpRgb(r.rgbFrom, r.rgbTo, pts[s + 1][2]);
          const segA = Math.min(1, alpha * frac * frac * (p.supercharged ? 0.72 : 0.5));
          ctx.strokeStyle = rgba(segRgb, segA);
          ctx.lineWidth = Math.max(0.5, p.size * (0.4 + frac * 1.9));
          ctx.beginPath();
          ctx.moveTo(pts[s][0], pts[s][1]);
          ctx.lineTo(pts[s + 1][0], pts[s + 1][1]);
          ctx.stroke();

          // Hot luminous inner core along front half of comet
          if (frac > 0.35) {
            const coreFrac = (frac - 0.35) / 0.65;
            ctx.strokeStyle = rgba(mixWhite(segRgb, 0.72), Math.min(1, alpha * coreFrac * 0.82));
            ctx.lineWidth = Math.max(0.4, p.size * coreFrac * 0.88);
            ctx.beginPath();
            ctx.moveTo(pts[s][0], pts[s][1]);
            ctx.lineTo(pts[s + 1][0], pts[s + 1][1]);
            ctx.stroke();
          }
        }

        // Radial bloom aura around comet head
        const glowR = p.size * (p.supercharged ? 5.2 : 3.8);
        const rg = ctx.createRadialGradient(hx, hy, 0, hx, hy, glowR);
        rg.addColorStop(0, rgba(mixWhite(headRgb, 0.8), Math.min(1, alpha * 0.95)));
        rg.addColorStop(0.32, rgba(headRgb, Math.min(1, alpha * 0.52)));
        rg.addColorStop(1, rgba(headRgb, 0));
        ctx.fillStyle = rg;
        ctx.beginPath();
        ctx.arc(hx, hy, glowR, 0, Math.PI * 2);
        ctx.fill();

        // White-hot pinpoint nucleus
        ctx.fillStyle = `rgba(255,255,255,${Math.min(1, alpha * 0.96)})`;
        ctx.beginPath();
        ctx.arc(hx, hy, p.size * 0.56, 0, Math.PI * 2);
        ctx.fill();

        // 4-point star glint on fast/supercharged plasma packets
        if (p.supercharged || p.speed > 0.42) {
          const starR = p.size * (p.supercharged ? 4.2 : 2.6);
          ctx.strokeStyle = `rgba(255,255,255,${Math.min(0.85, alpha * 0.65)})`;
          ctx.lineWidth = 0.85;
          ctx.beginPath();
          ctx.moveTo(hx - starR, hy);
          ctx.lineTo(hx + starR, hy);
          ctx.moveTo(hx, hy - starR * 0.75);
          ctx.lineTo(hx, hy + starR * 0.75);
          ctx.stroke();
        }
      }
      particlesRef.current = keepParticles;

      // ---- Render Node Impact Flares & Spray Sparks ----
      const flares = flaresRef.current;
      const aliveFlares: ImpactFlare[] = [];
      for (const f of flares) {
        if (!reducedMotion) f.age += dt;
        if (f.age >= f.life) continue;
        aliveFlares.push(f);

        const p = f.age / f.life;
        const fade = (1 - p) * (1 - p);
        const rad = (7 + p * 18) * (0.7 + f.intensity * 0.5);

        // Radial docking flash
        const fg = ctx.createRadialGradient(f.x, f.y, 0, f.x, f.y, rad);
        fg.addColorStop(0, rgba(mixWhite(f.rgb, 0.85), fade * 0.72 * f.intensity));
        fg.addColorStop(0.4, rgba(f.rgb, fade * 0.36 * f.intensity));
        fg.addColorStop(1, rgba(f.rgb, 0));
        ctx.fillStyle = fg;
        ctx.beginPath();
        ctx.arc(f.x, f.y, rad, 0, Math.PI * 2);
        ctx.fill();

        // Micro spray sparks
        for (const sp of f.sparks) {
          const sx = f.x + sp.vx * f.age * (1 - p * 0.4);
          const sy = f.y + sp.vy * f.age * (1 - p * 0.35);
          ctx.fillStyle = rgba(mixWhite(f.rgb, 0.6), fade * 0.85 * f.intensity);
          ctx.beginPath();
          ctx.arc(sx, sy, sp.r * (1 - p * 0.5), 0, Math.PI * 2);
          ctx.fill();
        }
      }
      flaresRef.current = aliveFlares;
      ctx.restore(); // back to source-over

      // ================================================================
      // LAYER 3: Sculpted Neon Energy Pillars, Center Glass HUD Cards & Labels
      // ================================================================
      for (const n of nodes) {
        const focus = nodeAlphaRef.current.get(n.id) ?? 1;
        const isHovered = hoverRef.current?.node?.id === n.id;

        if (n.col === 1 && wide) {
          // ---- CENTER COLUMN (WIDE): Sleek Translucent Agent Glass Core Card ----
          ctx.save();
          ctx.globalAlpha = focus;

          // Subtle ambient outer glow when live or hovered
          if (n.active || isHovered) {
            ctx.save();
            ctx.shadowColor = n.color;
            ctx.shadowBlur = isHovered ? 20 : 12;
            ctx.fillStyle = rgba(n.rgb, isHovered ? 0.22 : 0.1);
            ctx.beginPath();
            ctx.roundRect(n.x, n.y, n.w, n.h, 7);
            ctx.fill();
            ctx.restore();
          }

          // Frosted obsidian card body
          const cardGrad = ctx.createLinearGradient(n.x, n.y, n.x + n.w, n.y + n.h);
          cardGrad.addColorStop(0, isHovered ? 'rgba(34, 29, 49, 0.96)' : 'rgba(21, 18, 32, 0.92)');
          cardGrad.addColorStop(1, isHovered ? 'rgba(25, 21, 38, 0.96)' : 'rgba(15, 13, 24, 0.92)');
          ctx.fillStyle = cardGrad;
          ctx.beginPath();
          ctx.roundRect(n.x, n.y, n.w, n.h, 7);
          ctx.fill();

          // Subtle glass border
          ctx.strokeStyle = isHovered
            ? rgba(mixWhite(n.rgb, 0.25), 0.85)
            : n.active
              ? rgba(n.rgb, 0.48)
              : 'rgba(65, 57, 86, 0.65)';
          ctx.lineWidth = isHovered ? 1.4 : 1;
          ctx.stroke();

          // Glowing Left Intake Port & Right Exhaust Port (where ribbons dock!)
          const portW = 4;
          const portGrad = ctx.createLinearGradient(0, n.y, 0, n.y + n.h);
          portGrad.addColorStop(0, rgba(mixWhite(n.rgb, 0.25), 0.95));
          portGrad.addColorStop(0.5, rgba(n.rgb, 1));
          portGrad.addColorStop(1, rgba(n.rgb, 0.72));

          ctx.fillStyle = portGrad;
          ctx.beginPath();
          ctx.roundRect(n.x, n.y + 2, portW, n.h - 4, [6, 0, 0, 6]);
          ctx.fill();
          ctx.beginPath();
          ctx.roundRect(n.x + n.w - portW, n.y + 2, portW, n.h - 4, [0, 6, 6, 0]);
          ctx.fill();

          // Animated top edge shimmer for active streaming agents
          if (n.active && !reducedMotion) {
            const sx = n.x + ((time * 55 + n.y) % (n.w + 40)) - 20;
            ctx.save();
            ctx.beginPath();
            ctx.roundRect(n.x, n.y, n.w, n.h, 7);
            ctx.clip();
            const shG = ctx.createLinearGradient(sx - 28, n.y, sx + 28, n.y);
            shG.addColorStop(0, rgba(n.rgb, 0));
            shG.addColorStop(0.5, rgba(mixWhite(n.rgb, 0.6), 0.65));
            shG.addColorStop(1, rgba(n.rgb, 0));
            ctx.fillStyle = shG;
            ctx.fillRect(n.x, n.y, n.w, 1.6);
            ctx.restore();
          }

          // Card text inside safe inner box
          const midY = n.y + n.h / 2;
          const innerL = n.x + 11;
          const innerW = n.w - 20;
          const twoLine = n.h >= 31;

          // Status dot
          const dotColor = n.active ? STATUS_HEX.running : STATUS_HEX[n.status] ?? STATUS_HEX.idle;
          const dotY = twoLine ? midY - 6.5 : midY;
          if (n.active) {
            const pR = 3 + 2.2 * (0.5 + 0.5 * Math.sin(time * 4.5 + n.y));
            ctx.fillStyle = rgba(hexToRgb(dotColor), 0.25);
            ctx.beginPath();
            ctx.arc(innerL + 3, dotY, pR, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.fillStyle = dotColor;
          ctx.beginPath();
          ctx.arc(innerL + 3, dotY, 2.6, 0, Math.PI * 2);
          ctx.fill();

          // Title
          ctx.textBaseline = 'middle';
          ctx.textAlign = 'left';
          ctx.font = '600 11.5px "Inter", system-ui, sans-serif';
          ctx.fillStyle = '#eeeaf8';
          const titleTxt = truncate(ctx, n.label, innerW - 11);
          ctx.fillText(titleTxt, innerL + 10, dotY);

          // Rate & Share line
          if (twoLine) {
            const pct = `${Math.round(n.share * 100)}%`;
            const rateStr = n.tps > 0.05 ? formatTps(n.tps, true) : formatTokens(n.metricTokens);
            ctx.font = '500 10px "JetBrains Mono", ui-monospace, monospace';
            ctx.fillStyle = n.tps > 0.05 ? n.color : '#8a82a0';
            ctx.fillText(truncate(ctx, rateStr, innerW - 32), innerL + 10, midY + 7.5);
            ctx.textAlign = 'right';
            ctx.fillStyle = '#9e96b6';
            ctx.fillText(pct, n.x + n.w - 10, midY + 7.5);
          }

          ctx.restore();
          continue;
        }

        // ---- SCULPTED NEON ENERGY PILLAR (Col 0, Col 2, and Compact Col 1) ----
        ctx.save();
        ctx.globalAlpha = focus;

        // Soft ambient glow behind active / hovered / top pillar
        if (n.active || n.isTop || isHovered) {
          ctx.save();
          ctx.shadowColor = n.color;
          ctx.shadowBlur = isHovered ? 22 : n.active ? 15 : 8;
          ctx.fillStyle = n.color;
          ctx.beginPath();
          ctx.roundRect(n.x, n.y, n.w, n.h, 5);
          ctx.fill();
          ctx.restore();
        }

        // Sculpted vertical gradient pillar body
        const pGrad = ctx.createLinearGradient(n.x, n.y, n.x + n.w, n.y + n.h);
        pGrad.addColorStop(0, rgba(mixWhite(n.rgb, 0.3), 1));
        pGrad.addColorStop(0.45, rgba(n.rgb, 0.96));
        pGrad.addColorStop(1, rgba(n.rgb, 0.72));
        ctx.fillStyle = pGrad;
        ctx.beginPath();
        ctx.roundRect(n.x, n.y, n.w, n.h, 5);
        ctx.fill();

        // Crisp vertical specular highlight edge
        ctx.fillStyle = 'rgba(255,255,255,0.34)';
        ctx.beginPath();
        ctx.roundRect(n.x + 1.5, n.y + 2, 2, Math.max(2, n.h - 4), 1);
        ctx.fill();

        // Animated energy charge shimmer traveling up/down active pillar
        if (n.active && !reducedMotion && n.h > 14) {
          ctx.save();
          ctx.beginPath();
          ctx.roundRect(n.x, n.y, n.w, n.h, 5);
          ctx.clip();
          const cy = n.y + ((time * 36 + n.y * 0.7) % (n.h + 28)) - 14;
          const cg = ctx.createLinearGradient(0, cy - 12, 0, cy + 12);
          cg.addColorStop(0, 'rgba(255,255,255,0)');
          cg.addColorStop(0.5, 'rgba(255,255,255,0.52)');
          cg.addColorStop(1, 'rgba(255,255,255,0)');
          ctx.fillStyle = cg;
          ctx.fillRect(n.x, cy - 12, n.w, 24);
          ctx.restore();
        }

        // Label placement
        const midY = n.y + n.h / 2;
        const pct = `${Math.round(n.share * 100)}%`;
        const rateStr = n.tps > 0.05 ? formatTps(n.tps, true) : formatTokens(n.metricTokens);
        const metaStr = `${rateStr} · ${pct}`;
        const twoLine = n.h >= 28;

        ctx.textBaseline = 'middle';

        if (wide) {
          // Clean collision-free gutter labels!
          if (n.col === 0) {
            const tx = n.x - 10;
            const maxW = Math.max(60, n.x - 18);
            ctx.textAlign = 'right';
            ctx.font = '600 12px "Inter", system-ui, sans-serif';
            ctx.fillStyle = isHovered ? '#ffffff' : '#ede8f7';
            ctx.fillText(truncate(ctx, n.label, maxW), tx, twoLine ? midY - 7 : midY);
            if (twoLine) {
              ctx.font = '500 10.5px "JetBrains Mono", ui-monospace, monospace';
              ctx.fillStyle = n.tps > 0.05 ? n.color : '#8a82a0';
              ctx.fillText(truncate(ctx, metaStr, maxW), tx, midY + 7.5);
            }
          } else if (n.col === 2) {
            const tx = n.x + n.w + 10;
            const maxW = Math.max(60, w - tx - 12);
            ctx.textAlign = 'left';
            ctx.font = '600 12px "Inter", system-ui, sans-serif';
            ctx.fillStyle = isHovered ? '#ffffff' : '#ede8f7';
            const labelTxt = truncate(ctx, n.label, n.isTop ? maxW - 34 : maxW);
            ctx.fillText(labelTxt, tx, twoLine ? midY - 7 : midY);

            // Sleek glowing "TOP" pill on the #1 majority destination
            if (n.isTop) {
              const lw = ctx.measureText(labelTxt).width;
              const bx = tx + lw + 6;
              const by = (twoLine ? midY - 7 : midY) - 7;
              ctx.fillStyle = rgba(n.rgb, 0.2);
              ctx.strokeStyle = rgba(n.rgb, 0.65);
              ctx.lineWidth = 0.9;
              ctx.beginPath();
              ctx.roundRect(bx, by, 28, 14, 4);
              ctx.fill();
              ctx.stroke();
              ctx.font = '700 8.5px "JetBrains Mono", ui-monospace, monospace';
              ctx.fillStyle = rgba(mixWhite(n.rgb, 0.35), 1);
              ctx.textAlign = 'center';
              ctx.fillText('TOP', bx + 14, by + 7.3);
              ctx.textAlign = 'left';
            }

            if (twoLine) {
              ctx.font = '500 10.5px "JetBrains Mono", ui-monospace, monospace';
              ctx.fillStyle = n.tps > 0.05 ? n.color : '#8a82a0';
              ctx.fillText(truncate(ctx, metaStr, maxW), tx, midY + 7.5);
            }
          }
        } else {
          // Compact docked mode: sleek frosted glass HUD pills sized to the exact gap so columns never collide
          const leftWing = Math.max(40, L.col1X - (L.col0X + L.barW));
          const rightWing = Math.max(40, L.col2X - (L.col1X + L.col1W));
          let tx = 0;
          let maxW = 90;
          if (n.col === 0) {
            ctx.textAlign = 'left';
            tx = n.x + n.w + 7;
            maxW = Math.max(44, Math.floor(leftWing * 0.46) - 10);
          } else if (n.col === 1) {
            ctx.textAlign = 'right';
            tx = n.x - 7;
            maxW = Math.max(44, Math.floor(leftWing * 0.46) - 10);
          } else {
            ctx.textAlign = 'right';
            tx = n.x - 7;
            maxW = Math.max(48, Math.floor(rightWing * 0.72) - 10);
          }

          ctx.font = '600 11px "Inter", system-ui, sans-serif';
          const titleTxt = truncate(ctx, n.label, maxW);
          const titleW = ctx.measureText(titleTxt).width;
          ctx.font = '500 10px "JetBrains Mono", ui-monospace, monospace';
          const metaTxt = truncate(ctx, metaStr, maxW);
          const metaW = ctx.measureText(metaTxt).width;
          const pillW = Math.max(titleW, twoLine ? metaW : 0) + 12;
          const pillH = twoLine ? 28 : 18;
          const pillX = ctx.textAlign === 'left' ? tx - 5 : tx - pillW + 5;
          const pillY = midY - pillH / 2;

          ctx.fillStyle = 'rgba(14, 12, 22, 0.84)';
          ctx.beginPath();
          ctx.roundRect(pillX, pillY, pillW, pillH, 5);
          ctx.fill();
          ctx.strokeStyle = isHovered ? rgba(n.rgb, 0.8) : rgba(n.rgb, n.active ? 0.35 : 0.16);
          ctx.lineWidth = 1;
          ctx.stroke();

          ctx.font = '600 11px "Inter", system-ui, sans-serif';
          ctx.fillStyle = '#ece7f6';
          ctx.fillText(titleTxt, tx, twoLine ? midY - 6 : midY);
          if (twoLine) {
            ctx.font = '500 10px "JetBrains Mono", ui-monospace, monospace';
            ctx.fillStyle = n.tps > 0.05 ? n.color : '#8a82a0';
            ctx.fillText(metaTxt, tx, midY + 7);
          }
        }

        ctx.restore();
      }

      // ================================================================
      // LAYER 4: Crisp HUD Column Headers + Subtle Edge Vignette
      // ================================================================
      // Top translucent HUD header strip
      const headGrad = ctx.createLinearGradient(0, 0, 0, 34);
      headGrad.addColorStop(0, 'rgba(14, 12, 22, 0.82)');
      headGrad.addColorStop(1, 'rgba(14, 12, 22, 0)');
      ctx.fillStyle = headGrad;
      ctx.fillRect(0, 0, w, 34);

      ctx.textBaseline = 'middle';
      ctx.font = '600 10px "JetBrains Mono", ui-monospace, monospace';
      const headerY = 18;

      if (wide) {
        // Left header aligned to Model pillar
        ctx.textAlign = 'right';
        ctx.fillStyle = '#9a91b4';
        ctx.fillText(`MODELS (${meta.modelCount})`, L.col0X + L.barW, headerY);

        // Center header centered above Agent Glass Cards
        const centerX = L.col1X + L.col1W / 2;
        ctx.textAlign = 'center';
        ctx.fillStyle = meta.activeAgents > 0 ? '#6fd08c' : '#9a91b4';
        ctx.fillText(
          meta.activeAgents > 0 ? `AGENTS · ${meta.activeAgents} LIVE` : `AGENTS (${meta.totalAgents})`,
          centerX,
          headerY,
        );

        // Right header aligned to Dest pillar
        ctx.textAlign = 'left';
        ctx.fillStyle = '#9a91b4';
        ctx.fillText(destLabel.toUpperCase(), L.col2X, headerY);

        // Subtle glowing accent underlines under each header
        ctx.fillStyle = 'rgba(180, 156, 255, 0.35)';
        ctx.fillRect(L.col0X - 42, 28, 42 + L.barW, 1.5);
        ctx.fillStyle = meta.activeAgents > 0 ? 'rgba(111, 208, 140, 0.45)' : 'rgba(122, 167, 255, 0.35)';
        ctx.fillRect(centerX - 38, 28, 76, 1.5);
        ctx.fillStyle = 'rgba(111, 208, 140, 0.35)';
        ctx.fillRect(L.col2X, 28, 68, 1.5);
      } else {
        ctx.textAlign = 'left';
        ctx.fillStyle = '#9a91b4';
        ctx.fillText('MODELS', 14, headerY);
        ctx.textAlign = 'center';
        ctx.fillStyle = meta.activeAgents > 0 ? '#6fd08c' : '#9a91b4';
        ctx.fillText(meta.activeAgents > 0 ? `AGENTS (${meta.activeAgents} LIVE)` : 'AGENTS', Math.round(w * 0.48), headerY);
        ctx.textAlign = 'right';
        ctx.fillStyle = '#9a91b4';
        ctx.fillText(destLabel.toUpperCase(), w - 14, headerY);
      }

      // Soft cinematic corner vignette
      const vig = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.38, w / 2, h / 2, Math.max(w, h) * 0.78);
      vig.addColorStop(0, 'rgba(10, 8, 16, 0)');
      vig.addColorStop(1, 'rgba(8, 6, 14, 0.48)');
      ctx.fillStyle = vig;
      ctx.fillRect(0, 0, w, h);

      ctx.restore();

      if (!reducedMotion && visible && !document.hidden) {
        raf = requestAnimationFrame(draw);
      }
    };

    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      io?.disconnect();
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [size, destLabel]);

  const hitTest = (clientX: number, clientY: number): HoverTarget | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const L = layoutRef.current;

    // 1. Check nodes first (generous hit boxes covering gutter labels / cards)
    for (const n of L.nodes) {
      let hitLeft = n.x - 6;
      let hitRight = n.x + n.w + 6;
      if (L.wide) {
        if (n.col === 0) hitLeft = 4;
        else if (n.col === 2) hitRight = size.w - 4;
      } else {
        if (n.col === 0) hitRight = n.x + n.w + 130;
        else hitLeft = n.x - 130;
      }
      if (x >= hitLeft && x <= hitRight && y >= n.y - 3 && y <= n.y + n.h + 3) {
        return { kind: 'node', node: n, x, y };
      }
    }

    // 2. Check ribbons directly so hovering any stream lights up its circuit!
    // Check live/smaller ribbons first so thin hot streams aren't masked by thick idle ones
    const ordered = [...L.ribbons].sort((a, b) => (a.y0b - a.y0a) - (b.y0b - b.y0a));
    for (const r of ordered) {
      if (hitTestRibbon(x, y, r)) {
        return { kind: 'ribbon', ribbon: r, x, y };
      }
    }

    return null;
  };

  if (layout.nodes.length === 0) {
    return (
      <div className="tf-canvas-empty" data-testid="tf-canvas-empty">
        No token flow yet — once an agent sends or receives tokens, live streams will flow here.
      </div>
    );
  }

  const clickable = hover?.kind === 'node' && !!hover.node?.agent;

  return (
    <div ref={wrapRef} className="tf-canvas-wrap" data-testid="tf-canvas-wrap">
      <canvas
        ref={canvasRef}
        className={`tf-canvas ${clickable ? 'clickable' : ''}`}
        style={{ width: size.w, height: size.h }}
        onPointerMove={(e) => setHover(hitTest(e.clientX, e.clientY))}
        onPointerLeave={() => setHover(null)}
        onClick={(e) => {
          const h = hitTest(e.clientX, e.clientY);
          if (h?.kind === 'node' && h.node?.agent && onSelectAgent) {
            onSelectAgent(h.node.agent.sessionId, h.node.agent.agentId);
          }
        }}
      />
      {hover?.kind === 'node' && hover.node && (
        <div
          className="tf-tooltip"
          style={{
            left: Math.min(size.w - 238, Math.max(12, hover.x + 16)),
            top: Math.min(size.h - 150, Math.max(12, hover.y - 14)),
          }}
        >
          <div className="tf-tt-head">
            <i className="tf-dot" style={{ background: hover.node.color, boxShadow: `0 0 8px ${hover.node.color}` }} />
            <strong>{hover.node.label}</strong>
            <span className="tf-tt-pct">{Math.round(hover.node.share * 100)}%</span>
          </div>
          {hover.node.sublabel && <div className="tf-tt-sub">{hover.node.sublabel}</div>}
          <div className="tf-tt-grid">
            <span>rate</span>
            <b style={{ color: hover.node.tps > 0.05 ? hover.node.color : undefined }}>{formatTps(hover.node.tps)}</b>
            <span>session avg</span>
            <b>{formatTps(hover.node.avgTps)}</b>
            <span>tokens</span>
            <b>{formatTokens(hover.node.tokens)}</b>
            {hover.node.agent && (
              <>
                <span>out / in+cache</span>
                <b>
                  {formatTokens(hover.node.agent.outTokens)} /{' '}
                  {formatTokens(hover.node.agent.inTokens + hover.node.agent.cacheRead + hover.node.agent.cacheWrite)}
                </b>
              </>
            )}
            {hover.node.model && (
              <>
                <span>out / cache</span>
                <b>
                  {formatTokens(hover.node.model.outTokens)} / {formatTokens(hover.node.model.cacheTokens)}
                </b>
              </>
            )}
          </div>
          {hover.node.agent && <div className="tf-tt-hint">click to inspect agent →</div>}
        </div>
      )}
      {hover?.kind === 'ribbon' && hover.ribbon && (
        <div
          className="tf-tooltip"
          style={{
            left: Math.min(size.w - 238, Math.max(12, hover.x + 16)),
            top: Math.min(size.h - 115, Math.max(12, hover.y - 14)),
          }}
        >
          <div className="tf-tt-head">
            <i className="tf-dot" style={{ background: hover.ribbon.colorFrom, boxShadow: `0 0 8px ${hover.ribbon.colorFrom}` }} />
            <strong>
              {hover.ribbon.from.label} → {hover.ribbon.to.label}
            </strong>
          </div>
          <div className="tf-tt-grid">
            <span>stream speed</span>
            <b style={{ color: hover.ribbon.tps > 0.05 ? hover.ribbon.colorFrom : undefined }}>{formatTps(hover.ribbon.tps)}</b>
            <span>volume</span>
            <b>{formatTokens(hover.ribbon.tokens)}</b>
          </div>
        </div>
      )}
    </div>
  );
}
