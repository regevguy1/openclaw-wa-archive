import { randomUUID } from 'crypto';
import { insertMessage, updateMessageContent, hasRecentOutbound } from './db';
import { queueEmbedding } from './embeddings';
import { queueMediaDownload } from './media';
import { attachUsageToMessage } from './costs';

let outboundSenderName = 'Me';

/** Debug logging for hook diagnostics */
function debugLog(hook: string, chatId: string, contentPreview?: string): void {
  const preview = contentPreview ? contentPreview.slice(0, 60).replace(/\n/g, ' ') : '(no content)';
  console.log(`[wa-archive] ${hook} fired: chat=${chatId} content="${preview}..."`);
}

export function setOutboundSenderName(name: string): void {
  outboundSenderName = name;
}

/** Channels we archive. Add new channels here to extend coverage. */
const SUPPORTED_CHANNELS = new Set(['whatsapp', 'slack']);

/** Derive whether a chat ID represents a group */
function deriveIsGroup(chatId: string | undefined, metadata: any, ctx: any): boolean {
  if (metadata.isGroup === true || ctx.isGroup === true) return true;
  if (chatId && chatId.endsWith('@g.us')) return true; // WhatsApp groups
  // Slack: channels (C*) are group-like, DMs (D*) are direct
  if (chatId && /^C[A-Z0-9]+$/.test(chatId)) return true;
  return false;
}

/** Resolve the chat ID from event context */
function resolveChatId(ctx: any, metadata: any, fallback: string | undefined): string {
  return metadata.groupId || metadata.originatingTo || ctx.conversationId || fallback || '';
}

/** Resolve chat name from all available metadata fields */
function resolveChatName(metadata: any, ctx: any): string | null {
  return metadata.groupName || metadata.groupSubject || metadata.subject
    || ctx.groupName || ctx.groupSubject || ctx.subject
    || metadata.contactName || ctx.contactName || null;
}

export function handleMessageReceived(event: any): void {
  try {
    const ctx = event?.context || event;
    const metadata = ctx.metadata || event.metadata || {};
    const channelId = ctx.channelId || ctx.channel || metadata.channel || metadata.provider || 'whatsapp';
    const chatId = resolveChatId(ctx, metadata, ctx.from || event.from);
    debugLog('message_received', chatId, ctx.content || ctx.body || event.content);
    // Skip channels we don't archive
    if (channelId && !SUPPORTED_CHANNELS.has(channelId)) return;

    const messageId = ctx.messageId || ctx.id || event.messageId || randomUUID();
    const isGroup = deriveIsGroup(chatId, metadata, ctx);
    const chatType = isGroup ? 'group' : 'direct';

    insertMessage({
      id: messageId,
      session_key: ctx.sessionKey || event.sessionKey || null,
      chat_id: chatId,
      chat_type: chatType,
      chat_name: resolveChatName(metadata, ctx),
      sender_id: metadata.senderE164 || ctx.from || event.from || null,
      sender_name: metadata.senderName || metadata.pushName || null,
      timestamp: ctx.timestamp || event.timestamp || Date.now(),
      content: ctx.content || ctx.body || event.content || null,
      media_local_path: null,
      media_url: metadata.mediaUrl || null,
      media_type: metadata.mediaType || null,
      reply_to_id: metadata.quotedMessageId || null,
      is_from_me: 0,
      direction: 'inbound',
      channel: channelId || 'whatsapp',
      account_id: ctx.accountId || null,
      metadata: Object.keys(metadata).length > 0 ? JSON.stringify(metadata) : null,
      created_at: Date.now(),
    });

    // Queue embedding generation
    const content = ctx.content || ctx.body;
    if (content) {
      queueEmbedding(messageId, content);
    }

    // Queue media download if present
    if (metadata.mediaUrl) {
      queueMediaDownload(messageId, metadata.mediaUrl, metadata.mediaType);
    }
  } catch (err) {
    console.error('[wa-archive] Error processing received message:', err);
  }
}

/**
 * Handle outbound messages via message_sent (api.on legacy path).
 * Kept for backward compatibility — message_sending hook is the primary capture path.
 */
export function handleMessageSent(event: any, hookCtx?: any): void {
  try {
    const ctx = event?.context || event;
    const metadata = ctx.metadata || event.metadata || {};
    // Nov 15 2026: core passes channelId in the 2nd (ctx) arg, not in the event.
    // Ignoring it made every non-WhatsApp send (e.g. streams-ai cron posts) land as channel='whatsapp'.
    const channelId = hookCtx?.channelId || ctx.channelId || ctx.channel || metadata.channel || metadata.provider || 'whatsapp';
    const chatId = resolveChatId(ctx, metadata, ctx.to || event.to);
    debugLog('message_sent', chatId, ctx.content || ctx.body || event.content);
    if (channelId && !SUPPORTED_CHANNELS.has(channelId)) return;
    if (ctx.success === false) return;

    // Dedup: message_sending (primary path) fires just before delivery and
    // inserts this same message with a random UUID. message_sent then fires
    // with the real channel message ID — a different ID — so INSERT OR IGNORE
    // does NOT prevent the duplicate. Skip if already captured recently.
    const dedupContent = ctx.content || ctx.body || event.content;
    if (dedupContent && hasRecentOutbound(chatId, dedupContent, 30000)) {
      debugLog('message_sent:DEDUP', chatId, dedupContent);
      return;
    }

    const messageId = ctx.messageId || ctx.id || event.messageId || randomUUID();
    const isGroup = deriveIsGroup(chatId, metadata, ctx);
    const chatType = isGroup ? 'group' : 'direct';

    // INSERT OR IGNORE — if message_sending already captured this, skip
    insertMessage({
      id: messageId,
      session_key: ctx.sessionKey || event.sessionKey || null,
      chat_id: chatId,
      chat_type: chatType,
      chat_name: resolveChatName(metadata, ctx),
      sender_id: null,
      sender_name: outboundSenderName,
      timestamp: ctx.timestamp || event.timestamp || Date.now(),
      content: ctx.content || ctx.body || event.content || null,
      media_local_path: null,
      media_url: null,
      media_type: null,
      reply_to_id: null,
      is_from_me: 1,
      direction: 'outbound',
      channel: channelId || 'whatsapp',
      account_id: ctx.accountId || null,
      metadata: null,
      created_at: Date.now(),
    });

    const content = ctx.content || ctx.body;
    if (content) {
      queueEmbedding(messageId, content);
    }
  } catch (err) {
    console.error('[wa-archive] Error processing sent message:', err);
  }
}

/**
 * Handle outbound messages via message_sending plugin hook.
 * This fires BEFORE delivery for ALL outbound messages (regular replies + message tool).
 * Primary capture path for outbound messages.
 */
export function handleMessageSending(
  event: { to: string; content: string; metadata?: Record<string, unknown> },
  ctx: { channelId: string; accountId?: string; conversationId?: string; sessionKey?: string }
): void {
  try {
    debugLog('message_sending', event.to || ctx.conversationId || '?', event.content);
    if (ctx.channelId && !SUPPORTED_CHANNELS.has(ctx.channelId)) return;

    const content = event.content;
    if (!content || content.trim() === 'NO_REPLY' || content.trim() === 'HEARTBEAT_OK') return;

    const messageId = randomUUID();
    const chatId = event.to || ctx.conversationId || '';
    const isGroup = chatId.endsWith('@g.us');
    const chatType = isGroup ? 'group' : 'direct';
    const sessionKey = ctx.sessionKey || (ctx as any).sessionKey || null;

    insertMessage({
      id: messageId,
      session_key: sessionKey,
      chat_id: chatId,
      chat_type: chatType,
      chat_name: (event.metadata?.groupName || event.metadata?.groupSubject || event.metadata?.subject || null) as string | null,
      sender_id: null,
      sender_name: outboundSenderName,
      timestamp: Date.now(),
      content,
      media_local_path: null,
      media_url: null,
      media_type: null,
      reply_to_id: null,
      is_from_me: 1,
      direction: 'outbound',
      channel: ctx.channelId || 'whatsapp',
      account_id: ctx.accountId || null,
      metadata: null,
      created_at: Date.now(),
    });

    queueEmbedding(messageId, content);

    // Attach accumulated LLM usage to this outbound message
    if (sessionKey) {
      attachUsageToMessage(messageId, sessionKey);
    }
  } catch (err) {
    console.error('[wa-archive] Error processing sending message:', err);
  }
}

/**
 * Fallback capture via reply_dispatch hook.
 * This fires when the gateway dispatches a reply, before channel-specific delivery.
 * Acts as safety net if message_sending doesn't fire for some code paths.
 */
export function handleReplyDispatch(event: any, ctx: any): void {
  try {
    // Deep debug: log raw event/ctx structure to diagnose DM reply hook gaps
    try {
      const eventKeys = event ? Object.keys(event) : [];
      const ctxKeys = ctx ? Object.keys(ctx) : [];
      console.log(`[wa-archive] reply_dispatch RAW: eventKeys=[${eventKeys.join(',')}] ctxKeys=[${ctxKeys.join(',')}]`);
      if (event) {
        console.log(`[wa-archive] reply_dispatch event dump: ${JSON.stringify(event, null, 0).slice(0, 500)}`);
      }
      if (ctx) {
        console.log(`[wa-archive] reply_dispatch ctx dump: ${JSON.stringify(ctx, null, 0).slice(0, 500)}`);
      }
    } catch (logErr) {
      console.log(`[wa-archive] reply_dispatch debug log error: ${logErr}`);
    }

    const channel = ctx?.channelId || event?.channelId;
    if (channel && !SUPPORTED_CHANNELS.has(channel)) return;

    // Expanded field extraction — cover more gateway event shapes
    const content = event?.content || event?.text || event?.body
      || event?.message || ctx?.content || ctx?.text || ctx?.body || ctx?.message;
    const to = event?.to || ctx?.conversationId || ctx?.to
      || event?.chatId || ctx?.chatId || event?.chat_id || ctx?.chat_id
      || event?.target || ctx?.target;
    debugLog('reply_dispatch', to || '?', content);

    if (!content || content.trim() === 'NO_REPLY' || content.trim() === 'HEARTBEAT_OK') return;
    if (!to) return;

    // Dedup: skip if message_sending already captured this exact message
    if (hasRecentOutbound(to, content, 10000)) {
      debugLog('reply_dispatch:DEDUP', to, content);
      return;
    }

    const isGroup = to.endsWith?.('@g.us') || false;
    const chatType = isGroup ? 'group' : 'direct';
    const sessionKey = ctx?.sessionKey || event?.sessionKey || null;

    // Safety net insert — only reaches here if message_sending didn't capture it
    console.log(`[wa-archive] reply_dispatch SAFETY NET captured message to ${to} (${content.length} chars)`);
    insertMessage({
      id: `rd-${randomUUID()}`,
      session_key: sessionKey,
      chat_id: to,
      chat_type: chatType,
      chat_name: null,
      sender_id: null,
      sender_name: outboundSenderName,
      timestamp: Date.now(),
      content,
      media_local_path: null,
      media_url: null,
      media_type: null,
      reply_to_id: null,
      is_from_me: 1,
      direction: 'outbound',
      channel: 'whatsapp',
      account_id: ctx?.accountId || null,
      metadata: JSON.stringify({ capturedVia: 'reply_dispatch' }),
      created_at: Date.now(),
    });

    queueEmbedding(`rd-${to}-${Date.now()}`, content);

    if (sessionKey) {
      attachUsageToMessage(`rd-${to}-${Date.now()}`, sessionKey);
    }
  } catch (err) {
    console.error('[wa-archive] Error processing reply_dispatch:', err);
  }
}

/**
 * Capture outbound DM replies via agent_end hook.
 * This is the safety net for regular assistant replies that don't fire message_sending.
 * agent_end provides `messages` (the full conversation snapshot) — we extract
 * the last assistant message and archive it if not already captured.
 */
export function handleAgentEnd(
  event: { messages?: any[]; success?: boolean; durationMs?: number },
  ctx: { sessionKey?: string; channelId?: string; agentId?: string }
): void {
  try {
    if (!event.messages || !Array.isArray(event.messages)) return;
    const channelId = ctx.channelId || '';
    if (channelId && !SUPPORTED_CHANNELS.has(channelId)) return;

    // Extract session key to derive chat ID
    const sessionKey = ctx.sessionKey || '';
    // Session keys look like: agent:main:whatsapp:direct:+972547552872
    const parts = sessionKey.split(':');
    const chatId = parts[parts.length - 1] || '';
    if (!chatId) return;

    // Only capture DM replies (not groups — those already fire message_sending)
    if (chatId.endsWith('@g.us')) return;

    // Find the last assistant message in the conversation
    const lastAssistant = [...event.messages].reverse().find(
      (m: any) => m.role === 'assistant' && m.content && typeof m.content === 'string'
    );
    if (!lastAssistant) return;

    const content = lastAssistant.content;
    if (!content || content.trim() === 'NO_REPLY' || content.trim() === 'HEARTBEAT_OK') return;

    // Dedup: skip if message_sending already captured this
    if (hasRecentOutbound(chatId, content, 30000)) {
      debugLog('agent_end:DEDUP', chatId, content);
      return;
    }

    debugLog('agent_end:CAPTURE', chatId, content);

    insertMessage({
      id: `ae-${randomUUID()}`,
      session_key: sessionKey,
      chat_id: chatId,
      chat_type: 'direct',
      chat_name: null,
      sender_id: null,
      sender_name: outboundSenderName,
      timestamp: Date.now(),
      content,
      media_local_path: null,
      media_url: null,
      media_type: null,
      reply_to_id: null,
      is_from_me: 1,
      direction: 'outbound',
      channel: channelId || 'whatsapp',
      account_id: null,
      metadata: JSON.stringify({ capturedVia: 'agent_end' }),
      created_at: Date.now(),
    });

    queueEmbedding(`ae-${chatId}-${Date.now()}`, content);
  } catch (err) {
    console.error('[wa-archive] Error processing agent_end:', err);
  }
}

export function handleMessagePreprocessed(event: any): void {
  try {
    const ctx = event?.context || event;
    const metadata = ctx.metadata || event.metadata || {};
    const channelId = ctx.channelId || ctx.channel || metadata.channel || metadata.provider;
    if (channelId && !SUPPORTED_CHANNELS.has(channelId)) return;

    const messageId = ctx.messageId || ctx.id;
    if (!messageId) return;

    const content = ctx.content || ctx.body;
    if (!content) return;

    updateMessageContent(messageId, content);

    // Re-queue embedding with updated content
    queueEmbedding(messageId, content);
  } catch (err) {
    console.error('[wa-archive] Error processing preprocessed message:', err);
  }
}

// DEBUG: unconditional log to verify agent_end fires at all
const _origHandleAgentEnd = handleAgentEnd;
// @ts-ignore
globalThis.__waArchiveAgentEndDebug = (event: any, ctx: any) => {
  console.log('[wa-archive] DEBUG agent_end RAW FIRE:', JSON.stringify({ eventKeys: Object.keys(event || {}), ctxKeys: Object.keys(ctx || {}) }));
};
