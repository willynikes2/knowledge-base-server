// Pre-registered downstream eval v2 (tasks/todo.md step 9, owner go 2026-10-25): does the search gain reach a small model?
// One model (qwen3-coder, Venice fp8 pin, as in the harness-lift runs), two tools. Only kb_search differs between arms:
// OLD = today's-before-upgrade FTS (grid arm A0), NEW = the shipped pipeline (RRF + MiniLM rerank + trust P2 + supersession).
// Privacy (owner 2026-10-25): every note text that leaves this machine goes through the sensitive-note lock first.
// Binary per run, code-checked: gold note in the model's search results; answer contains every frozen key fact.
//
// node eval/retrieval/downstream-eval.mjs <pilot-dir> [--reps 3] [--max-runs N] [--budget 8] [--out downstream_runs.jsonl]
import Database from 'better-sqlite3';
import { createHash } from 'crypto';
import { appendFileSync, existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { setDbForTesting, searchDocuments } from '../../src/db.js';
import { hybridSearch } from '../../src/embeddings/search.js';
import { redactResult, withholdBody } from '../../src/sensitivity.js';

const argv = process.argv.slice(2);
const pilot = argv[0] || '/mnt/media-vol/kb-retrieval-pilot';
const opt = (name, dflt) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : dflt);
const REPS = Number(opt('reps', 3));
const MAX_RUNS = Number(opt('max-runs', Infinity));
const BUDGET = Number(opt('budget', 8));
const OUT = join(pilot, opt('out', 'downstream_runs.jsonl'));
const MAX_TURNS = 6;
const MODEL = 'qwen/qwen3-coder';
const KEY = process.env.OPENROUTER_API_KEY
  || readFileSync('/home/shawn/presient-harness-pack/.env', 'utf8').match(/^OPENROUTER_API_KEY=["']?([^"'\n]+)/m)?.[1];
if (!KEY) throw new Error('OPENROUTER_API_KEY missing');

const P = (f) => join(pilot, f);
const db = new Database(P('kb_eval.db'), { readonly: true });
setDbForTesting(db);
const getDoc = (id) => db.prepare('SELECT id, title, content, tags, source, doc_type FROM documents WHERE id = ?').get(id);

const factsRaw = readFileSync(P('downstream_keyfacts.json'), 'utf8');
const factsHash = createHash('sha256').update(factsRaw).digest('hex').slice(0, 16);
const facts = Object.fromEntries(JSON.parse(factsRaw).filter((f) => !f.exclude).map((f) => [f.qid, f.facts]));
const questions = JSON.parse(readFileSync(P('downstream_questions.json'), 'utf8')).filter((q) => facts[q.qid]);

const clean = (s) => String(s || '').replace(/<\/?mark>/g, '').replace(/\s+/g, ' ').trim().slice(0, 300);

function searchOld(query) {
  return searchDocuments(query, 5).map((r) => redactResult(r, getDoc(r.id)));
}
async function searchNew(query) {
  return hybridSearch(query, { limit: 5 }); // redacts sensitive rows itself
}
async function kbSearch(arm, query) {
  const rows = arm === 'old' ? searchOld(query) : await searchNew(query);
  return rows.map((r) => ({ id: r.id, title: r.title, snippet: clean(r.snippet || r.chunk_preview) }));
}
function kbRead(id) {
  const doc = withholdBody(getDoc(Number(id)));
  if (!doc) return { error: `no note ${id}` };
  return { id: doc.id, title: doc.title, content: String(doc.content || '').slice(0, 4000) };
}

const TOOLS = [
  { type: 'function', function: { name: 'kb_search', description: 'Search the knowledge base. Returns up to 5 notes (id, title, snippet).', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } },
  { type: 'function', function: { name: 'kb_read', description: 'Read one knowledge-base note by id.', parameters: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] } } },
];
const SYSTEM = 'You answer questions about the owner\'s projects using the knowledge-base tools. Search, read the most relevant note, then answer concisely with the specific details from the note (names, commands, values, numbers). If you cannot find it, say so.'
  // v3 (tasks/todo.md step 9): the one harness change under test.
  + (argv.includes('--read-rule') ? ' Before answering, always call kb_read on the most relevant search result and answer from the full note.' : '');

class CreditExhausted extends Error {}

async function chat(messages) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MODEL, messages, tools: TOOLS, provider: { order: ['Venice'], allow_fallbacks: false }, usage: { include: true }, max_tokens: 800 }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 402 || /insufficient credits|budget_exhausted/i.test(JSON.stringify(body.error || ''))) throw new CreditExhausted(JSON.stringify(body.error || res.status));
    if (res.ok && body.choices?.[0]) return body;
    if (attempt >= 2) throw new Error(`HTTP ${res.status} ${JSON.stringify(body.error || '').slice(0, 200)}`);
    await new Promise((r) => setTimeout(r, 5000 * (attempt + 1)));
  }
}

async function runOne(q, arm) {
  const messages = [{ role: 'system', content: SYSTEM }, { role: 'user', content: q.query }];
  const seen = new Set();
  const searches = [];
  const reads = [];
  let cost = 0;
  let tokens = 0;
  let answer = '';
  let turns = 0;
  for (; turns < MAX_TURNS; turns++) {
    const body = await chat(messages);
    cost += body.usage?.cost || 0;
    tokens += body.usage?.total_tokens || 0;
    const msg = body.choices[0].message;
    messages.push({ role: 'assistant', content: msg.content || '', tool_calls: msg.tool_calls });
    if (!msg.tool_calls?.length) { answer = msg.content || ''; turns++; break; }
    for (const call of msg.tool_calls) {
      let args = {};
      try { args = JSON.parse(call.function.arguments || '{}'); } catch { /* bad args → empty */ }
      let out;
      if (call.function.name === 'kb_search') {
        out = await kbSearch(arm, String(args.query || ''));
        out.forEach((r) => seen.add(r.id));
        searches.push({ query: args.query, ids: out.map((r) => r.id) });
      } else if (call.function.name === 'kb_read') {
        out = kbRead(args.id);
        reads.push(Number(args.id));
      } else out = { error: 'unknown tool' };
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(out) });
    }
  }
  const low = answer.toLowerCase();
  return {
    gold_retrieved: q.gold.some((g) => seen.has(g)),
    gold_read: q.gold.some((g) => reads.includes(g)),
    facts_ok: facts[q.qid].every((f) => f.toLowerCase().split('|').some((alt) => low.includes(alt))), // 'a|b' = either form
    answer, searches, reads, turns, cost, tokens,
  };
}

// Fixed, seeded order: reps outermost, questions shuffled, arm order alternating, so drift hits both arms alike.
function shuffle(arr, seed) {
  const a = [...arr];
  let s = seed;
  for (let i = a.length - 1; i > 0; i--) { s = (s * 1103515245 + 12345) % 2 ** 31; const j = s % (i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
const done = new Set(existsSync(OUT) ? readFileSync(OUT, 'utf8').split('\n').filter(Boolean).map((l) => { const r = JSON.parse(l); return `${r.qid}|${r.arm}|${r.rep}`; }) : []);
let spent = existsSync(OUT) ? readFileSync(OUT, 'utf8').split('\n').filter(Boolean).reduce((s, l) => s + (JSON.parse(l).cost || 0), 0) : 0;
let ran = 0;
console.log(`questions ${questions.length}, reps ${REPS}, keyfacts ${factsHash}, already done ${done.size}, spent so far $${spent.toFixed(3)}`);

outer: for (let rep = 1; rep <= REPS; rep++) {
  for (const [k, q] of shuffle(questions, 1000 + rep).entries()) {
    const arms = (k + rep) % 2 ? ['old', 'new'] : ['new', 'old'];
    for (const arm of arms) {
      if (done.has(`${q.qid}|${arm}|${rep}`)) continue;
      if (ran >= MAX_RUNS) break outer;
      if (spent >= BUDGET) { console.log(`STOPPED: budget $${BUDGET} reached`); break outer; }
      let rec;
      try {
        rec = await runOne(q, arm);
      } catch (e) {
        if (e instanceof CreditExhausted) { console.log(`STOPPED: OpenRouter credit exhausted (${e.message}); this run not recorded`); break outer; }
        rec = { infra_error: String(e.message || e).slice(0, 300), cost: 0 };
      }
      spent += rec.cost || 0;
      ran++;
      appendFileSync(OUT, JSON.stringify({ qid: q.qid, arm, rep, model: MODEL, keyfacts: factsHash, at: new Date().toISOString(), ...rec }) + '\n');
      console.log(`${q.qid} ${arm} r${rep}: retrieved=${rec.gold_retrieved} facts=${rec.facts_ok} turns=${rec.turns} $${(rec.cost || 0).toFixed(4)}${rec.infra_error ? ' ERR ' + rec.infra_error : ''}`);
    }
  }
}
console.log(`ran ${ran}, total spent $${spent.toFixed(3)}, avg/run $${ran ? (spent / Math.max(1, done.size + ran)).toFixed(4) : 'n/a'}`);
