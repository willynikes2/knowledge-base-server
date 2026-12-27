import { describe, it } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// cdc-cfjx: the member KB as the members' server runs it: the real process, its own data dir, words only. No language
// model is loaded or fetched unless KB_META_EMBED=1, so the image needs none and nothing leaves the machine.
const KEY = 'k'.repeat(32);

describe('meta KB process', () => {
  it('keeps and finds a member\'s line by its words and loads no model', async () => {
    const port = 39000 + (process.pid % 900);
    const dir = mkdtempSync(join(tmpdir(), 'meta-kb-'));
    const env = { PATH: process.env.PATH, KB_META_ENABLED: '1', KB_DIR: dir, KB_META_KEY: KEY,
      KB_META_PORT: String(port), HF_HUB_OFFLINE: '1' };
    const child = spawn(process.execPath, ['bin/meta-kb.js'], { env, stdio: 'ignore' });
    const call = (method, path, body) => fetch(`http://127.0.0.1:${port}${path}`, { method, body: body && JSON.stringify(body),
      headers: { Authorization: `Bearer ${KEY}`, 'X-CDC-Segment': 'member-a', 'Content-Type': 'application/json' } });
    try {
      for (let i = 0; ; i++) {
        try { await call('GET', '/v1/list'); break; } catch (e) { if (i > 100) throw e; await new Promise((r) => setTimeout(r, 50)); }
      }
      const put = await call('POST', '/v1/ingest', { title: 'Arrival', content: 'watched', doc_type: 'watched', source: 'plays', ref: '1', actor: 'system' });
      assert.strictEqual(put.status, 201);
      assert.strictEqual((await (await call('GET', '/v1/search?q=arrival')).json()).results.length, 1);
      const byMeaning = await call('GET', '/v1/search?q=arrival&mode=semantic');
      assert.strictEqual(byMeaning.status, 200);
      assert.deepStrictEqual((await byMeaning.json()).results, []);

      // Taken out means gone from the files on disk, not only from the answers: one line, then the whole part.
      const onDisk = (word) => readdirSync(dir, { withFileTypes: true }).some((f) => f.isFile() && readFileSync(join(dir, f.name)).includes(word));
      const line = (word) => call('POST', '/v1/ingest', { title: `${word} title`, content: `${word} content`, doc_type: 'watched', source: 'cdc', ref: word, actor: 'system' });
      const one = (await (await line('qqxzephyr')).json()).id;
      await line('jjvmarmot');
      assert.ok(onDisk('qqxzephyr') && onDisk('jjvmarmot'));
      assert.strictEqual((await call('DELETE', `/v1/doc/${one}`)).status, 200);
      assert.strictEqual(onDisk('qqxzephyr'), false, 'a removed line is still in the files');
      assert.strictEqual((await call('DELETE', '/v1/segment')).status, 200);
      assert.strictEqual(onDisk('jjvmarmot'), false, 'an erased part is still in the files');
    } finally {
      child.kill();
    }
  });
});
