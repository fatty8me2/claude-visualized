import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { AgentEvent, UsageNumbers } from '@core/events';
import { normalizeHook } from '@core/normalize';
import { MAIN, toView, type AgentStatus, type SessionSummary, type SessionView } from '@core/state';
import { OverviewEncoder, ViewEncoder, type OverviewMsg, type ViewMsg } from '@core/sync';
import { isRemoteId } from '@core/remote';
import { orderByIds, stabilizeLiveIds } from '@core/sessionGroups';
import { workCounts } from '@core/work';
import { procLive, procUpdate, type LiveSession } from '@core/liveSessions';
import { readLiveSessions } from './liveSessions';
import { claudeHomes } from './paths';
import { SessionIndexer, LIVE_MS } from './indexer';
import { SessionWatcher, type BacklogLoader } from './watcher';
import { OpenCodeSource, OpenCodeWatcher, type OpenCodeOptions } from './opencode';
import { KilnSource, KilnWatcher, type KilnOptions } from './kiln';
import { HarnessSource, HarnessWatcher } from './harness';
import { AgySource, AgyWatcher, type AgyOptions } from './agy';
import { loadBacklogInWorker } from './workerLoader';
import { claudeDeepLink } from './desktopSessions';

const POLL_MS = 600;
/** OpenCode has no hooks, so its storage is polled faster; an unchanged database costs one PRAGMA per poll */
const OC_POLL_MS = 250;
const OC_SCAN_MS = 400;

type Follower = SessionWatcher | OpenCodeWatcher | KilnWatcher | HarnessWatcher | AgyWatcher;
/** Kiln's agent harness: one MAX(seq) read per poll when nothing changed */
const HARNESS_POLL_MS = 500;
/** Kiln's events file is a small append-only log: one stat per poll when nothing changed */
const KILN_POLL_MS = 400;
const SCAN_MS = 2500;
const PUSH_MS = 200;
/** how often Claude Code's live-session registry (sessions/<pid>.json) is read */
const REGISTRY_MS = 2000;
const MAX_LIVE_WATCHERS = 12;
const OVERVIEW_MS = 500;
/** log lines kept per session in overview snapshots */
const OVERVIEW_LOG = 40;

export interface NotifyRequest {
  title: string;
  body: string;
  sessionId: string;
  /** 'attention' = a needs-you hook/transcript line (the inbox derives its own item); 'agent' = a subagent finished/failed */
  kind?: 'attention' | 'agent';
}

/**
 * Another computer's sessions (the peer link's viewer side, see main/peer/service.ts). Ids are namespaced (remote:<deviceId>:<id>).
 * Events: 'sessions', 'view' (id), 'overview'.
 */
export interface RemoteSource {
  summaries(): SessionSummary[];
  view(id: string): SessionView | null;
  overview(): SessionView[];
  setSelected(id: string | null): void;
  setOverviewWanted(on: boolean): void;
  on(event: 'sessions' | 'overview', fn: () => void): unknown;
  on(event: 'view', fn: (id: string) => void): unknown;
}

/**
 * Owns the session index and one SessionWatcher per followed session (the selected one plus
 * recently live ones, so the tray can show what's running everywhere).
 *
 * Events: 'sessions' (SessionSummary[]), 'state' (ViewMsg: a full SessionView or a delta, see core/sync.ts), 'notify' (NotifyRequest),
 * 'overview' (OverviewMsg for every live session, only while an overview is open)
 */
export interface SessionManagerOptions {
  /** follow this folder instead of ~/.claude/projects (an SSH remote's mirror, see main/ssh/service.ts) */
  projectsRoot?: string;
  /** a source for another component to read: no OpenCode, no desktop-app index, and it never selects a session by itself */
  passive?: boolean;
  /** an SSH remote's mirrored copy of Kiln's events file: its runs are shown in that remote's sessions */
  kilnFile?: string;
  /** how a session's backlog is first read (default: on a worker thread) */
  backlogLoader?: BacklogLoader;
}

export class SessionManager extends EventEmitter {
  private indexer: SessionIndexer;
  private passive: boolean;
  /** Kiln runs are followed: always for this computer, for an SSH remote when it has a kilnFile */
  private kilnOn: boolean;
  private loader: BacklogLoader;
  private watchers = new Map<string, Follower>();
  private oc = new OpenCodeSource();
  readonly kiln = new KilnSource();
  private kilnSummaries: SessionSummary[] = [];
  /** Kiln's agent harness (this computer only: an SSH remote's or a peer's database is not read) */
  readonly harness = new HarnessSource();
  private harnessSummaries: SessionSummary[] = [];
  /** Google Antigravity CLI (agy) conversations: Kiln's Gemini lead, or agy on its own (this computer only) */
  readonly agy = new AgySource();
  private agySummaries: SessionSummary[] = [];
  private claudeSummaries: SessionSummary[] = [];
  private ocSummaries: SessionSummary[] = [];
  private summaries: SessionSummary[] = [];
  /** stable order of currently live session ids (local + remote): newcomers append, ended sessions drop out */
  private liveOrder: string[] = [];
  private selectedId: string | null = null;
  private stateEnc = new ViewEncoder();
  private overviewEnc = new OverviewEncoder();
  private dirty = false;
  private overviewDirty = false;
  private ovViewers = 0;
  private remotes: RemoteSource[] = [];
  /** per-session change stamps (from one clock, so a value never repeats) and the overview's, for the peer link's sharer */
  private versions = new Map<string, number>();
  private clock = 0;
  private ovVersion = 0;
  /** sessions a peer viewer is subscribed to: kept followed like the selected one */
  private retained = new Map<string, number>();

  constructor(opts: SessionManagerOptions = {}) {
    super();
    this.passive = !!opts.passive;
    this.kilnOn = !this.passive || !!opts.kilnFile;
    if (opts.kilnFile) this.kiln.useFile(opts.kilnFile, true);
    this.loader = opts.backlogLoader ?? loadBacklogInWorker;
    this.indexer = new SessionIndexer(opts.projectsRoot, !this.passive);
    // Kiln's lead_sessions name the folder an agy conversation runs in (agy's transcript does not)
    this.agy.cwdOf = (id) => this.harness.agyRoot(id);
    if (this.passive) this.agy.setConfig({ enabled: false });
  }

  /** number of windows currently showing the all-sessions overview */
  get overviewViewers(): number {
    return this.ovViewers;
  }
  set overviewViewers(n: number) {
    this.ovViewers = n;
    for (const r of this.remotes) r.setOverviewWanted(n > 0);
  }

  /** Merge another computer's sessions into the list, the overview and the selection. */
  addRemote(r: RemoteSource) {
    this.remotes.push(r);
    r.on('sessions', () => this.emitSessions());
    r.on('view', (id: string) => {
      if (id === this.selectedId) this.markDirty();
    });
    r.on('overview', () => (this.overviewDirty = true));
    r.setOverviewWanted(this.ovViewers > 0);
  }

  private touch(id: string) {
    this.versions.set(id, ++this.clock);
    this.ovVersion++;
  }
  private timers: NodeJS.Timeout[] = [];
  private lastHookBySession = new Map<string, number>();
  followActive = true;
  notifyAttention = true;
  notifyAgentDone = false;

  start() {
    void this.scan();
    this.timers.push(setInterval(() => void this.scan(), SCAN_MS));
    this.timers.push(setInterval(() => void this.pollAll(false), POLL_MS));
    this.timers.push(setInterval(() => this.pollRegistry(), REGISTRY_MS));
    if (!this.passive) {
      this.timers.push(setInterval(() => void this.pollAll(true), OC_POLL_MS));
      this.timers.push(setInterval(() => this.scanOpenCode(), OC_SCAN_MS));
    }
    if (this.kilnOn) this.timers.push(setInterval(() => void this.pollKiln(), KILN_POLL_MS));
    if (!this.passive) this.timers.push(setInterval(() => this.pollHarness(), HARNESS_POLL_MS));
    this.timers.push(
      setInterval(() => {
        if (this.dirty) {
          this.dirty = false;
          this.emit('state', this.stateEnc.encode(this.currentView()) satisfies ViewMsg);
        }
      }, PUSH_MS),
    );
    this.timers.push(
      setInterval(() => {
        if (this.overviewDirty && this.overviewViewers > 0) {
          this.overviewDirty = false;
          this.emit('overview', this.overviewEnc.encode(this.overview()) satisfies OverviewMsg);
        }
      }, OVERVIEW_MS),
    );
  }

  /** Snapshots of every live session (log trimmed), in stable appearance order, including other computers' live sessions. */
  overview(): SessionView[] {
    const local = this.localOverview();
    const all = this.remotes.length ? [...local, ...this.remotes.flatMap((r) => r.overview())] : local;
    return orderByIds(all, this.liveOrder);
  }

  /** This machine's live sessions only (what the peer link shares). */
  localOverview(): SessionView[] {
    const out: SessionView[] = [];
    for (const s of this.summaries) {
      if (!s.live) continue;
      const w = this.watchers.get(s.id);
      if (!w || !w.primed) continue;
      const v = toView(w.state);
      v.log = [...v.log].sort((a, b) => a.ts - b.ts || a.seq - b.seq).slice(-OVERVIEW_LOG);
      out.push(v);
    }
    return orderByIds(out, this.liveOrder);
  }

  /** Snapshots of every watched session (full logs, shared with the watchers: treat as read-only). */
  watchedViews(): SessionView[] {
    const out: SessionView[] = [];
    for (const w of this.watchers.values()) if (w.primed) out.push(toView(w.state));
    return out;
  }

  /** Title for a session id from the index, else the live state. */
  titleOf(id: string): string | null {
    if (isRemoteId(id)) return this.remoteSummaries().find((s) => s.id === id)?.title ?? null;
    const w = this.watchers.get(id);
    return (w?.primed ? w.state.title : null) ?? this.summaries.find((s) => s.id === id)?.title ?? null;
  }

  /** Full view for a window that (re)loaded; the next push is a full view too, so every window resyncs. */
  snapshotState(): SessionView | null {
    this.stateEnc.reset();
    return this.currentView();
  }

  snapshotOverview(): SessionView[] {
    this.overviewEnc.reset();
    return this.overview();
  }

  markOverviewDirty() {
    this.overviewDirty = true;
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  get selected(): string | null {
    return this.selectedId;
  }

  /** claude:// link that opens this session in the desktop app */
  deepLink(id: string): string {
    return claudeDeepLink(id, this.indexer.desktop.byCliId.get(id));
  }

  /** This machine's sessions, then other computers' (namespaced, with a machine name); live sessions keep a stable order. */
  getSummaries(): SessionSummary[] {
    const all = this.remotes.length ? [...this.summaries, ...this.remoteSummaries()] : this.summaries;
    return this.orderSummaries(all);
  }

  private remoteSummaries(): SessionSummary[] {
    return this.remotes.flatMap((r) => r.summaries());
  }

  private remoteView(id: string): SessionView | null {
    for (const r of this.remotes) {
      const v = r.view(id);
      if (v) return v;
    }
    return null;
  }

  /** This machine's sessions only (what the peer link shares). */
  localSummaries(): SessionSummary[] {
    return this.orderSummaries(this.summaries);
  }

  private syncLiveOrder() {
    const liveIds: string[] = [];
    for (const s of this.summaries) if (s.live) liveIds.push(s.id);
    for (const s of this.remoteSummaries()) if (s.live) liveIds.push(s.id);
    this.liveOrder = stabilizeLiveIds(this.liveOrder, liveIds);
  }

  private orderSummaries(list: SessionSummary[]): SessionSummary[] {
    if (list.length <= 1 || this.liveOrder.length === 0) return list;
    const live: SessionSummary[] = [];
    const recent: SessionSummary[] = [];
    for (const s of list) (s.live ? live : recent).push(s);
    if (live.length <= 1) return list;
    return [...orderByIds(live, this.liveOrder), ...recent];
  }

  /** A local session's live view (the peer link's sharer streams these); null until loaded. */
  localView(id: string): SessionView | null {
    const w = this.watchers.get(id);
    return w && w.primed ? toView(w.state) : null;
  }

  /** Change stamp of a local session's view: differs whenever the view may have changed. */
  versionOf(id: string): number {
    return this.versions.get(id) ?? 0;
  }

  get overviewVersion(): number {
    return this.ovVersion;
  }

  /** Keep following a local session while a peer viewer is subscribed to it. */
  retain(id: string) {
    this.retained.set(id, (this.retained.get(id) ?? 0) + 1);
    const w = this.ensureWatcher(id);
    if (w)
      void w.poll().then(
        () => this.touch(id),
        () => {},
      );
  }

  release(id: string) {
    const n = (this.retained.get(id) ?? 0) - 1;
    if (n > 0) this.retained.set(id, n);
    else this.retained.delete(id);
  }

  currentView(): SessionView | null {
    if (!this.selectedId) return null;
    if (isRemoteId(this.selectedId)) return this.remoteView(this.selectedId);
    const w = this.watchers.get(this.selectedId);
    return w && w.primed ? toView(w.state) : null;
  }

  select(id: string | null, manual = true) {
    if (manual && this.followActive) {
      this.followActive = false;
      // the tray, notifications and the sidebar all select through here: keep the saved setting in step
      this.emit('follow', false);
    }
    this.selectedId = id;
    for (const r of this.remotes) r.setSelected(id && isRemoteId(id) ? id : null);
    if (id && !isRemoteId(id)) {
      const w = this.ensureWatcher(id);
      if (w) void w.poll().then(() => this.markDirty());
      else {
        // older than the newest sessions the index lists (e.g. a History search hit): find its file
        void this.indexer.locate(id).then((f) => {
          if (!f || this.selectedId !== id) return;
          void this.ensureWatcher(id, f)
            ?.poll()
            .then(() => this.markDirty());
        });
      }
    }
    this.markDirty();
    this.emit('selected', id);
  }

  setFollow(on: boolean) {
    if (this.followActive === on) {
      if (on) this.autoSelect();
      return;
    }
    this.followActive = on;
    this.emit('follow', on);
    if (on) this.autoSelect();
  }

  private markDirty() {
    this.dirty = true;
  }

  /** Settings: follow OpenCode sessions or not, and where its data lives ('' = auto-detect). */
  setOpenCode(o: OpenCodeOptions) {
    this.oc.setConfig(o);
    this.scanOpenCode();
  }

  /** Settings: show Kiln runs (local-model hand-offs) or not, and where its events file is ('' = Kiln's default). */
  setKiln(o: KilnOptions) {
    this.kiln.setConfig(o);
    this.resetKiln();
    // the same switch shows Kiln's agent harness (its workers, sub-agents and local Agent sessions)
    if (!this.passive) {
      this.harness.setConfig({ enabled: o.enabled });
      for (const [id, w] of [...this.watchers]) if (w instanceof HarnessWatcher) this.watchers.delete(id);
      this.pollHarness(true);
    }
  }

  /** Settings: show Google Antigravity (agy) sessions or not. */
  setAgy(o: AgyOptions) {
    if (this.passive) return;
    this.agy.setConfig(o);
    if (!o.enabled) for (const [id, w] of [...this.watchers]) if (w instanceof AgyWatcher) this.watchers.delete(id);
    void this.scan();
  }

  /** The lead sessions that can hand tasks to Kiln's harness: Claude Code and Antigravity. */
  private get leadSummaries(): SessionSummary[] {
    return this.agySummaries.length ? [...this.claudeSummaries, ...this.agySummaries] : this.claudeSummaries;
  }

  private pollHarness(rescan = false) {
    if (!this.harness.poll() && !rescan) return;
    const next = this.harness.scan(this.leadSummaries, this.followed);
    if (next === this.harnessSummaries) return;
    this.harnessSummaries = next;
    this.mergeSummaries();
    if (this.followActive) this.autoSelect();
    this.emitSessions();
    this.overviewDirty = true;
    this.ovVersion++;
  }

  /** An SSH remote's mirrored Kiln events file, or null to stop showing its runs. */
  useKilnFile(file: string | null) {
    if (!this.kilnOn) return;
    this.kiln.useFile(file, true);
    this.resetKiln();
  }

  private resetKiln() {
    for (const [id, w] of [...this.watchers]) if (w instanceof KilnWatcher) this.watchers.delete(id);
    this.scanKiln();
  }

  private async pollKiln() {
    if (!(await this.kiln.poll())) return;
    this.scanKiln();
  }

  /** a lead session (Claude Code, or Antigravity for the harness) this manager follows and has read (so it would have claimed its runs) */
  private followed = (id: string): boolean => {
    const w = this.watchers.get(id);
    return !!w && w.primed && (w instanceof SessionWatcher || w instanceof AgyWatcher);
  };

  private scanKiln() {
    const next = this.kiln.scan(this.claudeSummaries, this.followed);
    if (next === this.kilnSummaries) return;
    this.kilnSummaries = next;
    this.mergeSummaries();
    if (this.followActive) this.autoSelect();
    this.emitSessions();
    this.overviewDirty = true;
    this.ovVersion++;
  }

  get openCodeDir(): string | null {
    return this.oc.dir;
  }

  private mergeSummaries() {
    this.summaries = [...this.claudeSummaries, ...this.agySummaries, ...this.ocSummaries, ...this.kilnSummaries, ...this.harnessSummaries].sort(
      (a, b) => b.mtime - a.mtime || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  }

  private scanOpenCode() {
    const next = this.oc.scan();
    if (next === this.ocSummaries) return;
    this.ocSummaries = next;
    this.mergeSummaries();
    if (this.followActive) this.autoSelect();
    this.emitSessions();
    this.overviewDirty = true;
    this.ovVersion++;
  }

  private ensureWatcher(id: string, file?: string): Follower | null {
    let w = this.watchers.get(id);
    if (w) return w;
    const f = file ?? this.summaries.find((s) => s.id === id)?.file;
    if (!f || isRemoteId(id)) return null;
    w = f.startsWith('opencode:')
      ? this.oc.watcher(id)
      : f.startsWith('kiln:')
        ? this.kiln.watcher(id)
        : f.startsWith('kiln-harness:')
          ? this.harness.watcher(id, f)
          : AgySource.isFile(f)
            ? this.agy.watcher(id, f)
            : new SessionWatcher(id, f, this.loader);
    this.watchers.set(id, w);
    return w;
  }

  private async scan() {
    try {
      this.claudeSummaries = await this.indexer.scan();
      if (!this.passive) this.agySummaries = await this.agy.scan();
      if (this.kilnOn) this.kilnSummaries = this.kiln.scan(this.claudeSummaries, this.followed);
      if (!this.passive) this.harnessSummaries = this.harness.scan(this.leadSummaries, this.followed);
      this.mergeSummaries();
    } catch (e) {
      console.error('scan failed', e);
      return;
    }
    // follow recently live sessions; drop watchers that are neither live nor selected
    const live = this.summaries.filter((s) => s.live).slice(0, MAX_LIVE_WATCHERS);
    for (const s of live) this.ensureWatcher(s.id, s.file);
    const keep = new Set([...live.map((s) => s.id), this.selectedId, ...this.recentHookSessions(), ...this.retained.keys()]);
    for (const id of [...this.watchers.keys()]) if (!keep.has(id)) this.watchers.delete(id);
    if (this.passive) {
      /* whoever reads this source decides what is selected */
    } else if (this.followActive) this.autoSelect();
    // not following (e.g. after a restart): still show something rather than an empty page
    else if (!this.selectedId && this.summaries[0]) this.select(this.summaries[0].id, false);
    this.emitSessions();
    this.overviewDirty = true;
    this.ovVersion++;
  }

  /** Claude Code's live-session registry as of the last poll: whether each session's process is alive, and busy or idle. */
  private registry = new Map<string, LiveSession>();
  private registrySig = '';

  private pollRegistry() {
    try {
      this.registry = readLiveSessions(claudeHomes());
    } catch (e) {
      console.error('live session registry failed', e);
      return;
    }
    let changed = false;
    for (const w of this.watchers.values()) {
      if (!w.primed) continue;
      const rec = this.registry.get(w.sessionId);
      const upd = procUpdate(w.state.proc, rec);
      if (!upd) continue;
      const ts = upd.alive ? Math.max(rec?.statusUpdatedAt ?? 0, Date.now()) : Date.now();
      w.ingest([{ ts, src: 'transcript', ref: { sessionId: w.sessionId, agentId: null }, k: 'proc', ...upd }]);
      this.touch(w.sessionId);
      if (w.sessionId === this.selectedId) this.markDirty();
      this.overviewDirty = true;
      changed = true;
    }
    const sig = [...this.registry.values()]
      .map((r) => `${r.sessionId}:${r.alive}:${r.status}`)
      .sort()
      .join('|');
    if (sig !== this.registrySig) {
      this.registrySig = sig;
      changed = true;
    }
    if (changed) {
      this.emitSessions();
      this.emit('changed');
    }
  }

  private recentHookSessions(): string[] {
    const now = Date.now();
    return [...this.lastHookBySession.entries()].filter(([, t]) => now - t < LIVE_MS).map(([id]) => id);
  }

  private emitSessions() {
    for (const s of this.summaries) {
      const w = this.watchers.get(s.id);
      if (w && w.primed) {
        const agents = Object.values(w.state.agents);
        s.running = agents.filter((a) => a.id !== MAIN && a.status === 'running').length;
        s.working = workCounts(w.state.agents, Date.now(), w.state.proc?.status).working;
        s.mode = w.state.mode;
        s.waiting = w.state.agents[MAIN]?.status === 'waiting';
        if (w.state.title && w.state.titleKind !== 'prompt') s.title = w.state.title;
        // transcript timestamps only: file mtimes move when the desktop app rewrites old transcripts
        const act = w.state.lastActivity ?? 0;
        if (act > s.mtime) s.mtime = act;
        const main = w.state.agents[MAIN];
        // a long tool call writes nothing until it returns, but the session is still working
        const busy =
          !!main?.currentTool ||
          main?.status === 'waiting' ||
          agents.some((a) => a.status === 'running' && a.currentTool && Date.now() - a.lastActivity < 30 * 60_000);
        s.live = !w.state.ended && (Date.now() - s.mtime < LIVE_MS || (busy && Date.now() - s.mtime < 60 * 60_000));
      }
      // Claude Code's own registry beats the timestamp guess; sessions it never listed keep the heuristic
      const proc = w?.primed ? w.state.proc : null;
      const rec = this.registry.get(s.id);
      const alive = proc ? proc.alive : rec?.alive;
      if (alive !== undefined) {
        const status = alive ? (proc?.status ?? rec?.status) : undefined;
        s.live = alive && procLive(status, Math.max(s.mtime, rec?.statusUpdatedAt ?? 0), Date.now(), LIVE_MS);
        s.procStatus = s.live ? status : undefined;
      } else s.procStatus = undefined;
    }
    this.syncLiveOrder();
    this.emit('sessions', this.getSummaries());
  }

  private autoSelect() {
    const best = this.summaries.filter((s) => s.live).sort((a, b) => b.mtime - a.mtime)[0];
    if (!best) {
      if (!this.selectedId && this.summaries[0]) this.select(this.summaries[0].id, false);
      return;
    }
    if (best.id === this.selectedId) return;
    const cur = this.summaries.find((s) => s.id === this.selectedId);
    // avoid flapping between two busy sessions
    if (cur && cur.live && best.mtime - cur.mtime < 5000) return;
    this.select(best.id, false);
  }

  private async pollAll(openCode: boolean) {
    let sessionsChanged = false;
    for (const w of [...this.watchers.values()]) {
      if ((w instanceof OpenCodeWatcher || w instanceof KilnWatcher || w instanceof HarnessWatcher) !== openCode) continue;
      const wasPrimed = w.primed;
      let changed = false;
      try {
        changed = await w.poll();
        // the local-model runs this session handed to Kiln, as child agents
        if (w instanceof SessionWatcher && this.kilnOn && this.kiln.link(w)) changed = true;
        // the local workers (Qwen, Inkling, ...) and their sub-agents, this session handed to Kiln's agent harness (a Claude Code or an Antigravity lead)
        if ((w instanceof SessionWatcher || w instanceof AgyWatcher) && !this.passive && this.harness.link(w)) changed = true;
      } catch (e) {
        console.error('poll failed', w.sessionId, e);
        continue;
      }
      this.notifyTransitions(w, wasPrimed);
      const q = w.state.quota;
      if (q && q.ts > (this.quotaSeen.get(w.sessionId) ?? 0)) {
        this.quotaSeen.set(w.sessionId, q.ts);
        this.emit('quota', q);
      }
      if (!changed && wasPrimed) continue;
      sessionsChanged = true;
      this.touch(w.sessionId);
      if (w.sessionId === this.selectedId) this.markDirty();
      this.overviewDirty = true;
    }
    if (sessionsChanged) {
      this.emitSessions();
      this.emit('changed');
    }
  }

  /** last seen agent statuses per session, to detect transitions from any source */
  private prevStatus = new Map<string, Map<string, AgentStatus>>();
  private quotaSeen = new Map<string, number>();

  /** latest model per session+agent, to attribute a usage event (the model event precedes it on the same transcript line) */
  private modelOf = new Map<string, string>();

  /** Token usage of freshly appended transcript lines (never the startup backlog), for the live usage estimate. */
  private emitTokens(sessionId: string, events: readonly AgentEvent[]) {
    const out: { msgId: string; model: string | null; usage: UsageNumbers; ts: number }[] = [];
    for (const e of events) {
      const key = `${sessionId}:${e.ref.agentId ?? ''}`;
      if (e.k === 'model') this.modelOf.set(key, e.model);
      else if (e.k === 'usage') out.push({ msgId: e.msgId, model: this.modelOf.get(key) ?? null, usage: e.usage, ts: e.ts });
    }
    if (out.length) this.emit('tokens', out);
  }

  private notifyTransitions(w: Follower, wasPrimed: boolean) {
    const before = this.prevStatus.get(w.sessionId);
    const now = new Map<string, AgentStatus>();
    for (const a of Object.values(w.state.agents)) now.set(a.id, a.status);
    this.prevStatus.set(w.sessionId, now);
    const recent = w.drainRecent();
    // the 5-hour / weekly meters are Claude's: Gemini tokens bill Google's quota
    if (!(w instanceof AgyWatcher)) this.emitTokens(w.sessionId, recent);
    if (!wasPrimed || !before) return;
    const title = w.state.title ?? 'Claude session';
    for (const e of recent) {
      if (e.k === 'attention' && e.kind !== 'error' && this.notifyAttention && Date.now() - e.ts < 60_000) {
        this.emit('notify', { title: `Needs you · ${title}`, body: e.detail, sessionId: w.sessionId, kind: 'attention' } satisfies NotifyRequest);
      }
    }
    if (!this.notifyAgentDone) return;
    for (const a of Object.values(w.state.agents)) {
      if (a.id === MAIN) continue;
      const was = before.get(a.id);
      if (was === 'running' && (a.status === 'done' || a.status === 'error')) {
        this.emit('notify', {
          title: `${a.agentType} ${a.status === 'done' ? 'finished' : 'failed'}`,
          body: a.description || title,
          sessionId: w.sessionId,
          kind: 'agent',
        } satisfies NotifyRequest);
      }
    }
  }

  /** Called by the hook server for every POSTed hook payload. */
  ingestHook(payload: Record<string, unknown>) {
    const sessionId = typeof payload.session_id === 'string' ? payload.session_id : null;
    if (!sessionId) return;
    this.lastHookBySession.set(sessionId, Date.now());
    let w = this.watchers.get(sessionId);
    if (!w) {
      const tp = typeof payload.transcript_path === 'string' ? payload.transcript_path : null;
      if (tp && path.basename(tp, '.jsonl') === sessionId && fs.existsSync(tp)) w = this.ensureWatcher(sessionId, tp) ?? undefined;
      if (!w) return;
    }
    // hooks for an unprimed watcher would be applied before the backlog; the transcript will carry them
    if (!w.primed) return;
    w.ingest(normalizeHook(payload, Date.now()));
    this.touch(sessionId);
    if (sessionId === this.selectedId) this.markDirty();
    this.overviewDirty = true;
    this.emit('changed');
    if (this.followActive && sessionId !== this.selectedId) {
      void this.scan();
    }
  }

  /** Full sorted event list for replay of any session. */
  async replayEvents(id: string) {
    const f = this.summaries.find((s) => s.id === id)?.file ?? this.watchers.get(id)?.mainFile ?? (await this.indexer.locate(id));
    if (!f) return [];
    if (f.startsWith('opencode:')) return this.oc.watcher(id).collectAllEvents();
    if (f.startsWith('kiln:')) return this.kiln.watcher(id).collectAllEvents();
    if (f.startsWith('kiln-harness:')) return this.harness.watcher(id, f).collectAllEvents();
    if (AgySource.isFile(f)) {
      const events = await this.agy.watcher(id, f).collectAllEvents();
      return this.passive ? events : this.harness.withTasks(events, id);
    }
    const events = await new SessionWatcher(id, f, this.loader).collectAllEvents();
    const withKiln = this.kilnOn ? this.kiln.withRuns(events, id) : events;
    return this.passive ? withKiln : this.harness.withTasks(withKiln, id);
  }
}
