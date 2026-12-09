import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeHomes } from '../../src/main/paths';

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cvis-paths-'));
  fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(home, '.kiln', 'claude-accounts', 'a', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(home, '.kiln', 'claude-accounts', 'b'), { recursive: true });
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const a = () => path.join(home, '.kiln', 'claude-accounts', 'a');

describe('claudeHomes', () => {
  it('lists the primary home and Kiln accounts that have projects', () => {
    expect(claudeHomes({}, home)).toEqual([path.join(home, '.claude'), a()]);
  });

  it('is isolated by CLAUDE_VIS_HOME', () => {
    expect(claudeHomes({ CLAUDE_VIS_HOME: '/x/vis' }, home)).toEqual(['/x/vis']);
  });

  it('puts CLAUDE_CONFIG_DIR first, then ~/.claude, and dedupes an account', () => {
    expect(claudeHomes({ CLAUDE_CONFIG_DIR: a() }, home)).toEqual([a(), path.join(home, '.claude')]);
  });
});
