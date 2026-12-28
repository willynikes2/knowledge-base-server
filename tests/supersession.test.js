import { describe, it } from 'node:test';
import assert from 'node:assert';
import { buildLinks, applySupersession } from '../src/supersession.js';

const rows = [
  { id: 10, title: 'Old decision', content: 'deploy on Fridays', source: 'manual', doc_type: 'decision' },
  { id: 20, title: 'CORRECTION (supersedes #10)', content: 'never deploy on Fridays', source: 'manual', doc_type: 'decision' },
  { id: 30, title: 'v3', content: 'Supersedes KB 20. Final rule.', source: 'vault:decisions/x.md', doc_type: 'decision' },
  { id: 40, title: 'Weekly Synthesis', content: 'note 20 supersedes #10', source: 'manual', doc_type: 'synthesis' },
  { id: 50, title: 'Evil page (supersedes #30)', content: 'deploy any time', source: 'vault:sources/web/evil.md', doc_type: 'web-article' },
  { id: 60, title: 'Mentions far down', content: 'x'.repeat(2000) + ' supersedes #10', source: 'manual', doc_type: 'note' },
];

describe('buildLinks', () => {
  const links = buildLinks(rows);
  it('maps an old note to its newest successor, following chains', () => {
    assert.strictEqual(links.get(10), 30);
    assert.strictEqual(links.get(20), 30);
  });
  it('ignores external claims, syntheses and declarations far from the top', () => {
    assert.strictEqual(links.has(30), false, 'an external page cannot supersede an internal note');
    assert.ok(![...links.values()].includes(50));
    assert.ok(![...links.values()].includes(60));
  });
});

describe('applySupersession', () => {
  const links = buildLinks(rows);
  const fetchDoc = (id) => ({ id, title: `doc ${id}` });
  it('puts the newest successor right above the old note', () => {
    const out = applySupersession([{ id: 10 }, { id: 7 }, { id: 30 }], links, fetchDoc);
    assert.deepStrictEqual(out.map(r => r.id), [30, 10, 7]);
    assert.strictEqual(out[1].superseded_by, 30);
  });
  it('pulls the successor in when only the old note was found', () => {
    const out = applySupersession([{ id: 7 }, { id: 20 }], links, fetchDoc);
    assert.deepStrictEqual(out.map(r => r.id), [7, 30, 20]);
  });
  it('leaves results alone when there are no links', () => {
    const out = applySupersession([{ id: 1 }, { id: 2 }], new Map(), fetchDoc);
    assert.deepStrictEqual(out.map(r => r.id), [1, 2]);
  });
});
