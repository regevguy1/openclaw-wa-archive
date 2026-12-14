/**
 * Read-only archive search endpoint for Marko (Mike Eizenstat's agent). Dec 14 2026.
 *
 *   POST /plugins/wa-archive/marko/search
 *   Authorization: Bearer <NYMERIA_ARCHIVE_TOKEN>
 *   X-Marko-Thread: <optional thread id, logged>
 *   body: { query, limit?, from_date?, to_date?, chat? }
 *
 * Safety model (everything fails closed):
 *  - No token configured → 503. Wrong/missing token → 401. Constant-time compare on sha256 digests.
 *  - ONLY chats listed in the allowlist file are searchable. Missing/empty/invalid file → zero hits.
 *  - Denylist always wins over the allowlist: private/confidential groups (private-groups.md +
 *    wa-groups-board exclusions.json + a built-in copy of the AGENTS.md list), DMs, test chats.
 *  - Importer traps dropped: sub-agent / cron session rows, legacy session-UUID rows whose real chat
 *    can't be read from the message envelope, Streams rows with deleted:true, duplicate sends
 *    (same chat + same text within 60s, the earliest copy is kept), manual delete list.
 *  - A hit must carry a chat NAME. Raw chat ids are never returned; unknown name → row dropped.
 *  - The token is never logged. Every call (incl. rejected ones) is logged as one JSON line.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { IncomingMessage, ServerResponse } from 'http';

export const MARKO_SEARCH_PATH = '/plugins/wa-archive/marko/search';
const DUP_WINDOW_MS = 60_000;
const MAX_BODY = 16 * 1024;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MAX_QUERY_LEN = 500;

const HOME = process.env.HOME || '';
const WS = path.join(HOME, '.openclaw', 'workspace');

// Built-in copy of the private/confidential groups (AGENTS.md + private-groups.md, Dec 14 2026).
// The files are also read at request time; this list is the floor if they go missing.
const BUILTIN_PRIVATE = [
  '120363426522746252@g.us', '120363408542483814@g.us', '120363411766980414@g.us',
  '120363338374176178@g.us', '120363429925699944@g.us', '120363412538430350@g.us',
  '120363274396244295@g.us', '120363426486292572@g.us', '120363413487431333@g.us',
  '120363431761871091@g.us', '120363430163897412@g.us', '120363431765768106@g.us',
  '120363413580201211@g.us', '120363412476201443@g.us',
];

const TEST_NAME_RE = /(^|[^a-z])(tests?|testing|sandbox|qa[- ]?test)([^a-z]|$)/i;
const STREAM_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WA_GROUP_RE = /^\d{10,22}@g\.us$/;

export interface MarkoSearchOptions {
  getDb: () => any;
  /** Inline token (plugin config). Prefer env or tokenFile. */
  token?: string;
  /** File whose (trimmed) content is the token. Read on every request, so rotation needs no restart. */
  tokenFile?: string;
  /** Env var name, default NYMERIA_ARCHIVE_TOKEN. */
  tokenEnv?: string;
  allowlistPath?: string;
  deletedIdsPath?: string;
  privateGroupsMdPath?: string;
  exclusionsPath?: string;
  waGroupNamesPath?: string;
  streamsAccessPath?: string;
  logPath?: string;
  botName?: string;
  /** For tests. */
  now?: () => number;
}

export function defaultMarkoOptions(getDb: () => any, cfg: any = {}): MarkoSearchOptions {
  const exp = (p?: string) => (p ? p.replace(/^~(?=\/|$)/, HOME) : p);
  return {
    getDb,
    token: cfg.token,
    tokenFile: exp(cfg.tokenFile),
    tokenEnv: cfg.tokenEnv || 'NYMERIA_ARCHIVE_TOKEN',
    allowlistPath: exp(cfg.allowlistPath) || path.join(WS, 'config/access/marko-archive-chats.json'),
    deletedIdsPath: exp(cfg.deletedIdsPath) || path.join(WS, 'config/access/marko-archive-deleted.json'),
    privateGroupsMdPath: exp(cfg.privateGroupsMdPath) || path.join(WS, 'memory/references/private-groups.md'),
    exclusionsPath: exp(cfg.exclusionsPath) || path.join(WS, 'scripts/wa-groups-board/exclusions.json'),
    waGroupNamesPath: exp(cfg.waGroupNamesPath) || path.join(WS, 'scripts/wa-groups-board/data/meta-cache.json'),
    streamsAccessPath: exp(cfg.streamsAccessPath) || path.join(WS, 'config/access/streams.json'),
    logPath: exp(cfg.logPath) || path.join(HOME, '.openclaw', 'logs', 'marko-archive-search.log'),
    botName: cfg.botName || 'Nymeria',
  };
}

// ── small file helpers ─────────────────────────────────────────────────────
function readJson(p?: string): any {
  if (!p) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}
function readText(p?: string): string {
  if (!p) return '';
  try { return fs.readFileSync(p, 'utf8'); } catch { return ''; }
}

export function resolveToken(o: MarkoSearchOptions): string | null {
  const env = process.env[o.tokenEnv || 'NYMERIA_ARCHIVE_TOKEN'];
  if (env && env.trim()) return env.trim();
  if (o.tokenFile) {
    const t = readText(o.tokenFile).trim();
    if (t) return t;
  }
  if (o.token && String(o.token).trim()) return String(o.token).trim();
  return null;
}

export function tokenMatches(presented: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(presented, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

// ── allowlist / denylist ───────────────────────────────────────────────────
export interface AllowEntry { source: 'whatsapp' | 'streams'; id: string; name?: string }

export function loadAllowlist(p?: string): AllowEntry[] {
  const j = readJson(p);
  const raw: any[] = Array.isArray(j) ? j : Array.isArray(j?.chats) ? j.chats : [];
  const out: AllowEntry[] = [];
  for (const e of raw) {
    if (!e || typeof e.id !== 'string') continue;
    const id = e.id.trim();
    if (WA_GROUP_RE.test(id)) out.push({ source: 'whatsapp', id, name: e.name });
    else if (STREAM_ID_RE.test(id)) out.push({ source: 'streams', id, name: e.name });
    // anything else (DM phone numbers, @s.whatsapp.net, @lid, junk) is ignored on purpose
  }
  return out;
}

export function loadDenylist(o: MarkoSearchOptions): Set<string> {
  const deny = new Set<string>(BUILTIN_PRIVATE);
  const md = readText(o.privateGroupsMdPath);
  for (const m of md.matchAll(/(\d{15,22})@g\.us/g)) deny.add(`${m[1]}@g.us`);
  const ex = readJson(o.exclusionsPath);
  if (ex && typeof ex === 'object') {
    for (const [k, v] of Object.entries(ex)) {
      if (k.startsWith('_') || !Array.isArray(v)) continue;
      for (const id of v as any[]) if (typeof id === 'string') deny.add(id.trim());
    }
  }
  return deny;
}

export function loadDeletedIds(p?: string): Set<string> {
  const j = readJson(p);
  const raw: any[] = Array.isArray(j) ? j : Array.isArray(j?.ids) ? j.ids : [];
  const s = new Set<string>();
  for (const e of raw) {
    const id = typeof e === 'string' ? e : e?.id;
    if (typeof id === 'string' && id.trim()) s.add(id.trim());
  }
  return s;
}

// ── message text cleanup ───────────────────────────────────────────────────
const ENVELOPE_RE = /^[^\n]*\(untrusted[^\n]*\):?\s*\n```(?:json)?\n[\s\S]*?\n```\s*/gm;

/** Strip OpenClaw's metadata envelopes and queue wrappers, leaving only what people wrote. */
export function cleanText(content: string | null | undefined): string {
  if (!content) return '';
  let t = String(content);
  t = t.replace(/^\[Queued messages while agent was busy\]\s*/m, '');
  t = t.replace(/^-{3}\s*Queued #\d+\s*$/gm, '');
  t = t.replace(ENVELOPE_RE, '');
  t = t.replace(/^\[media attached:[^\]]*\]\s*$/gm, '');
  t = t.replace(/^MEDIA:\S+\s*$/gm, '');
  t = t.replace(/^\[attachments:[^\]]*\]\s*$/gm, '');
  t = t.replace(/\n{3,}/g, '\n\n').trim();
  if (/^(NO_REPLY|HEARTBEAT_OK)$/i.test(t)) return '';
  return t;
}

/** For legacy rows (chat_id = a session UUID), read the real chat id + subject from the envelope. */
export function envelopeInfo(content: string | null | undefined): { chatId?: string; subject?: string; sender?: string } {
  if (!content || !content.includes('untrusted metadata')) return {};
  const pick = (k: string) => {
    const m = content.match(new RegExp(`"${k}"\\s*:\\s*"([^"]*)"`));
    return m ? m[1] : undefined;
  };
  const chatId = pick('chat_id') || pick('conversation_label');
  return { chatId, subject: pick('group_subject'), sender: pick('sender') };
}

function israelTime(ms: number): string {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(ms));
  const g = (t: string) => f.find((p) => p.type === t)?.value || '';
  return `${g('year')}-${g('month')}-${g('day')} ${g('hour')}:${g('minute')} Israel time`;
}

function parseDateInput(s: any): number | null | 'bad' {
  if (s === undefined || s === null || s === '') return null;
  if (typeof s !== 'string') return 'bad';
  const ts = new Date(s).getTime();
  return isNaN(ts) ? 'bad' : ts;
}

/** Plain-words FTS query: every token quoted (no FTS operators reach SQLite), all tokens required. */
export function toFtsQuery(q: string): { fts: string; terms: string[] } {
  const terms = q
    .normalize('NFKC')
    .split(/[^\p{L}\p{N}_]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .slice(0, 12);
  return { fts: terms.map((t) => `"${t.replace(/"/g, '')}"`).join(' '), terms: terms.map((t) => t.toLowerCase()) };
}

function looksLikeId(name: string): boolean {
  return /^\+?\d{6,}$/.test(name) || /@(lid|s\.whatsapp\.net|g\.us)$/.test(name) || STREAM_ID_RE.test(name);
}

// ── core search (pure, testable) ───────────────────────────────────────────
export interface Hit {
  id: string;
  source: 'whatsapp' | 'streams';
  chat: string;
  sender: string;
  time_iso: string;
  time_israel: string;
  text: string;
}

export interface SearchInput { query: string; limit?: number; from_date?: string; to_date?: string; chat?: string }

export function runMarkoSearch(o: MarkoSearchOptions, input: SearchInput): { results: Hit[]; total: number; note?: string } {
  const allow = loadAllowlist(o.allowlistPath);
  if (allow.length === 0) return { results: [], total: 0, note: 'no chats on the allowlist' };
  const deny = loadDenylist(o);
  const deleted = loadDeletedIds(o.deletedIdsPath);

  // Allowed set after the denylist; names from live sources.
  const waNames = readJson(o.waGroupNamesPath) || {};
  const streamsAllowed = readJson(o.streamsAccessPath)?.allowed || {};
  const allowed = new Map<string, AllowEntry>();
  for (const e of allow) if (!deny.has(e.id)) allowed.set(e.id, e);
  if (allowed.size === 0) return { results: [], total: 0, note: 'no chats on the allowlist' };

  const db = o.getDb();
  const ids = [...allowed.keys()];
  const waIds = ids.filter((id) => allowed.get(id)!.source === 'whatsapp');

  // Latest non-empty chat_name stored in the DB, per allowed chat.
  const dbNames = new Map<string, string>();
  {
    const ph = ids.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT chat_id, chat_name FROM messages WHERE chat_id IN (${ph}) AND chat_name IS NOT NULL AND chat_name != ''
       GROUP BY chat_id HAVING timestamp = MAX(timestamp)`
    ).all(...ids) as any[];
    for (const r of rows) dbNames.set(r.chat_id, r.chat_name);
  }
  const nameFor = (chatId: string, rowName?: string | null, envSubject?: string): string | null => {
    const e = allowed.get(chatId);
    if (!e) return null;
    const live = e.source === 'whatsapp' ? waNames[chatId]?.subject : streamsAllowed[chatId]?.title;
    const cands = [live, e.name, rowName, dbNames.get(chatId), envSubject];
    for (const c of cands) if (typeof c === 'string' && c.trim() && !looksLikeId(c.trim())) return c.trim();
    return null;
  };

  const limit = Math.max(1, Math.min(Number(input.limit) || DEFAULT_LIMIT, MAX_LIMIT));
  const { fts, terms } = toFtsQuery(input.query);
  if (!fts) return { results: [], total: 0, note: 'empty query' };

  const fromTs = parseDateInput(input.from_date);
  const toTs = parseDateInput(input.to_date);
  const params: any[] = [fts];
  let where = '';
  // Direct chat match, OR legacy session-UUID rows whose envelope names an allowed WA group.
  const inPh = ids.map(() => '?').join(',');
  const legacy = waIds.map(() => `m.content LIKE ?`).join(' OR ');
  where += ` AND (m.chat_id IN (${inPh})${legacy ? ` OR (m.chat_id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-*' AND (${legacy}))` : ''})`;
  params.push(...ids, ...waIds.map((id) => `%"${id}"%`));
  // DMs: structurally impossible. The allowlist only accepts @g.us group ids and Streams stream ids, so a
  // phone/@lid/@s.whatsapp.net chat can never match. (chat_type is NOT trusted: some group rows are
  // mislabeled 'direct' by the sub-agent importer path, and those are dropped by the session filter.)
  where += ` AND (m.session_key IS NULL OR (m.session_key NOT LIKE 'agent:%:subagent:%' AND m.session_key NOT LIKE '%:cron:%'))`;
  if (typeof fromTs === 'number') { where += ' AND m.timestamp >= ?'; params.push(fromTs); }
  if (typeof toTs === 'number') { where += ' AND m.timestamp <= ?'; params.push(toTs); }

  const over = Math.min(limit * 10, 1000);
  const rows = db.prepare(
    `SELECT m.rowid AS rid, m.id, m.chat_id, m.chat_name, m.chat_type, m.sender_name, m.timestamp, m.content,
            m.direction, m.channel, m.session_key, m.metadata
       FROM messages_fts f JOIN messages m ON m.rowid = f.rowid
      WHERE messages_fts MATCH ? ${where}
      ORDER BY rank LIMIT ${over}`
  ).all(...params) as any[];

  const neighbours = db.prepare(
    `SELECT rowid AS rid, content, timestamp FROM messages
      WHERE chat_id = ? AND timestamp >= ? AND timestamp <= ? AND rowid != ?`
  );
  const chatFilter = typeof input.chat === 'string' && input.chat.trim() ? input.chat.trim().toLowerCase() : null;

  const out: Hit[] = [];
  for (const r of rows) {
    if (out.length >= limit) break;
    let meta: any = {};
    try { meta = r.metadata ? JSON.parse(r.metadata) : {}; } catch { meta = {}; }
    if (meta && (meta.deleted === true || meta.isDeleted === true)) continue;

    const text = cleanText(r.content);
    if (!text) continue;
    if (/^\[cron:[0-9a-f-]+/i.test(text)) continue; // cron prompt turns, not chat messages
    const low = text.toLowerCase();
    if (!terms.every((t) => low.includes(t))) continue; // matched only inside envelope/sender metadata

    // Real chat id: stored one, or the envelope's for legacy session-UUID rows.
    let chatId: string = r.chat_id;
    let env: ReturnType<typeof envelopeInfo> = {};
    if (!allowed.has(chatId)) {
      env = envelopeInfo(r.content);
      if (!env.chatId || !allowed.has(env.chatId)) continue;
      chatId = env.chatId;
    }
    if (deny.has(chatId)) continue;
    const entry = allowed.get(chatId)!;
    const name = nameFor(chatId, r.chat_name, env.subject || envelopeInfo(r.content).subject || meta.streamTitle);
    if (!name) continue;
    if (TEST_NAME_RE.test(name)) continue;
    if (chatFilter && !name.toLowerCase().includes(chatFilter)) continue;

    // Manual delete list: archive row id, WhatsApp message id (metadata / envelope), Streams message id.
    const waMsgId: string | undefined = meta.messageId || meta.message_id || (r.content || '').match(/"message_id"\s*:\s*"([^"]+)"/)?.[1];
    if (deleted.has(r.id) || (waMsgId && deleted.has(waMsgId)) || (meta.streamsMessageId && deleted.has(meta.streamsMessageId))) continue;

    // Duplicate sends: same chat + same text within 60s → keep only the earliest copy.
    const near = neighbours.all(r.chat_id, r.timestamp - DUP_WINDOW_MS, r.timestamp, r.rid) as any[];
    if (near.some((n) => (n.timestamp < r.timestamp || (n.timestamp === r.timestamp && n.rid < r.rid)) && cleanText(n.content) === text)) continue;

    let sender = (r.sender_name || env.sender || '').trim();
    if (r.direction === 'outbound' && (!sender || sender === 'Me')) sender = o.botName || 'Nymeria';
    if (!sender || looksLikeId(sender)) sender = 'Unknown';

    out.push({
      id: r.id,
      source: entry.source,
      chat: name,
      sender,
      time_iso: new Date(r.timestamp).toISOString(),
      time_israel: israelTime(r.timestamp),
      text,
    });
  }
  return { results: out, total: out.length };
}

// ── HTTP layer ─────────────────────────────────────────────────────────────
function send(res: ServerResponse, status: number, body: any) {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('too_large')); req.destroy?.(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function logCall(o: MarkoSearchOptions, entry: Record<string, any>) {
  if (!o.logPath) return;
  try {
    fs.mkdirSync(path.dirname(o.logPath), { recursive: true });
    fs.appendFileSync(o.logPath, JSON.stringify(entry) + '\n', { mode: 0o600 });
  } catch { /* logging must never break the route */ }
}

function header(req: IncomingMessage, name: string): string {
  const v = req.headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] || '' : v || '';
}

export function createMarkoSearchHandler(o: MarkoSearchOptions) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const started = (o.now || Date.now)();
    const thread = header(req, 'x-marko-thread').slice(0, 200);
    const log: Record<string, any> = { time: new Date(started).toISOString(), thread: thread || null };
    const finish = (status: number, body: any, extra: Record<string, any> = {}) => {
      send(res, status, body);
      logCall(o, { ...log, ...extra, status, ms: (o.now || Date.now)() - started });
      return true;
    };
    try {
      if ((req.method || '').toUpperCase() !== 'POST') return finish(405, { error: 'POST only' });

      const expected = resolveToken(o);
      if (!expected) return finish(503, { error: 'archive search is not configured' });
      const auth = header(req, 'authorization');
      const m = auth.match(/^Bearer\s+(.+)$/i);
      if (!m || !tokenMatches(m[1].trim(), expected)) return finish(401, { error: 'unauthorized' });

      let raw: string;
      try { raw = await readBody(req); } catch { return finish(413, { error: 'body too large' }); }
      let body: any;
      try { body = raw ? JSON.parse(raw) : {}; } catch { return finish(400, { error: 'invalid JSON' }); }
      const query = typeof body?.query === 'string' ? body.query.trim() : '';
      Object.assign(log, {
        query: query.slice(0, MAX_QUERY_LEN),
        chat: typeof body?.chat === 'string' ? body.chat.slice(0, 200) : undefined,
        from_date: body?.from_date, to_date: body?.to_date, limit: body?.limit,
      });
      if (!query) return finish(400, { error: 'query is required' });
      if (query.length > MAX_QUERY_LEN) return finish(400, { error: `query longer than ${MAX_QUERY_LEN} chars` });
      if (parseDateInput(body.from_date) === 'bad' || parseDateInput(body.to_date) === 'bad') {
        return finish(400, { error: 'from_date / to_date must be ISO 8601' });
      }

      const result = runMarkoSearch(o, {
        query, limit: body.limit, from_date: body.from_date, to_date: body.to_date, chat: body.chat,
      });
      return finish(200, result, { hits: result.total });
    } catch (err) {
      return finish(500, { error: 'search failed' }, { error: String((err as Error)?.message || err).slice(0, 300) });
    }
  };
}
