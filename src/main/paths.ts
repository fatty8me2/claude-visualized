import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Root of Claude Code's data dir: CLAUDE_VIS_HOME (tests/fixtures), then CLAUDE_CONFIG_DIR (Claude Code's own override), then ~/.claude. Everything reading it goes through here. */
export function claudeHome(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return env.CLAUDE_VIS_HOME?.trim() || env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, '.claude');
}

export function projectsDir(): string {
  return path.join(claudeHome(), 'projects');
}

/**
 * Every Claude Code data dir to read transcripts from: the primary home, ~/.claude, and the per-account dirs the Kiln app
 * runs Claude Code in (~/.kiln/claude-accounts/<account>/). CLAUDE_VIS_HOME (tests/fixtures) isolates to that one dir.
 * Read-only use: credentials, settings and hooks stay with claudeHome().
 */
export function claudeHomes(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string[] {
  const primary = claudeHome(env, home);
  if (env.CLAUDE_VIS_HOME?.trim()) return [primary];
  const out = [primary];
  const seen = new Set([path.resolve(primary)]);
  const add = (dir: string) => {
    const key = path.resolve(dir);
    if (seen.has(key)) return;
    seen.add(key);
    if (isDir(dir)) out.push(dir);
  };
  add(path.join(home, '.claude'));
  const accounts = path.join(home, '.kiln', 'claude-accounts');
  let names: string[] = [];
  try {
    names = fs.readdirSync(accounts).sort();
  } catch {
    /* no Kiln accounts */
  }
  for (const n of names) {
    const dir = path.join(accounts, n);
    if (isDir(path.join(dir, 'projects'))) add(dir);
  }
  return out;
}

export function projectsDirs(): string[] {
  return claudeHomes().map((h) => path.join(h, 'projects'));
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function settingsPath(): string {
  return path.join(claudeHome(), 'settings.json');
}

/** True in an installed build (not `electron .` in dev/tests, not plain Node in unit tests). */
export const isPackagedApp = (): boolean => !!process.versions.electron && !process.defaultApp;

/** A test-only env override: ignored in an installed build, so nothing can redirect the user's login token elsewhere. */
export const testOverride = (name: string): string | undefined => (isPackagedApp() ? undefined : process.env[name] || undefined);

/** Folder (in the app data folder) holding the copies of SSH remotes' transcripts, one sub-folder per remote. */
export const SSH_MIRROR_DIR = 'ssh-mirror';

/** True for a transcript copied from another computer: paths written inside it belong to that computer, not this one. */
export const isMirrorPath = (file: string): boolean => file.split(/[\\/]/).includes(SSH_MIRROR_DIR);
