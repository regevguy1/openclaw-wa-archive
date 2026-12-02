/**
 * Incremental transcript sync — safety net for outbound messages that
 * bypass the plugin hook pipeline.
 *
 * WHY THIS EXISTS (root cause of the missing-outbound bug):
 *   OpenClaw has TWO outbound delivery paths:
 *     1. deliverOutboundPayloads (message tool / send API / cron delivery)
 *        → fires message_sending + message_sent plugin hooks → captured live.
 *     2. deliverWebReply (WhatsApp auto-reply — the *normal* final reply of
 *        every chat session) → calls msg.reply() directly and fires NO
 *        plugin hooks at all. agent_end doesn't fire on gateway 2026.4.x,
 *        and reply_dispatch fires at inbound time with no content.
 *   Result: final assistant replies in DMs and groups were silently missing
 *   from the archive (~50% of outbound traffic).
 *
 * HOW IT WORKS:
 *   Every `intervalMs` (60s default) we scan ~/.openclaw/agents/main/sessions/*.jsonl for
 *   files modified since the last pass, read only the new bytes (offset is
 *   persisted in the wa_sync_state table), extract text-only assistant
 *   messages from WhatsApp sessions, and insert any that the live hooks
 *   did not already capture (content-based dedup within a time window).
 */
import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { getDb, insertMessage } from './db';
import { queueEmbedding } from './embeddings';

let outboundSenderName = 'Me';
let timer: ReturnType<typeof setInterval> | null = null;

const SESSIONS_DIR = path.join(
  process.env.HOME || '~',
  '.openclaw',
  'agents',
  'main',
  'sessions'
);

/** Only import transcript entries newer than this on first encounter of a file. */
const FIRST_RUN_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

/** Per sessions dir: file -> `mtimeMs:size` seen at the end of the last pass (Dec 2 2026). */
const lastSeen = new Map<string, Map<string, string>>();

/** Content-dedup window: skip insert if same content already stored for chat within ±window. */
const DEDUP_WINDOW_MS = 30 * 60 * 1000;

export function setSyncSenderName(name: string): void {
  outboundSenderName = name;
}

function ensureStateTable(): void {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS wa_sync_state (
      file TEXT PRIMARY KEY,
      offset INTEGER NOT NULL DEFAULT 0,
      mtime INTEGER NOT NULL DEFAULT 0
    );
  `);
}

interface SessionMeta {
  sessionKey: string;
  meta: any;
}

function loadSessionMap(sessionsDir: string): Record<string, SessionMeta> {
  const mapPath = path.join(sessionsDir, 'sessions.json');
  const out: Record<string, SessionMeta> = {};
  try {
    const raw = JSON.parse(fs.readFileSync(mapPath, 'utf-8'));
    for (const [key, meta] of Object.entries(raw)) {
      const m = meta as any;
      if (m?.sessionId) out[m.sessionId] = { sessionKey: key, meta: m };
    }
  } catch {
    // sessions.json missing or unparsable — fall back to key-from-filename
  }
  return out;
}

/**
 * Extract the WhatsApp chat id from a user-message metadata block.
 * Inbound messages are injected with a "Conversation info" JSON block containing
 * `"chat_id": "..."`. This lets us resolve the chat for rotated session files
 * that are no longer present in sessions.json.
 */
function extractChatIdFromUserMessage(msg: any): string | null {
  let text: string | null = null;
  const content = msg?.content;
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    text = content
      .filter((c: any) => c?.type === 'text' && typeof c.text === 'string')
      .map((c: any) => c.text)
      .join('\n');
  }
  if (!text) return null;
  const m = text.match(/"chat_id"\s*:\s*"([^"]+)"/);
  if (m) return m[1];
  // Fallback: bracket header format `[WhatsApp <chatid> ...]`
  const b = text.match(/\[WhatsApp\s+(\+?[\w.@-]+)\s/);
  if (b) return b[1];
  return null;
}

function looksLikeWhatsAppChatId(chatId: string): boolean {
  return chatId.endsWith('@g.us') || chatId.endsWith('@s.whatsapp.net') || /^\+\d{7,15}$/.test(chatId);
}

function extractAssistantText(msg: any): string | null {
  const content = msg?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  // Extract text blocks, skipping thinking and tool-call blocks.
  // We no longer skip the entire message when tool calls are present —
  // the final reply text IS delivered via deliverWebReply (no hooks) and
  // needs to be captured here. Content-based dedup prevents double-archiving
  // if the hook path also captured it.
  const texts = content
    .filter((c: any) => c?.type === 'text' && typeof c.text === 'string')
    .map((c: any) => c.text);
  const joined = texts.join('\n').trim();
  return joined || null;
}

function isNonDeliverable(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (t === 'NO_REPLY' || t === 'HEARTBEAT_OK') return true;
  // Replies that merely end with NO_REPLY are also suppressed by the gateway
  if (/(^|\s)NO_REPLY\s*$/.test(t)) return true;
  return false;
}

/** Content dedup: has this exact text already been archived for this chat near this time? */
function alreadyArchived(chatId: string, content: string, ts: number): boolean {
  const row = getDb()
    .prepare(
      `SELECT 1 FROM messages
       WHERE chat_id = @chat_id AND direction = 'outbound'
         AND timestamp BETWEEN @lo AND @hi
         AND content = @content
       LIMIT 1`
    )
    .get({ chat_id: chatId, content, lo: ts - DEDUP_WINDOW_MS, hi: ts + DEDUP_WINDOW_MS });
  return !!row;
}

function syncFile(
  filePath: string,
  sessionId: string,
  mapped: SessionMeta | undefined
): { imported: number } {
  const db = getDb();
  const stat = fs.statSync(filePath);
  const state = db
    .prepare(`SELECT offset, mtime FROM wa_sync_state WHERE file = ?`)
    .get(filePath) as { offset: number; mtime: number } | undefined;

  let offset = state?.offset ?? 0;
  const firstRun = !state;
  if (offset > stat.size) offset = 0; // file truncated/replaced — rescan (dedup keeps it idempotent)
  if (offset === stat.size) {
    db.prepare(
      `INSERT INTO wa_sync_state(file, offset, mtime) VALUES(?, ?, ?)
       ON CONFLICT(file) DO UPDATE SET mtime = excluded.mtime`
    ).run(filePath, offset, stat.mtimeMs);
    return { imported: 0 };
  }

  const fd = fs.openSync(filePath, 'r');
  let chunk: Buffer;
  try {
    chunk = Buffer.alloc(stat.size - offset);
    fs.readSync(fd, chunk, 0, chunk.length, offset);
  } finally {
    fs.closeSync(fd);
  }
  const text = chunk.toString('utf-8');
  // Only process complete lines; leave a trailing partial line for next pass
  const lastNewline = text.lastIndexOf('\n');
  const usable = lastNewline === -1 ? '' : text.slice(0, lastNewline + 1);
  const newOffset = offset + Buffer.byteLength(usable, 'utf-8');

  const sessionKey = mapped?.sessionKey || sessionId;
  const sessionMeta = mapped?.meta || null;

  let imported = 0;
  if (usable) {
    const keyParts = sessionKey.split(':');
    const mappedChatId =
      sessionMeta?.groupId ||
      sessionMeta?.deliveryContext?.to ||
      (sessionKey.includes('whatsapp') ? keyParts[4] : '') ||
      '';
    const chatName = sessionMeta?.subject || sessionMeta?.displayName || null;
    const accountId = sessionMeta?.accountId || sessionMeta?.deliveryContext?.accountId || null;
    const minTs = firstRun ? Date.now() - FIRST_RUN_LOOKBACK_MS : 0;

    // Chat id resolution: prefer sessions.json mapping; otherwise derive it
    // from the inbound-message metadata blocks inside the transcript itself
    // (rotated sessions are absent from sessions.json).
    let currentChatId: string = mappedChatId && looksLikeWhatsAppChatId(mappedChatId) ? mappedChatId : '';

    for (const line of usable.split('\n')) {
      if (!line.trim()) continue;
      let entry: any;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry?.type !== 'message') continue;
      const msg = entry.message;
      if (!msg) continue;

      if (msg.role === 'user') {
        const found = extractChatIdFromUserMessage(msg);
        if (found && looksLikeWhatsAppChatId(found)) currentChatId = found;
        continue;
      }
      if (msg.role !== 'assistant') continue;
      if (!currentChatId) continue;

      const content = extractAssistantText(msg);
      if (!content || isNonDeliverable(content)) continue;

      const ts = entry.timestamp ? new Date(entry.timestamp).getTime() : Date.now();
      if (!Number.isFinite(ts) || ts < minTs) continue;
      if (alreadyArchived(currentChatId, content, ts)) continue;

      const entryId =
        entry.id || createHash('sha1').update(`${sessionId}:${ts}:${content}`).digest('hex').slice(0, 12);
      const messageId = `sync-${sessionId}-${entryId}`;
      const chatType = currentChatId.endsWith('@g.us') ? 'group' : 'direct';

      insertMessage({
        id: messageId,
        session_key: sessionKey,
        chat_id: currentChatId,
        chat_type: chatType,
        chat_name: chatName,
        sender_id: null,
        sender_name: outboundSenderName,
        timestamp: ts,
        content,
        media_local_path: null,
        media_url: null,
        media_type: null,
        reply_to_id: null,
        is_from_me: 1,
        direction: 'outbound',
        channel: 'whatsapp',
        account_id: accountId,
        metadata: JSON.stringify({ capturedVia: 'transcript_sync' }),
        created_at: Date.now(),
      });
      queueEmbedding(messageId, content);
      imported++;
    }
  }

  db.prepare(
    `INSERT INTO wa_sync_state(file, offset, mtime) VALUES(?, ?, ?)
     ON CONFLICT(file) DO UPDATE SET offset = excluded.offset, mtime = excluded.mtime`
  ).run(filePath, newOffset, stat.mtimeMs);

  return { imported };
}

export function runTranscriptSyncOnce(sessionsDir: string = SESSIONS_DIR): number {
  ensureStateTable();
  if (!fs.existsSync(sessionsDir)) return 0;
  const db = getDb();
  const sessionMap = loadSessionMap(sessionsDir);
  let total = 0;

  const files = fs
    .readdirSync(sessionsDir)
    .filter((f) => f.endsWith('.jsonl') && !f.includes('trajectory'));

  // Dec 2 2026: only re-read files whose mtime/size changed since the last pass. The in-memory
  // fingerprint skips the per-file SQLite lookup for the ~all files that did not change; after a
  // restart the map is empty, so the first pass falls back to wa_sync_state (offset + mtime) and
  // catches up everything written but not archived (test/test-sync-catchup.js).
  const cache = lastSeen.get(sessionsDir) || new Map<string, string>();
  lastSeen.set(sessionsDir, cache);
  const live = new Set<string>();
  const stateQ = db.prepare(`SELECT mtime FROM wa_sync_state WHERE file = ?`);

  for (const file of files) {
    const filePath = path.join(sessionsDir, file);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      continue;
    }
    live.add(filePath);
    const fp = `${stat.mtimeMs}:${stat.size}`;
    if (cache.get(filePath) === fp) continue; // unchanged since the last pass
    const state = stateQ.get(filePath) as { mtime: number } | undefined;
    if (state && state.mtime >= stat.mtimeMs) { cache.set(filePath, fp); continue; } // unchanged

    const sessionId = file.replace('.jsonl', '');
    try {
      total += syncFile(filePath, sessionId, sessionMap[sessionId]).imported;
      cache.set(filePath, fp);
    } catch (err) {
      console.error(`[wa-archive] transcript sync error for ${file}:`, err);
    }
  }

  if (cache.size > live.size) for (const k of cache.keys()) if (!live.has(k)) cache.delete(k); // deleted/rotated files

  if (total > 0) {
    console.log(`[wa-archive] transcript sync imported ${total} outbound message(s)`);
  }
  return total;
}

// Dec 2 2026 (Netanel): 15s -> 60s. 15s (2ec3625, Jul 27) shrank the crash window, but a crash loses
// nothing: the next start resumes from the wa_sync_state offset (proven in test/test-sync-catchup.js),
// plus the shutdown flush below. 60s just delays archiving of auto-replies by up to a minute.
export const DEFAULT_SYNC_INTERVAL_MS = 60_000;
export function startTranscriptSync(intervalMs: number = DEFAULT_SYNC_INTERVAL_MS): void {
  if (timer) return;
  // First pass shortly after startup, then periodic
  const initial = setTimeout(() => {
    try {
      runTranscriptSyncOnce();
    } catch (err) {
      console.error('[wa-archive] transcript sync failed:', err);
    }
  }, 10_000);
  (initial as any).unref?.();

  timer = setInterval(() => {
    try {
      runTranscriptSyncOnce();
    } catch (err) {
      console.error('[wa-archive] transcript sync failed:', err);
    }
  }, intervalMs);
  (timer as any).unref?.();
  console.log(`[wa-archive] transcript sync started (every ${Math.round(intervalMs / 1000)}s)`);
}

export function stopTranscriptSync(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  // Flush: run one final sync pass before shutdown to minimize the crash window
  try {
    const flushed = runTranscriptSyncOnce();
    if (flushed > 0) {
      console.log(`[wa-archive] shutdown flush: imported ${flushed} message(s)`);
    }
  } catch (err) {
    console.error('[wa-archive] shutdown flush failed:', err);
  }
}
