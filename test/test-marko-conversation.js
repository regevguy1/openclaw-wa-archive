'use strict';
// Tests for POST /plugins/wa-archive/marko/conversation (Dec 16 2026, Mike). Real SQLite + real HTTP.
// Usage: npm run build && node test/test-marko-conversation.js
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const db = require(path.join(ROOT, 'dist/db.js'));
const ms = require(path.join(ROOT, 'dist/marko-search.js'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'marko-conv-'));
db.initDb(path.join(tmp, 'data'));
const d = db.getDb();

const TOKEN = 'test-token-not-a-secret-conv-9876';
const WORK = '120363000000000011@g.us';
const OTHER = '120363000000000012@g.us';      // allowed, different chat (must never bleed in)
const PRIV = '120363413580201211@g.us';       // built-in private
const NOTALLOWED = '120363000000000066@g.us';
const DM = '+972500000000';
const LEGACY = 'd1ef9798-0000-4000-8000-000000000001';

const files = {
  allow: path.join(tmp, 'allow.json'), deleted: path.join(tmp, 'deleted.json'), privMd: path.join(tmp, 'pg.md'),
  excl: path.join(tmp, 'ex.json'), names: path.join(tmp, 'names.json'), streams: path.join(tmp, 'streams.json'),
  log: path.join(tmp, 'calls.log'), tokenFile: path.join(tmp, 'token'),
};
fs.writeFileSync(files.privMd, '');
fs.writeFileSync(files.excl, '{}');
fs.writeFileSync(files.names, JSON.stringify({ [OTHER]: { subject: 'Other Group' } }));
fs.writeFileSync(files.streams, '{}');
fs.writeFileSync(files.deleted, JSON.stringify({ ids: ['w-del'] }));
fs.writeFileSync(files.tokenFile, TOKEN);
fs.writeFileSync(files.allow, JSON.stringify({ chats: [{ id: WORK }, { id: OTHER }, { id: PRIV }, { id: DM }] }));

const T0 = Date.parse('2026-12-01T10:00:00Z');
const ins = d.prepare(`INSERT INTO messages (id, session_key, chat_id, chat_type, chat_name, sender_id, sender_name, timestamp, content,
  direction, channel, metadata, created_at) VALUES (@id,@sk,@chat,@type,@name,@sid,@sender,@ts,@content,@dir,@channel,@meta,@ts)`);
const add = (o) => ins.run({
  id: o.id, sk: o.sk === undefined ? `agent:main:whatsapp:group:${o.chat}` : o.sk, chat: o.chat, type: o.type || 'group',
  name: o.name === undefined ? null : o.name, sid: '+972511111111', sender: o.sender === undefined ? 'Dana' : o.sender,
  ts: o.ts, content: o.content, dir: o.dir || 'inbound', channel: 'whatsapp', meta: o.meta ? JSON.stringify(o.meta) : null,
});

// WORK: 40 normal messages w00..w39, one per minute, plus noise that must be skipped.
for (let i = 0; i < 40; i++) {
  add({ id: `w${String(i).padStart(2, '0')}`, chat: WORK, name: i === 0 ? 'Agentic Work' : null, ts: T0 + i * 60000,
    content: `message ${i}`, sender: i % 3 === 0 ? 'Mike (+972 54-448-5999)' : i % 3 === 1 ? '+972511111111' : 'Dana' });
}
const M = (i) => T0 + i * 60000;
add({ id: 'w-sub', chat: WORK, sk: 'agent:main:subagent:x', ts: M(20) + 1000, content: 'subagent note' });
add({ id: 'w-cron', chat: WORK, sk: 'agent:main:cron:x', ts: M(20) + 2000, content: 'cron prompt' });
add({ id: 'w-noreply', chat: WORK, dir: 'outbound', sender: 'Me', ts: M(20) + 3000, content: 'NO_REPLY' });
add({ id: 'w-dup', chat: WORK, ts: M(21) + 5000, content: 'message 21' }); // dup of w21 within 60s
add({ id: 'w-del', chat: WORK, ts: M(19) + 5000, content: 'deleted by hand' });
add({ id: 'w-gone', chat: WORK, ts: M(19) + 6000, content: 'deleted on platform', meta: { deleted: true } });
add({ id: 'w-out', chat: WORK, dir: 'outbound', sender: 'Me', ts: M(22) + 5000, content: 'bot reply' });
// legacy session-UUID row whose envelope points at WORK (belongs in the window)
add({ id: 'w-legacy', chat: LEGACY, sk: LEGACY, sender: 'Chen', ts: M(18) + 5000, content:
  'Conversation info (untrusted metadata):\n```json\n{\n  "conversation_label": "' + WORK + '",\n  "sender": "Chen",\n  "group_subject": "Agentic Work"\n}\n```\n\nlegacy hello' });
// OTHER chat at the same minutes (must not appear)
for (let i = 15; i < 25; i++) add({ id: `o${i}`, chat: OTHER, ts: M(i) + 10, content: `other ${i}` });
// hidden chats
add({ id: 'p1', chat: PRIV, name: 'Re-branding Marketing', ts: M(5), content: 'confidential' });
add({ id: 'n1', chat: NOTALLOWED, name: 'Not allowed', ts: M(5), content: 'not allowed' });
add({ id: 'dm1', chat: DM, type: 'direct', name: 'Dana', sk: `agent:main:whatsapp:direct:${DM}`, ts: M(5), content: 'dm' });

const opts = {
  getDb: () => d, tokenEnv: 'MARKO_CONV_TEST_ENV', tokenFile: files.tokenFile, allowlistPath: files.allow,
  deletedIdsPath: files.deleted, privateGroupsMdPath: files.privMd, exclusionsPath: files.excl, waGroupNamesPath: files.names,
  streamsAccessPath: files.streams, logPath: files.log, botName: 'Nymeria',
};
const handler = ms.createMarkoConversationHandler(opts);
const server = http.createServer((req, res) => { handler(req, res); });
function call(body, headers = {}, method = 'POST') {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path: ms.MARKO_CONVERSATION_PATH, method,
      headers: { 'Content-Type': 'application/json', ...headers } }, (res) => {
      let s = ''; res.on('data', (c) => (s += c)); res.on('end', () => resolve({ status: res.statusCode, body: s ? JSON.parse(s) : null }));
    });
    req.on('error', reject); req.end(data);
  });
}
const auth = { Authorization: `Bearer ${TOKEN}`, 'X-Marko-Thread': 'conv-thread-7' };
const ids = (r) => r.body.results.map((h) => h.id);

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  let r;

  // auth + validation
  r = await call({ id: 'w20' });
  assert.strictEqual(r.status, 401);
  r = await call({ id: 'w20' }, { Authorization: 'Bearer nope' });
  assert.strictEqual(r.status, 401);
  r = await call(undefined, auth, 'GET');
  assert.strictEqual(r.status, 405);
  r = await call({}, auth);
  assert.strictEqual(r.status, 400, 'id required');
  r = await call({ id: 'w20', before: 'ten' }, auth);
  assert.strictEqual(r.status, 400, 'before must be a number');
  r = await call('{bad', auth);
  assert.strictEqual(r.status, 400);
  console.log('ok - auth (401) / 405 / 400 for missing id, bad numbers, bad JSON');

  // defaults: 10 before, 10 after, oldest first, noise skipped, legacy row included
  r = await call({ id: 'w20' }, auth);
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(ids(r), ['w11', 'w12', 'w13', 'w14', 'w15', 'w16', 'w17', 'w18', 'w-legacy', 'w19', 'w20',
    'w21', 'w22', 'w-out', 'w23', 'w24', 'w25', 'w26', 'w27', 'w28', 'w29'], `window: ${ids(r)}`);
  assert.strictEqual(r.body.total, 21);
  const hits = r.body.results.filter((h) => h.is_hit);
  assert.strictEqual(hits.length, 1);
  assert.strictEqual(hits[0].id, 'w20');
  assert.ok(r.body.results.every((h) => typeof h.is_hit === 'boolean'));
  for (let i = 1; i < r.body.results.length; i++) assert.ok(r.body.results[i - 1].time_iso <= r.body.results[i].time_iso, 'oldest first');
  for (const h of r.body.results) {
    assert.deepStrictEqual(Object.keys(h).sort(), ['chat', 'id', 'is_hit', 'sender', 'source', 'text', 'time_iso', 'time_israel']);
    assert.strictEqual(h.chat, 'Agentic Work');
    assert.ok(!/\d{6,}/.test(h.sender), `phone in sender: ${h.sender}`);
  }
  const all = JSON.stringify(r.body);
  for (const bad of ['subagent', 'cron prompt', 'NO_REPLY', 'deleted', 'other ', 'confidential', '@g.us', '+972']) assert.ok(!all.includes(bad), `leaked: ${bad}`);
  assert.ok(!ids(r).includes('w-dup'), 'duplicate send skipped');
  console.log('ok - default 10/10 window, oldest first, single is_hit, same fields as search, noise/other chats skipped, legacy row kept');

  // senders are display names
  const s = Object.fromEntries(r.body.results.map((h) => [h.id, h.sender]));
  assert.strictEqual(s.w12, 'Mike', '"Mike (+972 ...)" → Mike');
  assert.strictEqual(s.w13, 'Unknown', 'bare phone → Unknown');
  assert.strictEqual(s.w14, 'Dana');
  assert.strictEqual(s['w-out'], 'Nymeria');
  assert.strictEqual(s['w-legacy'], 'Chen');
  assert.strictEqual(ms.displaySender('972544485999@s.whatsapp.net', 'inbound', 'N'), 'Unknown');
  assert.strictEqual(ms.displaySender('Noa | +972 52 123 4567', 'inbound', 'N'), 'Noa');
  assert.strictEqual(ms.displaySender('', 'outbound', 'Nymeria'), 'Nymeria');
  console.log('ok - sender always a display name (phones / jids stripped, else Unknown)');

  // before/after: custom, max 25, zero, edges
  r = await call({ id: 'w20', before: 2, after: 0 }, auth);
  assert.deepStrictEqual(ids(r), ['w-legacy', 'w19', 'w20']);
  r = await call({ id: 'w20', before: 100, after: 100 }, auth);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.results.filter((h) => !h.is_hit && h.time_iso < new Date(M(20)).toISOString()).length, 21, 'all 21 older rows (<25)');
  assert.strictEqual(r.body.results.filter((h) => h.time_iso > new Date(M(20)).toISOString()).length, 20, 'all 20 newer rows (<25)');
  r = await call({ id: 'w39', before: 100, after: 5 }, auth);
  assert.strictEqual(r.body.results.filter((h) => !h.is_hit).length, 25, 'capped at 25 before, nothing after the last message');
  assert.strictEqual(r.body.results[r.body.results.length - 1].id, 'w39');
  r = await call({ id: 'w00', before: 5, after: 3 }, auth);
  assert.deepStrictEqual(ids(r), ['w00', 'w01', 'w02', 'w03']);
  r = await call({ id: 'w-legacy', before: 1, after: 1 }, auth);
  assert.deepStrictEqual(ids(r), ['w18', 'w-legacy', 'w19'], 'legacy hit resolves to its real chat');
  console.log('ok - before/after custom, clamped at 25, 0 allowed, chat edges, legacy id as the hit');

  // 404s look identical: unknown id, private chat, not allowed, DM, hidden rows inside an allowed chat
  const nf = [];
  for (const id of ['does-not-exist', 'p1', 'n1', 'dm1', 'w-sub', 'w-cron', 'w-del', 'w-gone', 'w-dup', 'o-nope']) {
    r = await call({ id }, auth);
    nf.push(JSON.stringify([r.status, r.body]));
  }
  assert.ok(nf.every((x) => x === JSON.stringify([404, { error: 'not found' }])), `404 bodies differ: ${nf}`);
  // empty allowlist → also 404 for a real id
  fs.writeFileSync(files.allow, JSON.stringify({ chats: [] }));
  r = await call({ id: 'w20' }, auth);
  assert.deepStrictEqual([r.status, r.body], [404, { error: 'not found' }]);
  // removing a chat from the allowlist hides it right away (no restart)
  fs.writeFileSync(files.allow, JSON.stringify({ chats: [{ id: OTHER }] }));
  r = await call({ id: 'w20' }, auth);
  assert.strictEqual(r.status, 404);
  r = await call({ id: 'o20', before: 1, after: 1 }, auth);
  assert.deepStrictEqual(ids(r), ['o19', 'o20', 'o21']);
  assert.strictEqual(r.body.results[1].chat, 'Other Group');
  console.log('ok - unknown id, private/DM/not-allowlisted chat, hidden rows, empty allowlist → the same 404');

  // log
  const lines = fs.readFileSync(files.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(lines.every((l) => l.route === 'conversation'));
  assert.ok(lines.some((l) => l.id === 'w20' && l.thread === 'conv-thread-7' && l.status === 200 && l.hits === 21));
  assert.ok(lines.some((l) => l.id === 'p1' && l.status === 404));
  assert.ok(!fs.readFileSync(files.log, 'utf8').includes(TOKEN), 'token never logged');
  console.log('ok - every call logged (route, thread, id, before/after, hits, status), token never logged');

  server.close();
  db.closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\nall marko-conversation tests passed');
})().catch((e) => { console.error('FAIL:', e); server.close(); process.exit(1); });
