'use strict';
// Tests for the Marko read-only archive search (src/marko-search.ts). Real SQLite (temp dir), real HTTP server.
// Usage: npm run build && node test/test-marko-search.js
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const db = require(path.join(ROOT, 'dist/db.js'));
const ms = require(path.join(ROOT, 'dist/marko-search.js'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'marko-search-'));
db.initDb(path.join(tmp, 'data'));
const d = db.getDb();

const TOKEN = 'test-token-not-a-secret-0123456789';
const WORK = '120363000000000011@g.us';      // allowed work group, name stored in DB
const NONAME = '120363000000000022@g.us';    // allowed, no name anywhere → dropped
const PRIV = '120363413580201211@g.us';      // Re-branding Marketing (confidential) → always blocked
const PRIV_MD = '120363000000000033@g.us';   // private via private-groups.md
const TESTG = '120363000000000044@g.us';     // allowed but a test chat
const LIVE = '120363000000000055@g.us';      // allowed, name only from the WA group list
const NOTALLOWED = '120363000000000066@g.us';
const STREAM = '01a1c978-e1f1-7337-bb8e-bf8df0a08d55';
const DM = '+972500000000';
const LEGACY = 'd1ef9798-0000-4000-8000-000000000001'; // pre-Nov-15 session-UUID row

const files = {
  allow: path.join(tmp, 'allow.json'),
  deleted: path.join(tmp, 'deleted.json'),
  privMd: path.join(tmp, 'private-groups.md'),
  excl: path.join(tmp, 'exclusions.json'),
  names: path.join(tmp, 'meta-cache.json'),
  streams: path.join(tmp, 'streams.json'),
  log: path.join(tmp, 'calls.log'),
  tokenFile: path.join(tmp, 'token'),
};
fs.writeFileSync(files.privMd, `- Something private (\`${PRIV_MD}\`)\n`);
fs.writeFileSync(files.excl, JSON.stringify({ _doc: 'x', personal: ['120363000000000077@g.us'] }));
fs.writeFileSync(files.names, JSON.stringify({ [LIVE]: { subject: 'Live Name Group' } }));
fs.writeFileSync(files.streams, JSON.stringify({ allowed: { [STREAM]: { title: 'People L&D' } } }));
fs.writeFileSync(files.deleted, JSON.stringify({ ids: [] }));
const setAllow = (chats) => fs.writeFileSync(files.allow, JSON.stringify({ chats }));
const ALL = [WORK, NONAME, PRIV, PRIV_MD, TESTG, LIVE, STREAM, DM, '120363000000000077@g.us'].map((id) => ({ id }));
setAllow([]);

let n = 0;
const T0 = Date.parse('2026-12-01T10:00:00Z');
const ins = d.prepare(`INSERT INTO messages (id, session_key, chat_id, chat_type, chat_name, sender_id, sender_name, timestamp, content,
  direction, channel, metadata, created_at) VALUES (@id,@sk,@chat,@type,@name,@sid,@sender,@ts,@content,@dir,@channel,@meta,@ts)`);
const add = (o) => ins.run({
  id: o.id || `m${++n}`, sk: o.sk === undefined ? `agent:main:whatsapp:group:${o.chat}` : o.sk, chat: o.chat,
  type: o.type || 'group', name: o.name === undefined ? null : o.name, sid: o.sid || '+972511111111', sender: o.sender || 'Dana',
  ts: o.ts || T0 + n * 1000, content: o.content, dir: o.dir || 'inbound', channel: o.channel || 'whatsapp',
  meta: o.meta ? JSON.stringify(o.meta) : null,
});

// WORK group: name on one row only (the rest of its rows have chat_name NULL, like the 124k real ones)
add({ chat: WORK, name: 'Agentic Work', content: 'kickoff for the zebra campaign' });
add({ chat: WORK, content: 'zebra budget approved', id: 'keep-1', ts: T0 + 100000 });
// outbound duplicate within 60s (dropped) and a repeat 2 minutes later (kept)
add({ chat: WORK, content: 'zebra report is ready', dir: 'outbound', sender: 'Me', ts: T0 + 200000, id: 'dup-a' });
add({ chat: WORK, content: 'zebra report is ready', dir: 'outbound', sender: 'Me', ts: T0 + 230000, id: 'dup-b' });
add({ chat: WORK, content: 'zebra report is ready', dir: 'outbound', sender: 'Me', ts: T0 + 400000, id: 'dup-c' });
// sub-agent session row in an allowed group (dropped)
add({ chat: WORK, sk: 'agent:main:subagent:abcd', content: 'zebra subagent working note' });
// cron prompt turn (dropped)
add({ chat: WORK, sk: 'agent:main:cron:xyz', content: 'zebra cron prompt' });
// envelope-only match: query word only in metadata (dropped)
add({ chat: WORK, content: 'Conversation info (untrusted metadata):\n```json\n{\n  "sender": "Zebra Person"\n}\n```\n\nhello there' });
// manual delete list target
add({ chat: WORK, content: 'zebra secret slip', id: 'del-me', meta: { messageId: '3EBDELETEDWA' } });
// other chats
add({ chat: NONAME, content: 'zebra in a group with no name' });
add({ chat: PRIV, name: 'Re-branding Marketing', content: 'zebra confidential plan' });
add({ chat: PRIV_MD, name: 'Private md group', content: 'zebra private md' });
add({ chat: '120363000000000077@g.us', name: 'Personal excl', content: 'zebra personal' });
add({ chat: TESTG, name: 'SignupForAgent-Tests', content: 'zebra test chat' });
add({ chat: LIVE, content: 'zebra live named' });
add({ chat: NOTALLOWED, name: 'Not allowed', content: 'zebra not allowed' });
add({ chat: DM, type: 'direct', name: 'Dana', sk: `agent:main:whatsapp:direct:${DM}`, content: 'zebra in a DM' });
// Streams: one normal, one deleted
add({ chat: STREAM, channel: 'streamsAi', type: 'thread', name: 'People L&D', sk: `agent:main:streams-ai:group:${STREAM}:thread:top`, content: 'zebra on streams', meta: { streamTitle: 'People L&D' } });
add({ chat: STREAM, channel: 'streamsAi', type: 'thread', name: 'People L&D', sk: `agent:main:streams-ai:group:${STREAM}:thread:top`, content: 'zebra deleted on streams', meta: { deleted: true } });
// legacy session-UUID row whose envelope points at WORK (kept, attributed to WORK)
add({ chat: LEGACY, sk: LEGACY, type: 'group', sender: 'Chen', content:
  'Conversation info (untrusted metadata):\n```json\n{\n  "message_id": "3A0E",\n  "conversation_label": "' + WORK + '",\n  "sender": "Chen",\n  "group_subject": "Agentic Work",\n  "is_group_chat": true\n}\n```\n\nzebra from the legacy importer' });
// legacy row pointing at a private group (dropped)
add({ chat: LEGACY, sk: LEGACY, type: 'group', content:
  'Conversation info (untrusted metadata):\n```json\n{\n  "conversation_label": "' + PRIV + '",\n  "group_subject": "Re-branding Marketing"\n}\n```\n\nzebra legacy private' });

const opts = {
  getDb: () => d, tokenEnv: 'MARKO_TEST_TOKEN_ENV', tokenFile: files.tokenFile,
  allowlistPath: files.allow, deletedIdsPath: files.deleted, privateGroupsMdPath: files.privMd, exclusionsPath: files.excl,
  waGroupNamesPath: files.names, streamsAccessPath: files.streams, logPath: files.log, botName: 'Nymeria',
};
const handler = ms.createMarkoSearchHandler(opts);
const server = http.createServer((req, res) => { handler(req, res); });

function call(body, headers = {}, method = 'POST') {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path: ms.MARKO_SEARCH_PATH, method,
      headers: { 'Content-Type': 'application/json', ...headers } }, (res) => {
      let s = ''; res.on('data', (c) => (s += c)); res.on('end', () => resolve({ status: res.statusCode, body: s ? JSON.parse(s) : null }));
    });
    req.on('error', reject); req.end(data);
  });
}
const auth = { Authorization: `Bearer ${TOKEN}`, 'X-Marko-Thread': 'thread-42' };
const texts = (r) => r.body.results.map((h) => h.text).sort();

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  let r;

  // ── auth ──
  r = await call({ query: 'zebra' }, auth);
  assert.strictEqual(r.status, 503, 'no token configured → 503');
  console.log('ok - no token configured → 503');

  fs.writeFileSync(files.tokenFile, TOKEN + '\n');
  r = await call({ query: 'zebra' });
  assert.strictEqual(r.status, 401, 'missing bearer → 401');
  r = await call({ query: 'zebra' }, { Authorization: 'Bearer wrong' });
  assert.strictEqual(r.status, 401, 'wrong token → 401');
  r = await call({ query: 'zebra' }, { Authorization: `Basic ${TOKEN}` });
  assert.strictEqual(r.status, 401, 'non-bearer scheme → 401');
  r = await call(undefined, auth, 'GET');
  assert.strictEqual(r.status, 405, 'GET → 405');
  r = await call('{not json', auth);
  assert.strictEqual(r.status, 400, 'bad JSON → 400');
  r = await call({}, auth);
  assert.strictEqual(r.status, 400, 'no query → 400');
  r = await call({ query: 'zebra', from_date: 'not-a-date' }, auth);
  assert.strictEqual(r.status, 400, 'bad date → 400');
  assert.strictEqual(ms.tokenMatches('abc', 'abc'), true);
  assert.strictEqual(ms.tokenMatches('abc', 'abcd'), false, 'different lengths compare safely');
  process.env.MARKO_TEST_TOKEN_ENV = 'env-token-wins';
  r = await call({ query: 'zebra' }, auth);
  assert.strictEqual(r.status, 401, 'env token takes precedence over file');
  r = await call({ query: 'zebra' }, { Authorization: 'Bearer env-token-wins' });
  assert.strictEqual(r.status, 200);
  delete process.env.MARKO_TEST_TOKEN_ENV;
  console.log('ok - auth: 401 missing/wrong/non-bearer, 405, 400s, env > file, constant-time compare');

  // ── empty allowlist → zero hits ──
  r = await call({ query: 'zebra' }, auth);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.total, 0, 'empty allowlist → zero hits');
  fs.writeFileSync(files.allow, 'garbage{');
  r = await call({ query: 'zebra' }, auth);
  assert.strictEqual(r.body.total, 0, 'unreadable allowlist → zero hits');
  fs.unlinkSync(files.allow);
  r = await call({ query: 'zebra' }, auth);
  assert.strictEqual(r.body.total, 0, 'missing allowlist → zero hits');
  console.log('ok - allowlist empty / invalid / missing → zero hits');

  // ── full allowlist (incl. private, DM, junk) ──
  setAllow(ALL);
  r = await call({ query: 'zebra', limit: 50 }, auth);
  assert.strictEqual(r.status, 200);
  const got = texts(r);
  assert.deepStrictEqual(got, [
    'zebra budget approved',
    'zebra from the legacy importer',
    'zebra live named',
    'zebra on streams',
    'zebra report is ready',
    'zebra report is ready',
    'zebra secret slip',
    'kickoff for the zebra campaign',
  ].sort(), `unexpected hits: ${JSON.stringify(got)}`);
  const all = JSON.stringify(r.body);
  for (const bad of ['confidential', 'private md', 'personal', 'DM', 'subagent', 'cron', 'not allowed', 'test chat', 'no name', 'deleted', 'legacy private'])
    assert.ok(!all.includes(bad), `leaked: ${bad}`);
  console.log('ok - private (built-in, private-groups.md, exclusions.json), DM, test chat, not-allowlisted, sub-agent, cron, Streams deleted:true all excluded');

  // dedup: dup-a kept, dup-b (30s later) dropped, dup-c (200s later) kept
  const ids = r.body.results.map((h) => h.id);
  assert.ok(ids.includes('dup-a') && ids.includes('dup-c') && !ids.includes('dup-b'), `dedup ids: ${ids}`);
  console.log('ok - dedup: same chat + text within 60s dropped, a later repeat kept');

  // chat-name requirement: no raw ids anywhere, every hit has a name
  for (const h of r.body.results) {
    assert.ok(h.chat && !/@g\.us|^\+?\d{6,}$|^[0-9a-f]{8}-/.test(h.chat), `raw id as chat: ${h.chat}`);
    assert.ok(!JSON.stringify(h).includes('@g.us'), 'no WA ids in hit');
    assert.ok(!JSON.stringify(h).includes(STREAM), 'no stream ids in hit');
    assert.deepStrictEqual(Object.keys(h).sort(), ['chat', 'id', 'sender', 'source', 'text', 'time_iso', 'time_israel']);
  }
  const by = (t) => r.body.results.find((h) => h.text === t);
  assert.strictEqual(by('zebra budget approved').chat, 'Agentic Work', 'NULL chat_name filled from the same chat');
  assert.strictEqual(by('zebra live named').chat, 'Live Name Group', 'name from the WA group list');
  assert.strictEqual(by('zebra on streams').chat, 'People L&D');
  assert.strictEqual(by('zebra on streams').source, 'streams');
  assert.strictEqual(by('zebra from the legacy importer').chat, 'Agentic Work');
  assert.strictEqual(by('zebra from the legacy importer').sender, 'Chen');
  assert.strictEqual(by('zebra report is ready').sender, 'Nymeria', 'outbound "Me" → bot name');
  assert.ok(!all.includes('no name'), 'chat without any name dropped');
  assert.match(by('zebra budget approved').time_israel, /^2026-12-01 1\d:\d\d Israel time$/);
  assert.strictEqual(by('zebra budget approved').time_iso, new Date(T0 + 100000).toISOString());
  console.log('ok - chat-name requirement: names filled (DB / WA list / Streams title / envelope), nameless rows dropped, no raw ids');

  // a name given in the allowlist rescues a nameless chat
  setAllow([...ALL.filter((e) => e.id !== NONAME), { id: NONAME, name: 'Named By Guy' }]);
  r = await call({ query: 'zebra', limit: 50 }, auth);
  assert.ok(r.body.results.some((h) => h.chat === 'Named By Guy'), 'allowlist name used');
  setAllow(ALL);

  // manual delete list by WA message id, then by row id
  fs.writeFileSync(files.deleted, JSON.stringify({ ids: ['3EBDELETEDWA', 'keep-1'] }));
  r = await call({ query: 'zebra', limit: 50 }, auth);
  assert.ok(!JSON.stringify(r.body).includes('secret slip') && !texts(r).includes('zebra budget approved'));
  console.log('ok - manual delete list (WA message id + row id)');

  // filters: chat (by name), dates, limit
  r = await call({ query: 'zebra', chat: 'people' }, auth);
  assert.deepStrictEqual(texts(r), ['zebra on streams']);
  r = await call({ query: 'zebra', from_date: new Date(T0 + 300000).toISOString(), limit: 50 }, auth);
  assert.ok(r.body.results.every((h) => Date.parse(h.time_iso) >= T0 + 300000));
  r = await call({ query: 'zebra', limit: 2 }, auth);
  assert.strictEqual(r.body.results.length, 2);
  r = await call({ query: 'zebra', chat: WORK }, auth);
  assert.strictEqual(r.body.total, 0, 'chat filter by raw id does not work (names only)');
  // FTS operators can't be injected
  r = await call({ query: 'zebra OR NEAR( "x' }, auth);
  assert.strictEqual(r.status, 200);
  console.log('ok - chat/date/limit filters, FTS input sanitized');

  // ── log ──
  const lines = fs.readFileSync(files.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(lines.length >= 15);
  const last = lines[lines.length - 1];
  assert.strictEqual(last.thread, 'thread-42');
  assert.ok(lines.some((l) => l.query === 'zebra' && typeof l.hits === 'number' && l.time));
  assert.ok(!fs.readFileSync(files.log, 'utf8').includes(TOKEN), 'token never logged');
  assert.ok(!fs.readFileSync(files.log, 'utf8').includes('env-token-wins'), 'env token never logged');
  console.log('ok - every call logged (time, thread, query, hits), token never logged');

  server.close();
  db.closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\nall marko-search tests passed');
})().catch((e) => { console.error('FAIL:', e); server.close(); process.exit(1); });
