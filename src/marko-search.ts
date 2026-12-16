/**
 * Read-only archive search endpoint for Marko (Mike Eizenstat's agent). Dec 14 2026.
 *
 *   POST /plugins/wa-archive/marko/search
 *   Authorization: Bearer <NYMERIA_ARCHIVE_TOKEN>
 *   X-Marko-Thread: <optional thread id, logged>
 *   body: { query, limit?, from_date?, to_date?, chat? }
 *
 *   POST /plugins/wa-archive/marko/conversation   (Dec 16 2026, Mike)
 *   body: { id (a search hit id), before? (default 10, max 25), after? (default 10, max 25) }
 *   → same fields as search, oldest first, the hit has is_hit:true. Unknown id and an id in a chat that
 *     isn't allowed both return the same 404, so the endpoint can't be used to learn which chats exist.
 *   Sender is always a display name (phones/jids stripped, else "Unknown").
 *
 * Safety model (everything fails closed):
 *  - No token configured → 503. Wrong/missing token → 401. Constant-time compare on sha256 digests.
 *  - Access file (marko-archive-chats.json) has two modes (Guy, Dec 16 2026):
 *      "mode": "denylist" → every WhatsApp group (@g.us) and every Streams stream (streamsAi row with a
 *        stream uuid) in the archive is searchable, incl. chats that appear later, minus the denylist.
 *      no mode / any other value → allowlist: ONLY chats listed in `chats` are searchable (safe default).
 *    Missing/invalid file → zero hits in both modes. Empty allowlist → zero hits.
 *  - Denylist always wins: private/confidential groups (private-groups.md + wa-groups-board
 *    exclusions.json incl. 'unsure' + a built-in copy of the AGENTS.md list) + the file's `deny` array
 *    (WA groups or stream ids). DMs are structurally impossible (only @g.us / stream ids are ever accepted).
 *  - Test chats (name matches TEST_NAME_RE) are dropped unless the `chats` entry has "force": true.
 *    force never bypasses the denylist.
 *  - Importer traps dropped: sub-agent / cron session rows, legacy session-UUID rows whose real chat
 *    can't be read from the message envelope, Streams rows with deleted:true, duplicate sends
 *    (same chat + same text within 60s, the earliest copy is kept), manual delete list.
 *  - A hit must carry a chat NAME. Raw chat ids are never returned; unknown name → row dropped.
 *  - Message text: phone numbers and secrets (API keys, tokens, passwords, DB URLs) → [redacted] (Mike, Dec 16 2026).
 *  - Search is hybrid (Mike, Dec 16 2026): word hits (FTS, every word must be in the visible text) + meaning
 *    hits (wa_search's searchSemantic on messages_vec, asked for SEMANTIC_K neighbours because most top
 *    neighbours sit in chats that aren't allowed; every one still goes through rowToHit). Merged with
 *    wa_search's mergeResults (both > word > meaning). body.mode = 'hybrid' (default) | 'fts' | 'semantic'.
 *  - The token is never logged. Every call (incl. rejected ones) is logged as one JSON line.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { IncomingMessage, ServerResponse } from 'http';
import { isVecEnabled } from './db';
import { searchSemantic, mergeResults } from './tools/wa-search';

export const MARKO_SEARCH_PATH = '/plugins/wa-archive/marko/search';
export const MARKO_CONVERSATION_PATH = '/plugins/wa-archive/marko/conversation';
const CONV_DEFAULT = 10;
const CONV_MAX = 25;
const DUP_WINDOW_MS = 60_000;
const MAX_BODY = 16 * 1024;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MAX_QUERY_LEN = 500;
const SEMANTIC_K = 1000;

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
  /**
   * Meaning search: returns archive message ids, nearest first. Default = wa_search's searchSemantic with
   * k = SEMANTIC_K (null when sqlite-vec / the embeddings key is unavailable). Tests inject a fake.
   */
  semantic?: (query: string, k: number, fromTs: number | null, toTs: number | null) => Promise<string[] | null>;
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
export interface AllowEntry { source: 'whatsapp' | 'streams'; id: string; name?: string; force?: boolean }
export type AccessMode = 'allowlist' | 'denylist';
export interface AccessConfig { mode: AccessMode; chats: AllowEntry[]; deny: string[]; unblock: string[] }

function toEntry(e: any): AllowEntry | null {
  if (!e || typeof e.id !== 'string') return null;
  const id = e.id.trim();
  const name = typeof e.name === 'string' ? e.name : undefined;
  const force = e.force === true;
  if (WA_GROUP_RE.test(id)) return { source: 'whatsapp', id, name, force };
  if (STREAM_ID_RE.test(id)) return { source: 'streams', id, name, force };
  return null; // anything else (DM phone numbers, @s.whatsapp.net, @lid, junk) is ignored on purpose
}

/**
 * Reads the access file. null = missing / unreadable / wrong shape (→ zero hits).
 * mode is 'denylist' only when the file says exactly "denylist"; anything else = allowlist.
 */
export function loadAccessConfig(p?: string): AccessConfig | null {
  const j = readJson(p);
  if (!j || typeof j !== 'object') return null;
  const rawChats: any[] = Array.isArray(j) ? j : Array.isArray(j.chats) ? j.chats : [];
  const chats: AllowEntry[] = [];
  for (const e of rawChats) { const x = toEntry(e); if (x) chats.push(x); }
  const deny: string[] = [];
  const rawDeny: any[] = !Array.isArray(j) && Array.isArray(j.deny) ? j.deny : [];
  for (const d of rawDeny) {
    const id = typeof d === 'string' ? d : d?.id;
    if (typeof id === 'string' && id.trim()) deny.push(id.trim());
  }
  // unblock: ids an owner explicitly opened (Guy, Dec 16 2026). Overrides ONLY the built-in / private-groups.md /
  // exclusions.json denylist, never the file's own deny array. Only WA group / stream ids count.
  const unblock: string[] = [];
  const rawUnblock: any[] = !Array.isArray(j) && Array.isArray(j.unblock) ? j.unblock : [];
  for (const u of rawUnblock) {
    const id = (typeof u === 'string' ? u : u?.id);
    if (typeof id === 'string' && (WA_GROUP_RE.test(id.trim()) || STREAM_ID_RE.test(id.trim()))) unblock.push(id.trim());
  }
  const mode: AccessMode = !Array.isArray(j) && j.mode === 'denylist' ? 'denylist' : 'allowlist';
  return { mode, chats, deny, unblock };
}

export function loadAllowlist(p?: string): AllowEntry[] {
  return loadAccessConfig(p)?.chats || [];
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

const PHONE_RE = /\+?\d[\d\s\-().]{6,}\d/g;

/** Sender is ALWAYS a display name, never a phone number / jid (Mike, Dec 16 2026). */
export function displaySender(raw: string | null | undefined, direction: string | null | undefined, botName: string): string {
  let s = String(raw || '').trim();
  if (direction === 'outbound' && (!s || s === 'Me')) return botName || 'Nymeria';
  s = s.replace(/\S+@(lid|s\.whatsapp\.net|g\.us)\b/g, ' ');   // jids
  s = s.replace(/\(\s*\+?[\d\s\-().]{6,}\)/g, ' ');            // "Mike (+972 54-...)"
  s = s.replace(PHONE_RE, ' ');                                      // bare phones
  s = s.replace(/[\s()\-–|,:]+$/g, '').replace(/^[\s()\-–|,:]+/g, '').replace(/\s{2,}/g, ' ').trim();
  if (!s || looksLikeId(s) || !/\p{L}/u.test(s)) return 'Unknown';
  return s;
}

// ── redaction of message text (Mike, Dec 16 2026) ─────────────────────────
const R = '[redacted]';
const SECRET_PATTERNS: RegExp[] = [
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?):\/\/[^\s:@\/]+:[^\s@\/]+@[^\s"'<>]+/gi, // DB URLs with user:pass
  /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_\-]{16,}/g,          // OpenAI / Anthropic / Stripe
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_\-]{16,}/g,
  /\bxox[abposr]-[A-Za-z0-9\-]{10,}/g,                              // Slack
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,                                 // AWS key id
  /\bAIza[0-9A-Za-z_\-]{30,}/g,                                     // Google API key
  /\bya29\.[0-9A-Za-z_\-]{20,}/g,                                   // Google OAuth access token
  /\b1\/\/0[0-9A-Za-z_\-]{30,}/g,                                   // Google refresh token
  /\b(?:npg|mdp|jbky|shpat|rk_live|pk_live|whsec|EAA[A-Za-z]{1,4})[_.]?[A-Za-z0-9]{16,}/g, // Neon, md.page, Ahrefs MCP, Meta, ...
  /\beyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}/g, // JWT
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
];
// "password: x", "api_key=x", "token - x", "Bearer x", "סיסמה: x" → keep the label, hide the value.
const LABELLED_SECRET_RE =
  /\b((?:api[_\- ]?key|apikey|secret(?:[_\- ]?key)?|client[_\- ]?secret|access[_\- ]?token|refresh[_\- ]?token|auth[_\- ]?token|token|password|passwd|pwd|passcode|pin|otp|totp(?:[_\- ]?seed)?)["']?\s*(?:[:=]|=>)\s*["']?)([^\s"'`,;]{4,})/gi;
const BEARER_RE = /\b(Bearer\s+)([A-Za-z0-9_\-.~+\/=]{12,})/g;
const HEB_LABELLED_RE = /((?:סיסמה|סיסמא|טוקן)\s*[:=]\s*)([^\s"'`,;]{4,})/g;
// Long mixed-case base64-ish blobs (40+ chars with upper, lower and digits). Lowercase hex (git SHAs) and UUIDs survive.
// No "/" in the class, so file paths (memory/projects/x_P3M.json) survive.
const BLOB_RE = /(?<![A-Za-z0-9_\-\/.?&=%])(?=[A-Za-z0-9_\-+=]*[A-Z])(?=[A-Za-z0-9_\-+=]*[a-z])(?=[A-Za-z0-9_\-+=]*\d)[A-Za-z0-9_\-+=]{40,}(?![A-Za-z0-9_\-\/.])/g;

const JID_RE = /\b\d{6,}@(?:s\.whatsapp\.net|lid|c\.us)\b/g;
const MENTION_RE = /(^|[^\w.@])@\+?\d{8,22}(?!\d)/gm;
const PHONE_CAND_RE = /(?<![\w.\/#=:-])(\+|00)?\(?\d[\d \-().\u00a0]{6,20}\d(?![\w\/])/g;

function isPhone(raw: string): boolean {
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 9 || digits.length > 15) return false;
  if (/^\d{4}[-.\/]\d{1,2}[-.\/]\d{1,2}/.test(raw.trim())) return false;      // dates 2026-12-16
  if (/^\d{1,2}[.\/]\d{1,2}[.\/]\d{2,4}/.test(raw.trim())) return false;      // 16.12.2026
  const t = raw.trim();
  if (t.startsWith('+') || t.startsWith('00')) return true;                    // international
  if (/^972\d{8,9}$/.test(digits)) return true;                                // Israel without +
  if (/^0(?:5\d|[2-4]|[89]|7\d)\d{7}$/.test(digits)) return true;              // Israel local 05x / 0x / 07x
  if (/^44\d{10}$/.test(digits)) return true;                                  // UK without +
  if (/^(?:\(\d{3}\) ?|\d{3}-)\d{3}-\d{4}$/.test(t)) return true;              // US (212) 555-1234 / 212-555-1234

  return false; // bare digit runs (campaign / ad / account ids) stay
}

/** Mask phone numbers and secrets in message text. */
export function redactText(text: string): string {
  if (!text) return text;
  let t = text;
  for (const re of SECRET_PATTERNS) t = t.replace(re, R);
  t = t.replace(LABELLED_SECRET_RE, (m, label: string, val: string) => (val === R || /^(manager|reset|policy|protected|required|expired|is|was|the|for|a|an)$/i.test(val) ? m : `${label}${R}`));
  t = t.replace(BEARER_RE, (_m, label: string) => `${label}${R}`);
  t = t.replace(HEB_LABELLED_RE, (_m, label: string) => `${label}${R}`);
  t = t.replace(BLOB_RE, R);
  t = t.replace(JID_RE, R);
  // WhatsApp @mentions: "@<lid or phone>" anywhere, incl. the very start of a message (Mike, Dec 16 2026).
  // Lids (14-15 digits) don't look like phones, so isPhone() let them through.
  t = t.replace(MENTION_RE, (_m, pre: string) => `${pre}${R}`);
  t = t.replace(PHONE_CAND_RE, (m) => (isPhone(m) ? R : m));
  t = t.replace(/@\[redacted\]/g, R);
  return t;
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
  /** Search only: 'word' (all words found), 'meaning' (semantic neighbour), 'both'. */
  match?: 'word' | 'meaning' | 'both';
}

export type SearchMode = 'hybrid' | 'fts' | 'semantic';
export interface SearchInput { query: string; limit?: number; from_date?: string; to_date?: string; chat?: string; mode?: SearchMode }

interface Ctx {
  db: any;
  allowed: Map<string, AllowEntry>;
  deny: Set<string>;
  deleted: Set<string>;
  nameFor: (chatId: string, rowName?: string | null, envSubject?: string) => string | null;
  neighbours: any;
}

/** (Allowlist | every group+stream in the DB) minus denylist, names, delete list. null = nothing is allowed. */
function buildContext(o: MarkoSearchOptions): Ctx | null {
  const cfg = loadAccessConfig(o.allowlistPath);
  if (!cfg) return null;
  if (cfg.mode === 'allowlist' && cfg.chats.length === 0) return null;
  const deny = loadDenylist(o);
  for (const id of cfg.unblock) deny.delete(id);
  for (const id of cfg.deny) deny.add(id);
  const deleted = loadDeletedIds(o.deletedIdsPath);

  // Allowed set after the denylist; names from live sources.
  const waNames = readJson(o.waGroupNamesPath) || {};
  const streamsAllowed = readJson(o.streamsAccessPath)?.allowed || {};
  const db = o.getDb();
  const allowed = new Map<string, AllowEntry>();
  if (cfg.mode === 'denylist') {
    // Every WA group and every Streams stream the archive has, now and in the future. Only streamsAi rows
    // count as streams: legacy WhatsApp session-UUID rows look like uuids too and must not become "streams".
    const rows = db.prepare(
      `SELECT DISTINCT chat_id, channel FROM messages WHERE chat_id LIKE '%@g.us' OR channel = 'streamsAi'`
    ).all() as any[];
    for (const r of rows) {
      const id = String(r.chat_id || '');
      if (WA_GROUP_RE.test(id)) allowed.set(id, { source: 'whatsapp', id });
      else if (r.channel === 'streamsAi' && STREAM_ID_RE.test(id)) allowed.set(id, { source: 'streams', id });
    }
  }
  // Explicit entries: the whole list in allowlist mode; name hints + force flags in denylist mode.
  for (const e of cfg.chats) allowed.set(e.id, e);
  for (const id of deny) allowed.delete(id);
  if (allowed.size === 0) return null;

  const ids = [...allowed.keys()];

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
  const neighbours = db.prepare(
    `SELECT rowid AS rid, content, timestamp FROM messages
      WHERE chat_id = ? AND timestamp >= ? AND timestamp <= ? AND rowid != ?`
  );
  return { db, allowed, deny, deleted, nameFor, neighbours };
}

const SESSION_OK = (sk: string | null | undefined) =>
  !sk || (!/^agent:[^:]*:subagent:/.test(sk) && !sk.includes(':cron:'));

/**
 * Every per-row safety rule shared by search and conversation. Returns null when the row must never be shown:
 * sub-agent/cron session, deleted, empty after cleanup, cron prompt, not on the allowlist (incl. legacy envelope),
 * denylisted, nameless chat, test chat, manual delete list, duplicate send within 60s.
 */
function rowToHit(o: MarkoSearchOptions, ctx: Ctx, r: any): { hit: Hit; chatId: string } | null {
  if (!SESSION_OK(r.session_key)) return null;
  let meta: any = {};
  try { meta = r.metadata ? JSON.parse(r.metadata) : {}; } catch { meta = {}; }
  if (meta && (meta.deleted === true || meta.isDeleted === true)) return null;

  const text = cleanText(r.content);
  if (!text) return null;
  if (/^\[cron:[0-9a-f-]+/i.test(text)) return null; // cron prompt turns, not chat messages
  const shown = redactText(text);

  // Real chat id: stored one, or the envelope's for legacy session-UUID rows.
  let chatId: string = r.chat_id;
  let env: ReturnType<typeof envelopeInfo> = {};
  if (!ctx.allowed.has(chatId)) {
    env = envelopeInfo(r.content);
    if (!env.chatId || !ctx.allowed.has(env.chatId)) return null;
    chatId = env.chatId;
  }
  if (ctx.deny.has(chatId)) return null;
  const entry = ctx.allowed.get(chatId)!;
  const name = ctx.nameFor(chatId, r.chat_name, env.subject || envelopeInfo(r.content).subject || meta.streamTitle);
  if (!name) return null;
  if (TEST_NAME_RE.test(name) && !entry.force) return null; // force (explicit entry) skips only this check

  // Manual delete list: archive row id, WhatsApp message id (metadata / envelope), Streams message id.
  const waMsgId: string | undefined = meta.messageId || meta.message_id || (r.content || '').match(/"message_id"\s*:\s*"([^"]+)"/)?.[1];
  if (ctx.deleted.has(r.id) || (waMsgId && ctx.deleted.has(waMsgId)) || (meta.streamsMessageId && ctx.deleted.has(meta.streamsMessageId))) return null;

  // Duplicate sends: same chat + same text within 60s → keep only the earliest copy.
  const near = ctx.neighbours.all(r.chat_id, r.timestamp - DUP_WINDOW_MS, r.timestamp, r.rid) as any[];
  if (near.some((n) => (n.timestamp < r.timestamp || (n.timestamp === r.timestamp && n.rid < r.rid)) && cleanText(n.content) === text)) return null;

  return {
    chatId,
    hit: {
      id: r.id,
      source: entry.source,
      chat: name,
      sender: displaySender(r.sender_name || env.sender, r.direction, o.botName || 'Nymeria'),
      time_iso: new Date(r.timestamp).toISOString(),
      time_israel: israelTime(r.timestamp),
      text: shown,
    },
  };
}

const ROW_COLS = `m.rowid AS rid, m.id, m.chat_id, m.chat_name, m.chat_type, m.sender_name, m.timestamp, m.content,
            m.direction, m.channel, m.session_key, m.metadata`;
const LEGACY_GLOB = `'[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-*'`;

async function defaultSemantic(o: MarkoSearchOptions, query: string, k: number, fromTs: number | null, toTs: number | null): Promise<string[] | null> {
  if (!isVecEnabled()) return null;
  const rows = await searchSemantic(o.getDb(), query, { limit: k, k, fromTs, toTs });
  return rows.map((r) => r.message_id);
}

export async function runMarkoSearch(o: MarkoSearchOptions, input: SearchInput): Promise<{ results: Hit[]; total: number; mode?: SearchMode; note?: string }> {
  const ctx = buildContext(o);
  if (!ctx) return { results: [], total: 0, note: 'no chats on the allowlist' };
  const { db, allowed } = ctx;
  const ids = [...allowed.keys()];
  const waIds = ids.filter((id) => allowed.get(id)!.source === 'whatsapp');

  const limit = Math.max(1, Math.min(Number(input.limit) || DEFAULT_LIMIT, MAX_LIMIT));
  const mode: SearchMode = input.mode === 'fts' || input.mode === 'semantic' ? input.mode : 'hybrid';
  const { fts, terms } = toFtsQuery(input.query);
  if (!fts) return { results: [], total: 0, note: 'empty query' };

  const fromTs = parseDateInput(input.from_date);
  const toTs = parseDateInput(input.to_date);
  const fromN = typeof fromTs === 'number' ? fromTs : null;
  const toN = typeof toTs === 'number' ? toTs : null;
  const chatFilter = typeof input.chat === 'string' && input.chat.trim() ? input.chat.trim().toLowerCase() : null;
  const passesChat = (h: Hit) => !chatFilter || h.chat.toLowerCase().includes(chatFilter);

  // ── word hits (FTS) ──
  type Tagged = { message_id: string; hit: Hit };
  const word: Tagged[] = [];
  if (mode !== 'semantic') {
    const params: any[] = [fts];
    let where = '';
    // Direct chat match, OR legacy session-UUID rows whose envelope names an allowed WA group.
    const inPh = ids.map(() => '?').join(',');
    const legacy = waIds.map(() => `m.content LIKE ?`).join(' OR ');
    where += ` AND (m.chat_id IN (${inPh})${legacy ? ` OR (m.chat_id GLOB ${LEGACY_GLOB} AND (${legacy}))` : ''})`;
    params.push(...ids, ...waIds.map((id) => `%"${id}"%`));
    // DMs: structurally impossible. The allowlist only accepts @g.us group ids and Streams stream ids, so a
    // phone/@lid/@s.whatsapp.net chat can never match. (chat_type is NOT trusted: some group rows are
    // mislabeled 'direct' by the sub-agent importer path, and those are dropped by the session filter.)
    where += ` AND (m.session_key IS NULL OR (m.session_key NOT LIKE 'agent:%:subagent:%' AND m.session_key NOT LIKE '%:cron:%'))`;
    if (fromN !== null) { where += ' AND m.timestamp >= ?'; params.push(fromN); }
    if (toN !== null) { where += ' AND m.timestamp <= ?'; params.push(toN); }

    const over = Math.min(limit * 10, 1000);
    const rows = db.prepare(
      `SELECT ${ROW_COLS}
         FROM messages_fts f JOIN messages m ON m.rowid = f.rowid
        WHERE messages_fts MATCH ? ${where}
        ORDER BY rank LIMIT ${over}`
    ).all(...params) as any[];
    for (const r of rows) {
      if (word.length >= limit) break;
      const got = rowToHit(o, ctx, r);
      if (!got) continue;
      const low = got.hit.text.toLowerCase();
      if (!terms.every((t) => low.includes(t))) continue; // matched only inside envelope/sender metadata
      if (!passesChat(got.hit)) continue;
      word.push({ message_id: r.id, hit: got.hit });
    }
  }

  // ── meaning hits (wa_search's searchSemantic, then the same per-row safety) ──
  // No "every word must appear" check here: a meaning hit usually doesn't contain the query words.
  const meaning: Tagged[] = [];
  let semanticNote: string | undefined;
  if (mode !== 'fts') {
    let nearIds: string[] | null = null;
    try {
      nearIds = await (o.semantic ? o.semantic(input.query, SEMANTIC_K, fromN, toN) : defaultSemantic(o, input.query, SEMANTIC_K, fromN, toN));
    } catch {
      nearIds = null;
    }
    if (nearIds === null) semanticNote = 'meaning search unavailable, word hits only';
    else if (nearIds.length) {
      const byId = new Map<string, any>();
      for (let i = 0; i < nearIds.length; i += 400) {
        const chunk = nearIds.slice(i, i + 400);
        const rs = db.prepare(`SELECT ${ROW_COLS} FROM messages m WHERE m.id IN (${chunk.map(() => '?').join(',')})`).all(...chunk) as any[];
        for (const r of rs) byId.set(r.id, r);
      }
      for (const id of nearIds) {
        if (meaning.length >= limit) break;
        const r = byId.get(id);
        if (!r) continue;
        if (fromN !== null && r.timestamp < fromN) continue;
        if (toN !== null && r.timestamp > toN) continue;
        const got = rowToHit(o, ctx, r);
        if (!got || !passesChat(got.hit)) continue;
        meaning.push({ message_id: r.id, hit: got.hit });
      }
    }
  }

  const wordIds = new Set(word.map((w) => w.message_id));
  const meaningIds = new Set(meaning.map((w) => w.message_id));
  const merged = mergeResults(word, meaning, limit);
  const results = merged.map(({ message_id, hit }) => ({
    ...hit,
    match: (wordIds.has(message_id) && meaningIds.has(message_id) ? 'both' : wordIds.has(message_id) ? 'word' : 'meaning') as Hit['match'],
  }));
  const out: { results: Hit[]; total: number; mode: SearchMode; note?: string } = { results, total: results.length, mode };
  if (semanticNote) out.note = semanticNote;
  return out;
}

// ── conversation around a hit ──────────────────────────────────────────────
export interface ConversationInput { id: string; before?: number; after?: number }
export type ConvHit = Hit & { is_hit: boolean };

function clampCount(v: any): number {
  if (v === undefined || v === null || v === '') return CONV_DEFAULT;
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return CONV_DEFAULT;
  return Math.max(0, Math.min(n, CONV_MAX));
}

/**
 * Messages around a search hit, oldest first, same fields as search + is_hit.
 * Returns null (→ 404) when the id is unknown OR the row would never appear in search (chat not on the
 * allowlist, private, DM, deleted, sub-agent, ...). Both cases look identical to the caller on purpose.
 */
export function runMarkoConversation(o: MarkoSearchOptions, input: ConversationInput): { results: ConvHit[]; total: number } | null {
  const ctx = buildContext(o);
  if (!ctx) return null;
  const before = clampCount(input.before);
  const after = clampCount(input.after);

  const hitRow = ctx.db.prepare(`SELECT ${ROW_COLS} FROM messages m WHERE m.id = ? LIMIT 1`).get(input.id) as any;
  if (!hitRow) return null;
  const centre = rowToHit(o, ctx, hitRow);
  if (!centre) return null;
  const chatId = centre.chatId;

  // Same chat = stored chat id, the hit's own (legacy session) chat id, or legacy rows whose envelope names this chat.
  const chatIds = [...new Set([chatId, hitRow.chat_id])];
  const scope = `(m.chat_id IN (${chatIds.map(() => '?').join(',')})` +
    (ctx.allowed.get(chatId)!.source === 'whatsapp' ? ` OR (m.chat_id GLOB ${LEGACY_GLOB} AND m.content LIKE ?)` : '') + ')';
  const scopeParams: any[] = [...chatIds];
  if (ctx.allowed.get(chatId)!.source === 'whatsapp') scopeParams.push(`%"${chatId}"%`);
  const sessionSql = ` AND (m.session_key IS NULL OR (m.session_key NOT LIKE 'agent:%:subagent:%' AND m.session_key NOT LIKE '%:cron:%'))`;

  const BATCH = 100;
  const MAX_SCAN = 2000; // rows filtered out (envelopes, dups, NO_REPLY) are skipped; cap the scan
  const walk = (dir: 'before' | 'after', want: number): Hit[] => {
    const got: Hit[] = [];
    if (want === 0) return got;
    let ts = hitRow.timestamp, rid = hitRow.rid, scanned = 0;
    const cmp = dir === 'before'
      ? `(m.timestamp < ? OR (m.timestamp = ? AND m.rowid < ?))`
      : `(m.timestamp > ? OR (m.timestamp = ? AND m.rowid > ?))`;
    const order = dir === 'before' ? 'DESC' : 'ASC';
    const stmt = ctx.db.prepare(
      `SELECT ${ROW_COLS} FROM messages m WHERE ${scope}${sessionSql} AND ${cmp}
        ORDER BY m.timestamp ${order}, m.rowid ${order} LIMIT ${BATCH}`
    );
    while (got.length < want && scanned < MAX_SCAN) {
      const rows = stmt.all(...scopeParams, ts, ts, rid) as any[];
      if (rows.length === 0) break;
      for (const r of rows) {
        scanned++;
        ts = r.timestamp; rid = r.rid;
        const h = rowToHit(o, ctx, r);
        if (h && h.chatId === chatId) got.push(h.hit);
        if (got.length >= want) break;
      }
      if (rows.length < BATCH) break;
    }
    return got;
  };

  const older = walk('before', before).reverse();
  const newer = walk('after', after);
  const results: ConvHit[] = [
    ...older.map((h) => ({ ...h, is_hit: false })),
    { ...centre.hit, is_hit: true },
    ...newer.map((h) => ({ ...h, is_hit: false })),
  ];
  return { results, total: results.length };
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

type Kind = 'search' | 'conversation';

function createHandler(o: MarkoSearchOptions, kind: Kind) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const started = (o.now || Date.now)();
    const thread = header(req, 'x-marko-thread').slice(0, 200);
    const log: Record<string, any> = { time: new Date(started).toISOString(), route: kind, thread: thread || null };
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

      if (kind === 'conversation') {
        const id = typeof body?.id === 'string' ? body.id.trim() : '';
        Object.assign(log, { id: id.slice(0, 200), before: body?.before, after: body?.after });
        if (!id) return finish(400, { error: 'id is required' });
        if (id.length > 200) return finish(404, { error: 'not found' });
        for (const k of ['before', 'after']) {
          const v = body?.[k];
          if (v !== undefined && v !== null && (typeof v !== 'number' || !Number.isFinite(v))) {
            return finish(400, { error: `${k} must be a number (0-${CONV_MAX})` });
          }
        }
        const result = runMarkoConversation(o, { id, before: body.before, after: body.after });
        if (!result) return finish(404, { error: 'not found' }, { hits: 0 });
        return finish(200, result, { hits: result.total });
      }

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

      const mode = body?.mode;
      if (mode !== undefined && mode !== 'hybrid' && mode !== 'fts' && mode !== 'semantic') {
        return finish(400, { error: "mode must be 'hybrid', 'fts' or 'semantic'" });
      }
      const result = await runMarkoSearch(o, {
        query, limit: body.limit, from_date: body.from_date, to_date: body.to_date, chat: body.chat, mode,
      });
      return finish(200, result, { hits: result.total, mode: result.mode, ...(result.note ? { note: result.note } : {}) });
    } catch (err) {
      return finish(500, { error: `${kind} failed` }, { error: String((err as Error)?.message || err).slice(0, 300) });
    }
  };
}

export function createMarkoSearchHandler(o: MarkoSearchOptions) { return createHandler(o, 'search'); }
export function createMarkoConversationHandler(o: MarkoSearchOptions) { return createHandler(o, 'conversation'); }
