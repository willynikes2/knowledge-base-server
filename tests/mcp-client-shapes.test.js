import { describe, it } from 'node:test';
import assert from 'node:assert';
import { z } from 'zod';
import { getHttpToolDefinitions } from '../src/tools.js';

// ChatGPT's connector sends numbers as strings ("4350") and null for optional fields it leaves unset.
// The SDK validates arguments against these schemas before any handler runs, so a strict schema turns
// those calls into validation errors (seen in ChatGPT as an empty {} result for kb_read, 2026-10-25).
const tools = Object.fromEntries(getHttpToolDefinitions().map(t => [t.name, t]));
const parse = (name, args) => z.object(tools[name].schema).safeParse(args);

describe('HTTP MCP tools accept the argument shapes remote clients send', () => {
  it('kb_read takes a numeric string id and a null reveal_sensitive', () => {
    const r = parse('kb_read', { id: '4350', reveal_sensitive: null });
    assert.ok(r.success, JSON.stringify(r.error?.issues));
    assert.strictEqual(r.data.id, 4350);
    assert.ok(!r.data.reveal_sensitive, 'null must mean "not set", never reveal');
  });

  it('kb_read still refuses a non-numeric id', () => {
    assert.ok(!parse('kb_read', { id: 'abc' }).success);
  });

  it('search tools take a string or null limit and null filters', () => {
    for (const name of ['kb_search', 'kb_search_smart', 'kb_search_code', 'kb_context']) {
      const r = parse(name, { query: 'hybrid search', limit: '5', project: null, type: null });
      assert.ok(r.success, `${name}: ${JSON.stringify(r.error?.issues)}`);
      const n = parse(name, { query: 'hybrid search', limit: null });
      assert.ok(n.success, `${name} null limit: ${JSON.stringify(n.error?.issues)}`);
    }
  });

  it('kb_search_code is advertised over HTTP', () => {
    assert.ok(tools.kb_search_code, 'kb_search_code missing from getHttpToolDefinitions');
  });
});
