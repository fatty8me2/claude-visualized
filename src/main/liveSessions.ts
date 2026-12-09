/** Reads Claude Code's live-session registry files (sessions/<pid>.json) from disk. */

import fs from 'node:fs';
import path from 'node:path';
import { parseSessionRecord, pickLive, type LiveSession } from '@core/liveSessions';

/** Returns true if a process with the given pid exists.
 *  process.kill(pid, 0) succeeds → alive; EPERM → alive but not ours; anything else → dead. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const SESSION_FILE = /^\d+\.json$/;

/** Reads sessions/<pid>.json files from each home directory, parses them, checks liveness, and returns a deduplicated map keyed by sessionId. */
export function readLiveSessions(homes: string[], isAlive: (pid: number) => boolean = pidAlive): Map<string, LiveSession> {
  const all: LiveSession[] = [];
  for (const home of homes) {
    const dir = path.join(home, 'sessions');
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!SESSION_FILE.test(name)) continue;
      let raw: string;
      try {
        raw = fs.readFileSync(path.join(dir, name), 'utf-8');
      } catch {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      const rec = parseSessionRecord(parsed);
      if (!rec) continue;
      all.push({ ...rec, alive: isAlive(rec.pid) });
    }
  }
  return pickLive(all);
}
