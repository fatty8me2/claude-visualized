/** Claude Code live-session registry: one file per running process at <home>/sessions/<pid>.json. */

import type { SessionState } from './state';
export interface LiveSessionRec {
  pid: number;
  sessionId: string;
  status: string;
  updatedAt: number;
  statusUpdatedAt: number;
  cwd: string | null;
  kind: string | null;
  entrypoint: string | null;
}

export interface LiveSession extends LiveSessionRec {
  alive: boolean;
}

/** Parses a raw JSON object from a sessions/<pid>.json file.
 *  Returns null unless pid is a positive integer and sessionId a non-empty string.
 *  Numbers default to 0, strings to null (empty status → 'unknown'). */
export function parseSessionRecord(json: unknown): LiveSessionRec | null {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return null;
  const obj = json as Record<string, unknown>;

  const pid = obj.pid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;

  const sessionId = obj.sessionId;
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null;

  const status = typeof obj.status === 'string' && obj.status !== '' ? obj.status : 'unknown';
  const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0;
  const statusUpdatedAt = typeof obj.statusUpdatedAt === 'number' && Number.isFinite(obj.statusUpdatedAt) ? obj.statusUpdatedAt : 0;
  const cwd = typeof obj.cwd === 'string' ? obj.cwd : null;
  const kind = typeof obj.kind === 'string' ? obj.kind : null;
  const entrypoint = typeof obj.entrypoint === 'string' ? obj.entrypoint : null;

  return { pid, sessionId, status, updatedAt, statusUpdatedAt, cwd, kind, entrypoint };
}

/** Several processes can claim one sessionId (resume): keep the alive one, then the newest updatedAt. */
export function pickLive(recs: LiveSession[]): Map<string, LiveSession> {
  const map = new Map<string, LiveSession>();
  for (const rec of recs) {
    const existing = map.get(rec.sessionId);
    if (!existing) {
      map.set(rec.sessionId, rec);
    } else if (rec.alive && !existing.alive) {
      map.set(rec.sessionId, rec);
    } else if (rec.alive === existing.alive && rec.updatedAt > existing.updatedAt) {
      map.set(rec.sessionId, rec);
    }
  }
  return map;
}

/**
 * What to tell a session's reducer about its registry record, or null when nothing changed.
 * A session never seen in the registry stays null (the desktop app and older Claude Code keep the timestamp heuristics);
 * one that was alive and whose record vanished has exited.
 */
export function procUpdate(prev: SessionState['proc'], rec: LiveSession | undefined): { alive: boolean; status: string } | null {
  if (!rec) return prev?.alive ? { alive: false, status: 'exited' } : null;
  const status = rec.alive ? rec.status : 'exited';
  if (prev && prev.alive === rec.alive && prev.status === status) return null;
  return { alive: rec.alive, status };
}

/**
 * Whether a session whose process is alive counts as live. An open terminal that has sat idle
 * longer than liveMs (last activity or last status change) is just a forgotten tab, not a live session.
 */
export function procLive(status: string | undefined, lastActive: number, now: number, liveMs: number): boolean {
  return status !== 'idle' || now - lastActive < liveMs;
}
