import { describe, it } from 'node:test';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { homedir } from 'node:os';

// cdc-cfjx (a): the member KB runs as its own instance, so its data directory must be settable. Unset = exactly as before.
const run = (env) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
  "import * as p from './src/paths.js'; console.log(JSON.stringify({dir: p.KB_DIR, db: p.DB_PATH, env: p.ENV_PATH}))"],
  { cwd: new URL('..', import.meta.url).pathname, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } }).toString());

describe('KB_DIR', () => {
  it('defaults to ~/.knowledge-base when unset', () => {
    assert.strictEqual(run({}).dir, join(homedir(), '.knowledge-base'));
  });
  it('uses the KB_DIR environment variable for the data dir, db and env file', () => {
    const got = run({ KB_DIR: '/mnt/HC_Volume_105092916/tmp/w7-kbseg-data' });
    assert.deepStrictEqual(got, { dir: '/mnt/HC_Volume_105092916/tmp/w7-kbseg-data', db: '/mnt/HC_Volume_105092916/tmp/w7-kbseg-data/kb.db',
      env: '/mnt/HC_Volume_105092916/tmp/w7-kbseg-data/.env' });
  });
  it('refuses a relative KB_DIR (it would depend on where the process started)', () => {
    assert.throws(() => run({ KB_DIR: 'relative/dir' }));
  });
});
