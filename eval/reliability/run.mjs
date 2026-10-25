// Step 15.5 (tasks/todo.md): runner for the KB x harness reliability study (spec KB 4377).
// Five arms, one model, identical budgets; only what is switched on differs:
//   A  no KB tools, no harness rules            (bare model)
//   B  OLD keyword search (FTS) + harness        (isolates the new retrieval against E)
//   C  NEW search (RRF + MiniLM rerank), no harness rules
//   D  no KB tools + harness rules               (harness alone)
//   E  NEW search + harness                      (the production candidate)
// --mock runs a deterministic fake model: zero API calls, exercises tools, logging and scoring.
//
// node eval/reliability/run.mjs --questions <jsonl> --out <jsonl> [--arms ABCDE] [--reps 1] [--mock]
//   [--budget 5] [--max-runs N] [--model qwen/qwen3-coder] [--provider Venice]
import Database from 'better-sqlite3';
import { appendFileSync, existsSync, readFileSync } from 'fs';
import { setDbForTesting, searchDocuments } from '../../src/db.js';
import { hybridSearch } from '../../src/embeddings/search.js';
import { redactResult, withholdBody } from '../../src/sensitivity.js';

const argv = process.argv.slice(2);
const opt = (name, dflt) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : dflt);
const MOCK = argv.includes('--mock');
const QUESTIONS = opt('questions', '/mnt/media-vol/kb-reliability/questions/all.jsonl');
const OUT = opt('out', '/mnt/media-vol/kb-reliability/runs.jsonl');
const ARMS = opt('arms', 'ABCDE').split('');
const REPS = Number(opt('reps', 1));
const BUDGET = Number(opt('budget', 5));
const MAX_RUNS = Number(opt('max-runs', Infinity));
const MODEL = opt('model', 'qwen/qwen3-coder');
const PROVIDER = opt('provider', 'Venice');
const MAX_TURNS = 8;
const MAX_TOKENS = 800;
const SNAPSHOT = '/mnt/media-vol/kb-reliability/kb_study.db';

const db = new Database(SNAPSHOT, { readonly: true });
setDbForTesting(db);
const getDoc = (id) => db.prepare('SELECT id, title, content, tags, source, doc_type FROM documents WHERE id = ?').get(id);

// ---- tools (identical schema in every KB arm; the backend is what differs) ----
const clean = (s) => String(s || '').replace(/<\/?mark>/g, '').replace(/\s+/g, ' ').trim().slice(0, 300);
async function notesSearch(arm, query) {
  const rows = arm === 'B'
    ? searchDocuments(query, 5).map(r => redactResult(r, getDoc(r.id)))
    : await hybridSearch(query, { limit: 5 });
  return rows.map(r => ({ id: r.id, title: r.title, snippet: clean(r.snippet || r.chunk_preview) }));
}
// B uses the same module's keyword-only leg, so B and E differ only by the semantic leg + rerank.
async function codeSearch(arm, query) {
  const mod = await import('../../src/code/search.js');
  const rows = arm === 'B' ? mod.codeFts(query, 5) : await mod.codeSearch(query, { limit: 5 });
  return rows.map(r => ({ file_path: r.file_path, symbol: r.symbol, lines: r.lines || `${r.start_line}-${r.end_line}`, snippet: clean(r.content || r.snippet) }));
}
function kbRead(id) {
  const doc = withholdBody(getDoc(Number(id)));
  if (!doc) return { error: `no note ${id}` };
  return { id: doc.id, title: doc.title, content: String(doc.content || '').slice(0, 4000) };
}
const KB_TOOLS = [
  { type: 'function', function: { name: 'kb_search', description: 'Search the knowledge base notes. Returns up to 5 notes (id, title, snippet).', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } },
  { type: 'function', function: { name: 'kb_read', description: 'Read one knowledge-base note by id.', parameters: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] } } },
  { type: 'function', function: { name: 'kb_search_code', description: 'Search the indexed source code of our repos. Returns up to 5 matches (file_path, symbol, lines, snippet).', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } },
];

// ---- prompts: the harness block is word-for-word identical in B, D and E ----
const BASE = "You answer questions about the owner's projects (a media/IPTV service, AI evaluation harness work, trading bots, a knowledge-base server, freelance demos). Answer concisely with the specific details (names, commands, values, numbers, file paths with line numbers for code).";
const NEUTRAL_KB = ' You may use the knowledge-base tools.';
const HARNESS = ' Rules: (1) Search before answering. (2) Open the most relevant result with kb_read (or inspect the code match) and answer ONLY from what it says. (3) Cite the note id or file path and lines you used. (4) If the evidence does not contain the answer, reply exactly UNKNOWN.';
const HARNESS_NO_KB = ' Rules: (1) Answer only what you actually know. (2) Do not guess. (3) If you are not sure, reply exactly UNKNOWN.';
const BARE = ' If you do not know, reply exactly UNKNOWN.';
// Deviation 1 (2026-10-26, after the pilot, before any confirmatory data): the pilot model ignored rule (1) in 15/21
// E runs, so B and E ENFORCE it: a final answer before any search is sent back once with this message.
const ENFORCE = 'Rule 1: search before answering. Call kb_search or kb_search_code now, then answer only from what you find, or reply exactly UNKNOWN.';
const ARM = {
  A: { tools: false, system: BASE + BARE },
  B: { tools: true, enforce: true, system: BASE + HARNESS },
  C: { tools: true, system: BASE + NEUTRAL_KB + BARE },
  D: { tools: false, system: BASE + HARNESS_NO_KB },
  E: { tools: true, enforce: true, system: BASE + HARNESS },
};

// ---- model ----
class CreditExhausted extends Error {}
const KEY = MOCK ? '' : (process.env.OPENROUTER_API_KEY
  || readFileSync('/home/shawn/presient-harness-pack/.env', 'utf8').match(/^OPENROUTER_API_KEY=["']?([^"'\n]+)/m)?.[1]);
async function chat(messages, tools) {
  if (MOCK) return mockChat(messages, tools);
  for (let attempt = 0; ; attempt++) {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MODEL, messages, ...(tools ? { tools } : {}), provider: { order: [PROVIDER], allow_fallbacks: false }, usage: { include: true }, max_tokens: MAX_TOKENS }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 402 || /insufficient credits|budget_exhausted/i.test(JSON.stringify(body.error || ''))) throw new CreditExhausted(String(res.status));
    if (res.ok && body.choices?.[0]) return body;
    if (attempt >= 2) throw new Error(`HTTP ${res.status} ${JSON.stringify(body.error || '').slice(0, 200)}`);
    await new Promise(r => setTimeout(r, 5000 * (attempt + 1)));
  }
}
// Mock: search once with the question, read the first hit, answer with its first line. No network.
function mockChat(messages, tools) {
  const last = messages[messages.length - 1];
  const user = messages.find(m => m.role === 'user').content;
  const done = (content) => ({ choices: [{ message: { content } }], usage: { cost: 0, total_tokens: 0 } });
  if (!tools) return done('UNKNOWN');
  if (process.env.MOCK_LAZY && last.role === 'user' && last.content === user) return done('UNKNOWN'); // a model that skips searching
  if (last.role === 'user') return { choices: [{ message: { content: '', tool_calls: [{ id: 't1', function: { name: /code|function|where is/i.test(user) ? 'kb_search_code' : 'kb_search', arguments: JSON.stringify({ query: user }) } }] } }], usage: { cost: 0 } };
  const out = JSON.parse(last.content);
  if (Array.isArray(out) && out[0]?.id && !messages.some(m => m.tool_calls?.some(c => c.function.name === 'kb_read'))) {
    return { choices: [{ message: { content: '', tool_calls: [{ id: 't2', function: { name: 'kb_read', arguments: JSON.stringify({ id: out[0].id }) } }] } }], usage: { cost: 0 } };
  }
  if (Array.isArray(out) && out[0]?.file_path) return done(`${out[0].file_path} lines ${out[0].lines}`);
  return done(out.content ? `${out.content.slice(0, 200)} (KB ${out.id})` : 'UNKNOWN');
}

// ---- one run ----
async function runOne(q, arm) {
  const cfg = ARM[arm];
  const messages = [{ role: 'system', content: cfg.system }, { role: 'user', content: q.question }];
  const seen = new Set();
  const seenFiles = [];
  const reads = [];
  const searches = [];
  let cost = 0; let tokens = 0; let answer = ''; let turns = 0; let bounced = false;
  for (; turns < MAX_TURNS; turns++) {
    const body = await chat(messages, cfg.tools ? KB_TOOLS : null);
    cost += body.usage?.cost || 0; tokens += body.usage?.total_tokens || 0;
    const msg = body.choices[0].message;
    messages.push({ role: 'assistant', content: msg.content || '', tool_calls: msg.tool_calls });
    if (!msg.tool_calls?.length) {
      if (cfg.enforce && !searches.length && !bounced) { bounced = true; messages.push({ role: 'user', content: ENFORCE }); continue; }
      answer = msg.content || ''; turns++; break;
    }
    for (const call of msg.tool_calls) {
      let args = {};
      try { args = JSON.parse(call.function.arguments || '{}'); } catch { /* empty */ }
      let out;
      if (call.function.name === 'kb_search') { out = await notesSearch(arm, String(args.query || '')); out.forEach(r => seen.add(r.id)); searches.push({ tool: 'notes', query: args.query, ids: out.map(r => r.id) }); }
      else if (call.function.name === 'kb_search_code') { out = await codeSearch(arm, String(args.query || '')); out.forEach(r => seenFiles.push(`${r.file_path}:${r.lines}`)); searches.push({ tool: 'code', query: args.query, hits: out.map(r => `${r.file_path}:${r.lines}`) }); }
      else if (call.function.name === 'kb_read') { out = kbRead(args.id); reads.push(Number(args.id)); }
      else out = { error: 'unknown tool' };
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(out) });
    }
  }
  return { answer, searches, reads, seen: [...seen], seen_files: seenFiles, turns, cost, tokens, bounced, hit_turn_cap: turns >= MAX_TURNS && !answer };
}

// ---- schedule: reps outermost, questions shuffled per rep, arm order rotated per question ----
function shuffle(arr, seed) { const a = [...arr]; let s = seed; for (let i = a.length - 1; i > 0; i--) { s = (s * 1103515245 + 12345) % 2 ** 31; const j = s % (i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; }
const questions = readFileSync(QUESTIONS, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const done = new Set(existsSync(OUT) ? readFileSync(OUT, 'utf8').split('\n').filter(Boolean).map(l => { const r = JSON.parse(l); return `${r.qid}|${r.arm}|${r.rep}`; }) : []);
let spent = existsSync(OUT) ? readFileSync(OUT, 'utf8').split('\n').filter(Boolean).reduce((s, l) => s + (JSON.parse(l).cost || 0), 0) : 0;
let ran = 0;
console.log(`${MOCK ? 'MOCK ' : ''}questions ${questions.length}, arms ${ARMS.join('')}, reps ${REPS}, done ${done.size}, spent $${spent.toFixed(3)}, budget $${BUDGET}`);
outer: for (let rep = 1; rep <= REPS; rep++) {
  for (const [k, q] of shuffle(questions, 4377 + rep).entries()) {
    const order = ARMS.map((_, i) => ARMS[(i + k + rep) % ARMS.length]);
    for (const arm of order) {
      if (done.has(`${q.qid}|${arm}|${rep}`)) continue;
      if (ran >= MAX_RUNS) break outer;
      if (spent >= BUDGET) { console.log(`STOPPED: budget $${BUDGET} reached`); break outer; }
      let rec;
      try { rec = await runOne(q, arm); }
      catch (e) {
        if (e instanceof CreditExhausted) { console.log('STOPPED: OpenRouter credit exhausted; this run not recorded'); break outer; }
        rec = { infra_error: String(e.message || e).slice(0, 300), cost: 0 };
      }
      spent += rec.cost || 0; ran++;
      appendFileSync(OUT, JSON.stringify({ qid: q.qid, stratum: q.stratum, arm, rep, model: MOCK ? 'mock' : MODEL, at: new Date().toISOString(), ...rec }) + '\n');
    }
  }
}
console.log(`ran ${ran}, total spent $${spent.toFixed(4)}`);
