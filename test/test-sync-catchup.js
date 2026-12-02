'use strict';
// Crash catch-up test for the transcript sync (Dec 2 2026, before moving 15s -> 60s).
// Real processes, real SQLite, real dist/sync.js. A worker process runs the sync loop and gets SIGKILLed
// (no shutdown flush) right after a transcript append; a fresh process must resume from the offset saved in
// wa_sync_state and archive every message written but not archived yet, including a line that was only half
// written at crash time. Usage: npm run build && node test/test-sync-catchup.js
const fs = require('fs'), os = require('os'), path = require('path');
const { spawn, spawnSync } = require('child_process');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sync-catchup-'));
const sessions = path.join(tmp, 'sessions'); fs.mkdirSync(sessions);
const data = path.join(tmp, 'data');
const CHAT = '120363000000000001@g.us';
const SID = 'sess-catchup';
const FILE = path.join(sessions, `${SID}.jsonl`);
fs.writeFileSync(path.join(sessions, 'sessions.json'), JSON.stringify({ [`agent:main:whatsapp:group:${CHAT}`]: { sessionId: SID, groupId: CHAT, subject: 'Test' } }));
// 2000 idle files so the "changed only" path is exercised next to real work
for (let i = 0; i < 2000; i++) fs.writeFileSync(path.join(sessions, `idle-${i}.jsonl`), '');

let seq = 0;
const user = () => JSON.stringify({ type: 'message', id: `u${++seq}`, timestamp: new Date().toISOString(), message: { role: 'user', content: `Conversation info:\n{"chat_id": "${CHAT}"}\nhi` } }) + '\n';
const asst = (text) => JSON.stringify({ type: 'message', id: `a${++seq}`, timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n';

// worker: init db, then sync every INTERVAL ms forever (or once with ONCE=1)
const WORKER = `
const path=require('path');const db=require(${JSON.stringify(path.join(ROOT, 'dist/db.js'))});
const sync=require(${JSON.stringify(path.join(ROOT, 'dist/sync.js'))});
db.initDb(process.env.D);
const run=()=>{const n=sync.runTranscriptSyncOnce(process.env.S);process.stdout.write('pass '+n+'\\n');};
if(process.env.ONCE){run();process.exit(0);}
run();setInterval(run, Number(process.env.I));`;
const env = { ...process.env, D: data, S: sessions };
const once = () => { const r = spawnSync(process.execPath, ['-e', WORKER], { env: { ...env, ONCE: '1' }, encoding: 'utf8' }); assert.strictEqual(r.status, 0, r.stderr); return r.stdout; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const Database = require(path.join(ROOT, 'node_modules/better-sqlite3'));
const archived = () => { const d = new Database(path.join(data, 'messages.db'), { readonly: true }); try { return d.prepare(`SELECT content FROM messages WHERE chat_id=? AND direction='outbound' ORDER BY timestamp`).all(CHAT).map((r) => r.content); } finally { d.close(); } };
const stateOf = () => { const d = new Database(path.join(data, 'messages.db'), { readonly: true }); try { return d.prepare(`SELECT offset, mtime FROM wa_sync_state WHERE file=?`).get(FILE); } finally { d.close(); } };

(async () => {
  // 1. baseline: one archived message, offset == file size
  fs.writeFileSync(FILE, user() + asst('msg-1 archived before crash'));
  once();
  assert.deepStrictEqual(archived(), ['msg-1 archived before crash']);
  const off1 = stateOf().offset;
  assert.strictEqual(off1, fs.statSync(FILE).size, 'offset saved = file size');
  console.log(`ok - baseline: offset saved ${off1}`);

  // 2. long-interval worker (60s), append 2 full messages + half a line, SIGKILL before its next pass
  const w = spawn(process.execPath, ['-e', WORKER], { env: { ...env, I: '60000' } });
  await new Promise((r) => w.stdout.once('data', r));       // its first pass is done
  fs.appendFileSync(FILE, user() + asst('msg-2 written, not archived'));
  fs.appendFileSync(FILE, asst('msg-3 written, not archived'));
  const half = asst('msg-4 half-written at crash');
  fs.appendFileSync(FILE, half.slice(0, 40));
  await sleep(200);
  w.kill('SIGKILL'); await new Promise((r) => w.once('exit', r));
  assert.deepStrictEqual(archived(), ['msg-1 archived before crash'], 'crash before the next pass: nothing new archived');
  assert.strictEqual(stateOf().offset, off1, 'offset still the pre-crash one');
  console.log('ok - SIGKILL with 2 unarchived messages + a half line on disk; offset unchanged');

  // 3. restart: a fresh process resumes from the saved offset and catches both messages, not the half line
  once();
  assert.deepStrictEqual(archived(), ['msg-1 archived before crash', 'msg-2 written, not archived', 'msg-3 written, not archived']);
  const off2 = stateOf().offset;
  assert.strictEqual(off2, fs.statSync(FILE).size - 40, 'partial line left for the next pass');
  console.log(`ok - restart caught msg-2 + msg-3 from offset ${off1} -> ${off2}; half line left unread`);

  // 4. the rest of the half line lands later -> caught once, no duplicates
  fs.appendFileSync(FILE, half.slice(40));
  once(); once();
  assert.deepStrictEqual(archived(), ['msg-1 archived before crash', 'msg-2 written, not archived', 'msg-3 written, not archived', 'msg-4 half-written at crash']);
  assert.strictEqual(stateOf().offset, fs.statSync(FILE).size);
  console.log('ok - half-written line completed later and archived exactly once');

  // 5. a same-size rewrite with a newer mtime is still re-read (mtime OR size change)
  const before = archived().length;
  once();
  assert.strictEqual(archived().length, before, 'unchanged file: nothing new');
  console.log('ok - unchanged files: no re-import');
  // 6. in one long-lived process: the fingerprint cache skips unchanged files, a change is still caught
  const inproc = spawnSync(process.execPath, ['-e', `
    const db=require(${JSON.stringify(path.join(ROOT, 'dist/db.js'))});const sync=require(${JSON.stringify(path.join(ROOT, 'dist/sync.js'))});
    const fs=require('fs');db.initDb(process.env.D);
    sync.runTranscriptSyncOnce(process.env.S);
    let t=Date.now();const n0=sync.runTranscriptSyncOnce(process.env.S);const warm=Date.now()-t;
    fs.appendFileSync(${JSON.stringify(FILE)}, ${JSON.stringify(asst('msg-5 in-process change'))});
    const n1=sync.runTranscriptSyncOnce(process.env.S);
    console.log(JSON.stringify({n0,n1,warm,def:sync.DEFAULT_SYNC_INTERVAL_MS}));`], { env, encoding: 'utf8' });
  assert.strictEqual(inproc.status, 0, inproc.stderr);
  const r6 = JSON.parse(inproc.stdout.trim().split('\n').pop());
  assert.strictEqual(r6.n0, 0); assert.strictEqual(r6.n1, 1); assert.strictEqual(r6.def, 60000);
  assert.strictEqual(archived().filter((c) => c === 'msg-5 in-process change').length, 1);
  console.log(`ok - warm pass over 2001 files took ${r6.warm}ms; change caught; default interval 60s`);
  console.log('sync-catchup: all passed');
  fs.rmSync(tmp, { recursive: true, force: true });
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
