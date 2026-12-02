// Entry point: `node src/service/server.ts`. Listens on loopback only; an HTTPS reverse proxy of
// your choice fronts it at mini_app_url. Config from TALK_CONFIG (default ./config.toml at the repo
// root), secrets and the owner id from the environment.
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LISTEN_HOST, loadTalkConfig, readSecret, resolvePort, TALK_ROUTE, TALK_VERSION, type TalkConfig } from "./config.ts";
import { createDelegator } from "./delegate.ts";
import { createTalkHttpHandler, type HttpDeps } from "./http.ts";
import { callSessionId } from "./session-id.ts";
import { createTranscriptStore, transcriptOptions } from "./transcript-store.ts";
import { createTelegramBotApi } from "../menu/telegram-api.ts";

/** The repo root (two levels above this file); TALK_CONFIG defaults to config.toml there. */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export function createTalkServer(config: TalkConfig, deps: HttpDeps) {
  const handler = createTalkHttpHandler(config, deps);
  const server = createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled) {
        res.statusCode = 404;
        res.setHeader("cache-control", "no-store");
        res.end();
      }
    }).catch(() => {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    });
  });
  server.keepAliveTimeout = 65_000;
  return {
    server,
    stop(): Promise<void> {
      deps.delegator.interrupt();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export function startTalkServer(options: { env?: NodeJS.ProcessEnv; port?: number } = {}) {
  const env = options.env ?? process.env;
  const configPath = env.TALK_CONFIG ?? path.join(REPO_ROOT, "config.toml");
  const config = loadTalkConfig(configPath, env);
  const botToken = readSecret(env, "TELEGRAM_BOT_TOKEN");
  if (!botToken) throw new Error("TELEGRAM_BOT_TOKEN is required");
  const port = options.port ?? resolvePort(env);
  const log = (line: string) => console.error(`${new Date().toISOString()} telegram-talk: ${line}`);
  const transcripts = createTranscriptStore({
    ...transcriptOptions(config),
    sessionIdFor: (callId) => callSessionId(config.hermes.sessionId, callId),
  });
  const telegram = createTelegramBotApi({ config, botToken });
  const delegator = createDelegator({
    config,
    env,
    log,
    transcripts,
    notifyOwner: (text) => telegram.sendOwnerMessage(text),
  });
  const { server, stop } = createTalkServer(config, { env, botToken, delegator, transcripts, log });
  server.listen(port, LISTEN_HOST, () => {
    log(`listening on http://${LISTEN_HOST}:${port}${TALK_ROUTE} version=${TALK_VERSION}`);
  });
  const shutdown = () => {
    void stop().then(() => process.exit(0));
    setTimeout(() => process.exit(0), 3_000).unref();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    startTalkServer();
  } catch (error) {
    console.error(`telegram-talk: ${error instanceof Error ? error.message : "startup failed"}`);
    process.exit(1);
  }
}
