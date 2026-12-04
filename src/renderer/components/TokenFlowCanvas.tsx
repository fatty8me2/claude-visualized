import { useEffect, useMemo, useRef, useState } from 'react';
import type { AgentFlowNode, DestFlowNode, FlowLink, ModelFlowNode, TokenFlowSnapshot } from '@core/throughput';
import { formatTps } from '@core/throughput';
import { formatTokens } from '@core/summarize';
import type { ModelFamily } from '@core/summarize';

const MAX_AGENTS_SHOWN = 9;
const OTHER_AGENTS_ID = '__others__';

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

function hexToRgba(hex: string, alpha: number): string {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

interface LayoutNode {
  id: string;
  col: 0 | 1 | 2;
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
  label: string;
  sublabel: string;
  tps: number;
  avgTps: number;
  metricTokens: number;
  tokens: number;
  share: number;
  active: boolean;
  isTop: boolean;
  agent?: AgentFlowNode;
  model?: ModelFlowNode;
  dest?: DestFlowNode;
}

interface LayoutRibbon {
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
}

interface Particle {
  ribbonIdx: number;
  t: number;
  speed: number;
  lane: number; // 0..1 across ribbon thickness
  radius: number;
  alpha: number;
}

interface HoverState {
  node: LayoutNode;
  x: number;
  y: number;
}

function buildLayout(
  flow: TokenFlowSnapshot,
  width: number,
  height: number,
): { nodes: LayoutNode[]; ribbons: LayoutRibbon[]; nodeById: Map<string, LayoutNode> } {
  const padX = Math.max(16, Math.min(28, width * 0.025));
  const padTop = 34;
  const padBot = 18;
  const usableH = Math.max(120, height - padTop - padBot);

  const barW = 12;
  const col0X = padX;
  const col1X = Math.round(width * 0.48 - barW / 2);
  const col2X = Math.round(width - padX - barW);

  // Prepare middle column: top N agents + optional "+M others"
  const rawAgents = flow.agents.filter((a) => a.metricTokens > 0 || a.tps > 0 || a.active);
  const topAgents = rawAgents.slice(0, MAX_AGENTS_SHOWN);
  const restAgents = rawAgents.slice(MAX_AGENTS_SHOWN);
  const topAgentKeys = new Set(topAgents.map((a) => a.key));

  const middleItems: {
    id: string;
    label: string;
    sublabel: string;
    color: string;
    weight: number;
    tps: number;
    avgTps: number;
    metricTokens: number;
    tokens: number;
    share: number;
    active: boolean;
    agent?: AgentFlowNode;
  }[] = topAgents.map((a) => ({
    id: a.key,
    label: a.name === 'main' ? a.sessionTitle : a.name,
    sublabel: a.name === 'main' ? 'main' : a.sessionTitle,
    color: FAMILY_HEX[a.family] ?? FAMILY_HEX.other,
    weight: Math.max(a.metricTokens, a.tps * 10, 1),
    tps: a.tps,
    avgTps: a.avgTps,
    metricTokens: a.metricTokens,
    tokens: a.tokens,
    share: a.share,
    active: a.active,
    agent: a,
  }));

  if (restAgents.length > 0) {
    const rMetric = restAgents.reduce((s, a) => s + a.metricTokens, 0);
    const rTok = restAgents.reduce((s, a) => s + a.tokens, 0);
    const rTps = restAgents.reduce((s, a) => s + a.tps, 0);
    const rAvg = restAgents.reduce((s, a) => s + a.avgTps, 0);
    const rShare = restAgents.reduce((s, a) => s + a.share, 0);
    middleItems.push({
      id: OTHER_AGENTS_ID,
      label: `+${restAgents.length} other agents`,
      sublabel: 'combined',
      color: '#8a82a0',
      weight: Math.max(rMetric, rTps * 10, 1),
      tps: rTps,
      avgTps: rAvg,
      metricTokens: rMetric,
      tokens: rTok,
      share: rShare,
      active: restAgents.some((a) => a.active),
    });
  }

  const layoutColumn = <T extends { id: string; weight: number }>(
    items: T[],
    make: (item: T, y: number, h: number, idx: number) => LayoutNode,
  ): LayoutNode[] => {
    if (items.length === 0) return [];
    const gap = items.length > 7 ? 8 : 12;
    const minH = 22;
    const totalGap = gap * Math.max(0, items.length - 1);
    const avail = Math.max(minH * items.length, usableH - totalGap);
    const sumW = items.reduce((s, it) => s + it.weight, 0) || 1;
    const rawHs = items.map((it) => Math.max(minH, (it.weight / sumW) * avail));
    const scale = avail / rawHs.reduce((s, h) => s + h, 0);
    const finalHs = rawHs.map((h) => Math.max(16, h * scale));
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
      weight: Math.max(m.metricTokens, m.tps * 10, 1),
      m,
    }));

  const destItems = flow.destinations
    .filter((d) => d.tokens > 0 || d.tps > 0)
    .map((d) => ({
      id: d.id,
      weight: Math.max(d.tokens, d.tps * 10, 1),
      d,
    }));

  const col0 = layoutColumn(modelItems, (it, y, h, i) => ({
    id: it.id,
    col: 0,
    x: col0X,
    y,
    w: barW,
    h,
    color: FAMILY_HEX[it.m.family] ?? FAMILY_HEX.other,
    label: it.m.label,
    sublabel: `${it.m.agentCount} ${it.m.agentCount === 1 ? 'agent' : 'agents'}`,
    tps: it.m.tps,
    avgTps: it.m.avgTps,
    metricTokens: it.m.metricTokens,
    tokens: it.m.tokens,
    share: it.m.share,
    active: it.m.activeAgents > 0 || it.m.liveTps > 0,
    isTop: i === 0 && modelItems.length > 1,
    model: it.m,
  }));

  const col1 = layoutColumn(middleItems, (it, y, h, i) => ({
    id: it.id,
    col: 1,
    x: col1X,
    y,
    w: barW,
    h,
    color: it.color,
    label: it.label,
    sublabel: it.sublabel,
    tps: it.tps,
    avgTps: it.avgTps,
    metricTokens: it.metricTokens,
    tokens: it.tokens,
    share: it.share,
    active: it.active,
    isTop: i === 0 && middleItems.length > 1,
    agent: it.agent,
  }));

  const col2 = layoutColumn(destItems, (it, y, h, i) => ({
    id: it.id,
    col: 2,
    x: col2X,
    y,
    w: barW,
    h,
    color: DEST_HEX[it.d.colorKey] ?? '#9e95b8',
    label: it.d.label,
    sublabel: i === 0 ? 'majority' : '',
    tps: it.d.tps,
    avgTps: it.d.tps,
    metricTokens: it.d.tokens,
    tokens: it.d.tokens,
    share: it.d.share,
    active: it.d.tps > 0,
    isTop: i === 0,
    dest: it.d,
  }));

  const nodes = [...col0, ...col1, ...col2];
  const nodeById = new Map<string, LayoutNode>(nodes.map((n) => [n.id, n]));

  // Aggregate links when tail agents are collapsed into OTHER_AGENTS_ID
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

  const placeBandSet = (links: FlowLink[]) => {
    const outSum = new Map<string, number>();
    const inSum = new Map<string, number>();
    const valid = links.filter((l) => nodeById.has(l.from) && nodeById.has(l.to) && l.tokens > 0);
    for (const l of valid) {
      outSum.set(l.from, (outSum.get(l.from) ?? 0) + l.tokens);
      inSum.set(l.to, (inSum.get(l.to) ?? 0) + l.tokens);
    }
    // Sort links by target y then source y to minimize crossings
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
      const fTotal = outSum.get(l.from) || 1;
      const tTotal = inSum.get(l.to) || 1;
      const fOff = outCursor.get(l.from) ?? 0;
      const tOff = inCursor.get(l.to) ?? 0;
      const fH = Math.max(2, (l.tokens / fTotal) * from.h);
      const tH = Math.max(2, (l.tokens / tTotal) * to.h);
      outCursor.set(l.from, fOff + fH);
      inCursor.set(l.to, tOff + tH);
      ribbons.push({
        from,
        to,
        y0a: from.y + Math.min(fOff, from.h - 1),
        y0b: from.y + Math.min(fOff + fH, from.h),
        y1a: to.y + Math.min(tOff, to.h - 1),
        y1b: to.y + Math.min(tOff + tH, to.h),
        tokens: l.tokens,
        tps: l.tps,
        colorFrom: from.color,
        colorTo: to.color,
      });
    }
  };

  placeBandSet(m2a);
  placeBandSet(a2d);

  return { nodes, ribbons, nodeById };
}

function cubicAt(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
}

function truncate(ctx: CanvasRenderingContext2D, text: string, maxW: number): string {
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
  const [size, setSize] = useState({ w: 860, h: 380 });
  const [hover, setHover] = useState<HoverState | null>(null);
  const hoverIdRef = useRef<string | null>(null);
  hoverIdRef.current = hover?.node.id ?? null;

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => {
      const w = Math.max(360, el.clientWidth);
      const h = Math.max(300, Math.min(480, Math.round(w * 0.42)));
      setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, []);

  const layout = useMemo(() => buildLayout(flow, size.w, size.h), [flow, size.w, size.h]);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const particlesRef = useRef<Particle[]>([]);

  // Seed / adjust particles whenever layout changes
  useEffect(() => {
    const { ribbons } = layout;
    const maxTps = Math.max(1, ...ribbons.map((r) => r.tps));
    const maxTok = Math.max(1, ...ribbons.map((r) => r.tokens));
    const next: Particle[] = [];
    ribbons.forEach((r, idx) => {
      // Even when live tps is 0 (quiet session), show a gentle trickle proportional to token share
      const rateFactor = r.tps > 0 ? Math.min(1, Math.log10(1 + r.tps) / Math.log10(1 + Math.max(maxTps, 60))) : 0;
      const shareFactor = r.tokens / maxTok;
      const count = r.tps > 0 ? Math.max(2, Math.min(18, Math.round(2 + rateFactor * 12 + shareFactor * 4))) : Math.max(1, Math.min(4, Math.round(shareFactor * 4)));
      const baseSpeed = r.tps > 0 ? 0.14 + rateFactor * 0.42 : 0.045;
      for (let i = 0; i < count; i++) {
        next.push({
          ribbonIdx: idx,
          t: (i + Math.random() * 0.65) / count,
          speed: baseSpeed * (0.85 + Math.random() * 0.3),
          lane: 0.15 + Math.random() * 0.7,
          radius: r.tps > 0 ? 2.1 + rateFactor * 1.9 : 1.6,
          alpha: r.tps > 0 ? 0.65 + rateFactor * 0.35 : 0.32,
        });
      }
    });
    particlesRef.current = next;
  }, [layout]);

  // Animation loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    let raf = 0;
    let lastTs = performance.now();

    const draw = (nowTs: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (nowTs - lastTs) / 1000));
      lastTs = nowTs;

      const dpr = window.devicePixelRatio || 1;
      const { w, h } = size;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, w, h);

      const { nodes, ribbons } = layoutRef.current;
      const hoveredId = hoverIdRef.current;

      // Determine connected node/ribbon set on hover
      const connectedNodes = new Set<string>();
      const connectedRibbons = new Set<number>();
      if (hoveredId) {
        connectedNodes.add(hoveredId);
        ribbons.forEach((r, idx) => {
          if (r.from.id === hoveredId || r.to.id === hoveredId) {
            connectedRibbons.add(idx);
            connectedNodes.add(r.from.id);
            connectedNodes.add(r.to.id);
          }
        });
      }

      // Column headers
      ctx.font = '600 10.5px "JetBrains Mono", ui-monospace, monospace';
      ctx.fillStyle = '#8a82a0';
      ctx.textBaseline = 'top';
      const padX = Math.max(16, Math.min(28, w * 0.025));
      ctx.textAlign = 'left';
      ctx.fillText('MODELS', padX, 10);
      ctx.textAlign = 'center';
      ctx.fillText('AGENTS', Math.round(w * 0.48), 10);
      ctx.textAlign = 'right';
      ctx.fillText(destLabel.toUpperCase(), w - padX, 10);

      // Draw ribbons
      ribbons.forEach((r, idx) => {
        const x0 = r.from.x + r.from.w;
        const x1 = r.to.x;
        const cx = (x0 + x1) / 2;
        const isHi = !hoveredId || connectedRibbons.has(idx);
        const alpha = hoveredId ? (isHi ? 0.46 : 0.06) : r.tps > 0 ? 0.28 : 0.16;

        const grad = ctx.createLinearGradient(x0, 0, x1, 0);
        grad.addColorStop(0, hexToRgba(r.colorFrom, alpha));
        grad.addColorStop(1, hexToRgba(r.colorTo, alpha));

        ctx.beginPath();
        ctx.moveTo(x0, r.y0a);
        ctx.bezierCurveTo(cx, r.y0a, cx, r.y1a, x1, r.y1a);
        ctx.lineTo(x1, r.y1b);
        ctx.bezierCurveTo(cx, r.y1b, cx, r.y0b, x0, r.y0b);
        ctx.closePath();
        ctx.fillStyle = grad;
        ctx.fill();

        if (isHi && hoveredId) {
          ctx.strokeStyle = hexToRgba(r.colorFrom, 0.55);
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      });

      // Advance and draw glowing particles
      const particles = particlesRef.current;
      for (const p of particles) {
        const r = ribbons[p.ribbonIdx];
        if (!r) continue;
        if (!reducedMotion) {
          p.t += p.speed * dt;
          if (p.t > 1) p.t -= 1;
        }
        const isHi = !hoveredId || connectedRibbons.has(p.ribbonIdx);
        if (!isHi) continue;

        const x0 = r.from.x + r.from.w;
        const x1 = r.to.x;
        const cx = (x0 + x1) / 2;
        const y0 = r.y0a + (r.y0b - r.y0a) * p.lane;
        const y1 = r.y1a + (r.y1b - r.y1a) * p.lane;

        const px = cubicAt(x0, cx, cx, x1, p.t);
        const py = cubicAt(y0, y0, y1, y1, p.t);

        // Edge fade in/out so particles smoothly emerge from source and dissolve into target
        const edgeFade = Math.min(1, p.t * 8, (1 - p.t) * 8);
        const a = p.alpha * edgeFade * (hoveredId ? 1 : 0.9);
        const col = p.t < 0.5 ? r.colorFrom : r.colorTo;

        // Soft glow halo
        const glowR = p.radius * 3.1;
        const rg = ctx.createRadialGradient(px, py, 0, px, py, glowR);
        rg.addColorStop(0, hexToRgba(col, a));
        rg.addColorStop(0.45, hexToRgba(col, a * 0.4));
        rg.addColorStop(1, hexToRgba(col, 0));
        ctx.fillStyle = rg;
        ctx.beginPath();
        ctx.arc(px, py, glowR, 0, Math.PI * 2);
        ctx.fill();

        // Bright core
        ctx.fillStyle = `rgba(255, 255, 255, ${a * 0.85})`;
        ctx.beginPath();
        ctx.arc(px, py, p.radius * 0.55, 0, Math.PI * 2);
        ctx.fill();
      }

      // Draw nodes and crisp labels
      for (const n of nodes) {
        const isHi = !hoveredId || connectedNodes.has(n.id);
        const dim = isHi ? 1 : 0.25;

        // Node pill bar with subtle glow when active or top
        ctx.save();
        ctx.globalAlpha = dim;
        if (n.active || n.isTop) {
          ctx.shadowColor = n.color;
          ctx.shadowBlur = n.active ? 12 : 6;
        }
        ctx.fillStyle = n.color;
        ctx.beginPath();
        ctx.roundRect(n.x, n.y, n.w, n.h, 4);
        ctx.fill();
        ctx.restore();

        // Label placement
        const midY = n.y + n.h / 2;
        const pct = `${Math.round(n.share * 100)}%`;
        const rateStr = n.tps > 0.05 ? formatTps(n.tps, true) : formatTokens(n.metricTokens);
        const metaStr = `${rateStr} · ${pct}`;
        const twoLine = n.h >= 30;

        ctx.save();
        ctx.globalAlpha = dim;
        ctx.textBaseline = 'middle';

        let tx = 0;
        let maxW = 140;
        if (n.col === 0) {
          ctx.textAlign = 'left';
          tx = n.x + n.w + 9;
          maxW = Math.max(80, w * 0.24);
        } else if (n.col === 1) {
          ctx.textAlign = 'right';
          tx = n.x - 9;
          maxW = Math.max(80, w * 0.21);
        } else {
          ctx.textAlign = 'right';
          tx = n.x - 9;
          maxW = Math.max(80, w * 0.2);
        }

        // Subtle dark text pill backdrop so labels remain razor-sharp over ribbons
        ctx.font = '600 12px "Inter", system-ui, sans-serif';
        const titleTxt = truncate(ctx, n.label, maxW);
        const titleW = ctx.measureText(titleTxt).width;
        ctx.font = '500 10.5px "JetBrains Mono", ui-monospace, monospace';
        const metaTxt = truncate(ctx, metaStr, maxW);
        const metaW = ctx.measureText(metaTxt).width;
        const pillW = Math.max(titleW, twoLine ? metaW : 0) + 12;
        const pillH = twoLine ? 30 : 18;
        const pillX = ctx.textAlign === 'left' ? tx - 5 : tx - pillW + 5;
        const pillY = midY - pillH / 2;

        ctx.fillStyle = 'rgba(14, 12, 20, 0.78)';
        ctx.beginPath();
        ctx.roundRect(pillX, pillY, pillW, pillH, 5);
        ctx.fill();

        if (n.isTop && n.col === 2) {
          ctx.strokeStyle = hexToRgba(n.color, 0.5);
          ctx.lineWidth = 1;
          ctx.stroke();
        }

        ctx.font = '600 12px "Inter", system-ui, sans-serif';
        ctx.fillStyle = '#e6e1f0';
        ctx.fillText(titleTxt, tx, twoLine ? midY - 6.5 : midY);

        if (twoLine) {
          ctx.font = '500 10.5px "JetBrains Mono", ui-monospace, monospace';
          ctx.fillStyle = n.tps > 0.05 ? n.color : '#8a82a0';
          ctx.fillText(metaTxt, tx, midY + 7.5);
        }
        ctx.restore();
      }

      ctx.restore();
      if (!reducedMotion) raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [size, destLabel]);

  const hitTest = (clientX: number, clientY: number): HoverState | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    // Generous hit area covering the bar and its adjacent label
    for (const n of layoutRef.current.nodes) {
      const hitLeft = n.col === 0 ? n.x - 6 : n.x - 140;
      const hitRight = n.col === 0 ? n.x + n.w + 150 : n.x + n.w + 6;
      if (x >= hitLeft && x <= hitRight && y >= n.y - 4 && y <= n.y + n.h + 4) {
        return { node: n, x, y };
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

  return (
    <div ref={wrapRef} className="tf-canvas-wrap" data-testid="tf-canvas-wrap">
      <canvas
        ref={canvasRef}
        className={`tf-canvas ${hover?.node.agent ? 'clickable' : ''}`}
        style={{ width: size.w, height: size.h }}
        onPointerMove={(e) => setHover(hitTest(e.clientX, e.clientY))}
        onPointerLeave={() => setHover(null)}
        onClick={(e) => {
          const h = hitTest(e.clientX, e.clientY);
          if (h?.node.agent && onSelectAgent) {
            onSelectAgent(h.node.agent.sessionId, h.node.agent.agentId);
          }
        }}
      />
      {hover && (
        <div
          className="tf-tooltip"
          style={{
            left: Math.min(size.w - 230, Math.max(12, hover.x + 14)),
            top: Math.min(size.h - 130, Math.max(12, hover.y - 12)),
          }}
        >
          <div className="tf-tt-head">
            <i className="tf-dot" style={{ background: hover.node.color }} />
            <strong>{hover.node.label}</strong>
            <span className="tf-tt-pct">{Math.round(hover.node.share * 100)}%</span>
          </div>
          {hover.node.sublabel && <div className="tf-tt-sub">{hover.node.sublabel}</div>}
          <div className="tf-tt-grid">
            <span>rate</span>
            <b>{formatTps(hover.node.tps)}</b>
            <span>session avg</span>
            <b>{formatTps(hover.node.avgTps)}</b>
            <span>tokens</span>
            <b>{formatTokens(hover.node.tokens)}</b>
            {hover.node.agent && (
              <>
                <span>out / in</span>
                <b>
                  {formatTokens(hover.node.agent.outTokens)} / {formatTokens(hover.node.agent.inTokens + hover.node.agent.cacheRead + hover.node.agent.cacheWrite)}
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
          {hover.node.agent && <div className="tf-tt-hint">click to inspect agent</div>}
        </div>
      )}
    </div>
  );
}
