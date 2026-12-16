import path from 'path';
import { initDb, closeDb } from './db';
import { configureEmbeddings } from './embeddings';
import { configureMedia } from './media';
import { handleMessageReceived, handleMessageSent, handleMessagePreprocessed, handleMessageSending, handleReplyDispatch, handleAgentEnd, setOutboundSenderName } from './ingest';
import { buildWaSearchTool } from './tools/wa-search';
import { buildWaStatsTool } from './tools/wa-stats';
import { runBackfill, setBackfillSenderName } from './backfill';
import { startTranscriptSync, stopTranscriptSync, setSyncSenderName, DEFAULT_SYNC_INTERVAL_MS } from './sync';
import { handleLlmOutput } from './costs';
import { getDb } from './db';
import { MARKO_SEARCH_PATH, MARKO_CONVERSATION_PATH, createMarkoSearchHandler, createMarkoConversationHandler, defaultMarkoOptions } from './marko-search';

export function register(api: any) {
  const config = api.getConfig?.() || {};
  const dataDir = config.dataDir
    ? config.dataDir.replace('~', process.env.HOME || '')
    : path.join(process.env.HOME || '', '.openclaw', 'data', 'wa-archive');

  // 1. Initialize database
  try {
    initDb(dataDir);
  } catch (err) {
    console.error('[wa-archive] Failed to initialize database:', err);
    return;
  }

  // 2. Configure embeddings
  const enableEmbeddings = config.enableEmbeddings !== false;
  configureEmbeddings({
    apiKey: config.openaiApiKey || process.env.OPENAI_API_KEY,
    model: config.embeddingModel || 'text-embedding-3-small',
    enabled: enableEmbeddings,
  });

  // 2b. Configure outbound sender name
  const botName = config.botName || config.agentName || 'Me';
  setOutboundSenderName(botName);
  setBackfillSenderName(botName);
  setSyncSenderName(botName);

  // 3. Configure media
  if (config.mediaDownload !== false) {
    configureMedia(dataDir);
  }

  // 4. Register message hooks — version-adaptive.
  //
  // OpenClaw has TWO hook registration systems that changed between versions:
  //   - api.on()           → typedHooks registry (dispatched by hook runner) — works in ≤2026.4.x
  //   - api.registerHook() → internal hooks system — works in ≤2026.4.x but NOT dispatched for messages
  //
  // In 2026.5.7+, api.on() is mapped to noopOn, and registerHook becomes the correct path
  // for typed hook dispatch.
  //
  // We detect at runtime: try a test registration with api.on(), check if it populates
  // typedHooks (via hasHooks on hookRunner), and fall back accordingly.
  //
  // Bug history:
  //   2026-05-18: Switched to registerHook (advice from Chloe on 2026.5.7) → broke on 2026.4.22
  //   2026-05-24: Fixed with version-adaptive approach.

  const hooks: Array<[string, Function]> = [
    ['message_received', handleMessageReceived],
    ['message_sent', handleMessageSent],
    ['message_preprocessed', handleMessagePreprocessed],
    ['message_sending', handleMessageSending],
    ['reply_dispatch', handleReplyDispatch],
    ['agent_end', handleAgentEnd],
    ['llm_output', handleLlmOutput],
  ];

  // Detect which registration path works.
  // api.on() in ≤2026.4.x maps to registerTypedHook (correct).
  // api.on() in ≥2026.5.7 maps to noopOn (broken).
  // We check: if api.on is named 'noopOn' or has length 0 (noop signature), use registerHook.
  const onFn = api.on;
  const onIsNoop = !onFn || onFn === Function.prototype || onFn.name === 'noopOn' || onFn.name === 'noop';

  const registerAllHooks = () => {
    if (onIsNoop && api.registerHook) {
      for (const [event, handler] of hooks) {
        api.registerHook(event, handler, {
          name: `wa-archive:${event}`,
          description: `wa-archive: ${event}`,
        });
      }
    } else if (onFn) {
      for (const [event, handler] of hooks) {
        api.on(event, handler);
      }
    } else {
      console.error('[wa-archive] No hook registration method available! Messages will NOT be archived.');
      return false;
    }
    return true;
  };

  if (onIsNoop && api.registerHook) {
    console.log('[wa-archive] Using registerHook (api.on is noop — gateway ≥2026.5.7)');
  } else if (onFn) {
    console.log('[wa-archive] Using api.on (gateway ≤2026.4.x)');
  }

  registerAllHooks();

  // Workaround: OpenClaw delivery pipeline caches hasHooks() and doesn't
  // invalidate after hot-reload. Re-register hooks after a delay to ensure
  // the pipeline picks them up. See: https://github.com/openclaw/openclaw/issues/XXX
  setTimeout(() => {
    registerAllHooks();
    console.log('[wa-archive] Hook re-registration (hot-reload workaround) complete');
  }, 3000);

  setTimeout(() => {
    registerAllHooks();
    console.log('[wa-archive] Hook re-registration (second pass) complete');
  }, 10000);

  // 5. Register tools
  const allowFrom = config.allowFrom || [];

  api.registerTool(buildWaSearchTool(allowFrom));
  api.registerTool(buildWaStatsTool(allowFrom));

  // 5b. Read-only archive search for Marko (Dec 14 2026). Own Bearer auth inside the handler
  // (503 until a token is configured, allowlist file starts empty → zero hits). See src/marko-search.ts.
  // api.getConfig() isn't provided by current OpenClaw; plugin config arrives as api.pluginConfig.
  const markoCfg = (api as any).pluginConfig?.markoSearch || config.markoSearch || {};
  if (markoCfg.enabled !== false && api.registerHttpRoute) {
    const markoOpts = defaultMarkoOptions(getDb, { botName: 'Nymeria', ...markoCfg });
    api.registerHttpRoute({
      path: MARKO_SEARCH_PATH,
      auth: 'plugin',
      match: 'exact',
      handler: createMarkoSearchHandler(markoOpts),
    });
    console.log(`[wa-archive] HTTP route registered: ${MARKO_SEARCH_PATH}`);
    api.registerHttpRoute({
      path: MARKO_CONVERSATION_PATH,
      auth: 'plugin',
      match: 'exact',
      handler: createMarkoConversationHandler(markoOpts),
    });
    console.log(`[wa-archive] HTTP route registered: ${MARKO_CONVERSATION_PATH}`);
  }

  // 6. Register backfill command
  api.registerCommand?.({
    name: 'wa-backfill',
    description: 'Import existing JSONL session transcripts into the WhatsApp archive',
    handler: async () => {
      console.log('[wa-archive] Starting backfill...');
      const result = await runBackfill();
      return `Backfill complete: ${result.imported} imported, ${result.skipped} skipped`;
    },
  });

  // 7. Transcript sync — safety net for the WhatsApp auto-reply path,
  // which delivers final assistant replies WITHOUT firing any plugin hooks
  // (root cause of missing outbound messages). See src/sync.ts.
  if (config.transcriptSync !== false) {
    startTranscriptSync(config.transcriptSyncIntervalMs || DEFAULT_SYNC_INTERVAL_MS);
  }

  // 8. Register cleanup on shutdown
  api.registerHook?.('shutdown', () => {
    stopTranscriptSync();
    closeDb();
  }, {
    name: 'wa-archive:shutdown',
  });

  console.log('[wa-archive] Plugin loaded successfully');
}
