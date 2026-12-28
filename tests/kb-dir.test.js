import { describe, it } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';

// cdc-cfjx (a): a second instance (the CutDaCord meta KB) needs its own data dir. KB_DIR env sets it;
// unset, everything stays at ~/.knowledge-base exactly as before.
const paths = resolve(import.meta.dirname, '../src/paths.js');
const probe = `import('${paths}').then(m => console.log(JSON.stringify({KB_DIR:m.KB_DIR,DB_PATH:m.DB_PATH,ENV_PATH:m.ENV_PATH,FILES_DIR:m.FILES_DIR})))`;
const run = (env, cwd = tmpdir()) => JSON.parse(spawnSync(process.execPath, ['-e', probe], { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, encoding: 'utf8' }).stdout);

describe('KB_DIR', () => {
  it('unset: the default ~/.knowledge-base, same files as before', () => {
    const p = run({});
    assert.strictEqual(p.KB_DIR, join(homedir(), '.knowledge-base'));
    assert.strictEqual(p.DB_PATH, join(homedir(), '.knowledge-base', 'kb.db'));
  });

  it('set: every path moves under it and the dir is created', () => {
    const d = join(mkdtempSync(join(tmpdir(), 'kbdir-')), 'meta');
    const p = run({ KB_DIR: d });
    assert.strictEqual(p.KB_DIR, d);
    assert.strictEqual(p.DB_PATH, join(d, 'kb.db'));
    assert.strictEqual(p.ENV_PATH, join(d, '.env'));
    assert.ok(existsSync(p.FILES_DIR));
    assert.ok(p.FILES_DIR.startsWith(d));
  });

  it('a relative KB_DIR is made absolute', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'kbrel-')));
    const p = run({ KB_DIR: 'rel-meta' }, cwd);
    assert.strictEqual(p.KB_DIR, join(cwd, 'rel-meta'));
  });
});
