import { describe, expect, it } from 'vitest';
import { apply } from '@core/reducer';
import { MAIN, TOKEN_SAMPLES_CAP, newSession, toView } from '@core/state';
import { agentThroughput, computeTokenFlow, formatTps, sessionThroughput } from '@core/throughput';

describe('token throughput and flow', () => {
  it('coalesces per-second usage deltas in the reducer and respects TOKEN_SAMPLES_CAP', () => {
    const s = newSession('s1');
    const ref = { sessionId: 's1', agentId: null };
    const t0 = 1_700_000_000_000;

    // Two events in the same second coalesce into one bucket
    apply(s, { ts: t0 + 100, src: 'transcript', ref, k: 'usage', msgId: 'm1', usage: { in: 100, out: 40, cacheRead: 200, cacheWrite: 0 } });
    apply(s, { ts: t0 + 600, src: 'transcript', ref, k: 'usage', msgId: 'm1', usage: { in: 100, out: 90, cacheRead: 200, cacheWrite: 0 } });
    expect(s.agents[MAIN].tokenSamples).toHaveLength(1);
    expect(s.agents[MAIN].tokenSamples![0]).toEqual({ ts: t0, out: 90, in: 100, cache: 200 });

    // Exceeding TOKEN_SAMPLES_CAP trims oldest buckets
    for (let i = 1; i <= TOKEN_SAMPLES_CAP + 20; i++) {
      apply(s, { ts: t0 + i * 1000, src: 'transcript', ref, k: 'usage', msgId: `m_cap_${i}`, usage: { in: 10, out: 5, cacheRead: 0, cacheWrite: 0 } });
    }
    expect(s.agents[MAIN].tokenSamples!.length).toBeLessThanOrEqual(TOKEN_SAMPLES_CAP);
  });

  it('computes live rolling tok/s and active session average tok/s per agent and session', () => {
    const s = newSession('s2');
    const ref = { sessionId: 's2', agentId: null };
    const t0 = 1_700_000_000_000;

    apply(s, { ts: t0, src: 'transcript', ref, k: 'model', model: 'claude-opus-4-6' });
    // Emit 300 output tokens over 10 seconds -> 30 tok/s
    for (let i = 0; i < 10; i++) {
      apply(s, {
        ts: t0 + i * 1000,
        src: 'transcript',
        ref,
        k: 'usage',
        msgId: `msg_${i}`,
        usage: { in: 50, out: 30, cacheRead: 100, cacheWrite: 0 },
      });
    }

    const now = t0 + 10_000;
    const rate = agentThroughput(s.agents[MAIN], now, 30_000);
    // Agent only started 10s ago (< 30s window), so denominator is 10s -> 30 tok/s output, 180 tok/s total
    expect(rate.liveOutTps).toBeCloseTo(30, 1);
    expect(rate.liveTotalTps).toBeCloseTo(180, 1);
    expect(rate.avgOutTps).toBeCloseTo(30, 1);

    const sr = sessionThroughput(toView(s), now, 30_000);
    expect(sr.liveOutTps).toBeCloseTo(30, 1);

    // After 45 seconds of silence, live 30s rate drops to 0 while avg stays intact
    const later = t0 + 55_000;
    const quietRate = agentThroughput(s.agents[MAIN], later, 30_000);
    expect(quietRate.liveOutTps).toBe(0);
    expect(quietRate.avgOutTps).toBeGreaterThan(20);
  });

  it("reports a local model's output rate as Kiln's decode tok/s and spreads its tokens over the generation time", () => {
    const s = newSession('s-kiln');
    const ref = { sessionId: 's-kiln', agentId: null };
    const t0 = 1_700_000_000_000;
    apply(s, { ts: t0, src: 'transcript', ref, k: 'model', model: 'kiln/qwen' });
    // a call that prefilled for 8s and then generated 600 tokens in 2s (300 tok/s), and one at 200 tok/s
    apply(s, { ts: t0 + 10_000, src: 'transcript', ref, k: 'usage', msgId: 'hx:1', usage: { in: 50_000, out: 600, cacheRead: 0, cacheWrite: 0 }, decodeTps: 300, genMs: 2000 });
    const a = s.agents[MAIN];
    expect(a.tokenSamples!.map((x) => x.out)).toEqual([300, 300, 0]);
    expect(a.tokenSamples![2].in).toBe(50_000);
    apply(s, { ts: t0 + 20_000, src: 'transcript', ref, k: 'usage', msgId: 'hx:2', usage: { in: 51_000, out: 100, cacheRead: 0, cacheWrite: 0 }, decodeTps: 200, genMs: 500 });
    // the same record read again does not count twice
    apply(s, { ts: t0 + 20_000, src: 'transcript', ref, k: 'usage', msgId: 'hx:2', usage: { in: 51_000, out: 100, cacheRead: 0, cacheWrite: 0 }, decodeTps: 200, genMs: 500 });

    const rate = agentThroughput(a, t0 + 25_000, 30_000);
    expect(rate.kilnReported).toBe(true);
    expect(rate.liveOutTps).toBe(200);
    expect(rate.avgOutTps).toBe(250);
    // long quiet: no live rate, the mean stays
    const quiet = agentThroughput(a, t0 + 90_000, 30_000);
    expect(quiet.liveOutTps).toBe(0);
    expect(quiet.avgOutTps).toBe(250);
  });

  it('aggregates collective & individual tok/s by model, agent, and destination (where majority goes)', () => {
    const s = newSession('s3');
    const mainRef = { sessionId: 's3', agentId: null };
    const subRef = { sessionId: 's3', agentId: 'sub1' };
    const t0 = 1_700_000_000_000;

    apply(s, { ts: t0, src: 'transcript', ref: mainRef, k: 'title', title: 'Feature Work', kind: 'prompt' });
    apply(s, { ts: t0, src: 'transcript', ref: mainRef, k: 'model', model: 'claude-opus-4-6' });
    apply(s, { ts: t0 + 100, src: 'transcript', ref: mainRef, k: 'tool.start', toolUseId: 't1', name: 'Edit', input: { file_path: 'a.ts' } });
    apply(s, { ts: t0 + 200, src: 'transcript', ref: mainRef, k: 'usage', msgId: 'u1', usage: { in: 100, out: 800, cacheRead: 2000, cacheWrite: 0 } });

    apply(s, { ts: t0 + 300, src: 'transcript', ref: mainRef, k: 'agent.spawn', spawn: { childId: 'sub1', agentType: 'Explore', description: 'Find files' } });
    apply(s, { ts: t0 + 400, src: 'transcript', ref: subRef, k: 'model', model: 'claude-haiku-4-5-20251001' });
    apply(s, { ts: t0 + 500, src: 'transcript', ref: subRef, k: 'tool.start', toolUseId: 't2', name: 'Grep', input: { pattern: 'foo' } });
    apply(s, { ts: t0 + 600, src: 'transcript', ref: subRef, k: 'usage', msgId: 'u2', usage: { in: 50, out: 200, cacheRead: 400, cacheWrite: 0 } });

    const now = t0 + 10_000;
    const flow = computeTokenFlow([toView(s)], now, { metric: 'out', windowMs: 30_000, destMode: 'goal' });

    expect(flow.modelCount).toBe(2);
    expect(flow.totalAgents).toBe(2);
    expect(flow.totalOut).toBe(1000);
    // Opus main has 800 / 1000 = 80% of output tokens
    expect(flow.topModel?.label).toBe('Opus 4.6');
    expect(flow.topModel?.share).toBeCloseTo(0.8, 2);
    expect(flow.topAgent?.agentId).toBe(MAIN);
    expect(flow.topAgent?.share).toBeCloseTo(0.8, 2);
    // Collective tok/s equals sum of individual agents and sum of models
    const sumModels = flow.models.reduce((acc, m) => acc + m.tps, 0);
    const sumAgents = flow.agents.reduce((acc, a) => acc + a.tps, 0);
    expect(flow.collectiveTps).toBeCloseTo(sumModels, 5);
    expect(flow.collectiveTps).toBeCloseTo(sumAgents, 5);
    // Sankey links exist for both stages
    expect(flow.modelToAgent.length).toBe(2);
    expect(flow.agentToDest.length).toBe(2);
    // Per-agent 20-bin sparklines are populated
    expect(flow.topAgent?.spark).toHaveLength(20);
    expect(flow.topAgent?.spark.some((v) => v > 0)).toBe(true);

    // Token-kind destination mode shows Cache read as majority of total tokens (2400 of 3550)
    const kindFlow = computeTokenFlow([toView(s)], now, { metric: 'total', windowMs: 30_000, destMode: 'kind' });
    expect(kindFlow.topDest?.id).toBe('kind:cacheRead');
    expect(kindFlow.topDest?.share).toBeGreaterThan(0.6);
  });

  it('formats tok/s cleanly across scales', () => {
    expect(formatTps(0)).toBe('0 tok/s');
    expect(formatTps(0.02)).toBe('0 tok/s');
    expect(formatTps(4.25)).toBe('4.3 tok/s');
    expect(formatTps(87.4)).toBe('87 tok/s');
    expect(formatTps(1420)).toBe('1.4K tok/s');
    expect(formatTps(1420, true)).toBe('1.4K t/s');
  });
});
