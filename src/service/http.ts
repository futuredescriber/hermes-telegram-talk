// The Mini App's HTTP surface under /plugins/telegram-talk/: static files, health, the Telegram
// launch exchange and the owner-only api routes (session, delegate, interrupt, transcript, refresh,
// end). Every api route checks the Mini App origin; all but exchange need the launch token.
// Logs carry reason codes only — never bodies, tokens or ids.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import {
  TALK_DELEGATE_ROUTE,
  TALK_END_ROUTE,
  TALK_EXCHANGE_ROUTE,
  TALK_HEALTH_MARKER,
  TALK_HEALTH_ROUTE,
  TALK_INTERRUPT_ROUTE,
  TALK_REFRESH_ROUTE,
  TALK_ROUTE,
  TALK_SESSION_ROUTE,
  TALK_TRANSCRIPT_ROUTE,
  type TalkConfig,
} from "./config.ts";
import type { DelegateEvent, DelegateRequest, Delegator } from "./delegate.ts";
import {
  createLiveSession,
  LiveSessionError,
  liveStatus,
  type LiveHistoryMessage,
  type LiveSessionResult,
} from "./live-session.ts";
import { createTranscriptStore, transcriptOptions, type TranscriptItem, type TranscriptStore } from "./transcript-store.ts";
import { FailedAuthLimiter } from "../gate/failed-auth-limiter.ts";
import { validateTelegramInitData } from "../gate/init-data.ts";
import { createLaunchTokenStore, type LaunchTokenStore } from "../gate/launch-token.ts";
import { createTelegramInitDataReplayGuard, type ReplayGuard } from "../gate/replay-guard.ts";
import { HEALTH_HEADER } from "../menu/menu-service.ts";

export { FailedAuthLimiter };

export type HttpDeps = {
  env?: NodeJS.ProcessEnv;
  botToken: string;
  replay?: ReplayGuard;
  failures?: FailedAuthLimiter;
  tokens?: LaunchTokenStore;
  transcripts?: TranscriptStore;
  delegator: Delegator;
  createLive?: (params: {
    sdpOffer: string;
    voice?: string;
    history?: LiveHistoryMessage[];
    signal: AbortSignal;
  }) => Promise<LiveSessionResult>;
  log?: (line: string) => void;
  now?: () => number;
  webRoot?: string;
};

export class BodyLimitError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number) {
    super(statusCode === 413 ? "payload_too_large" : "body_timeout");
    this.statusCode = statusCode;
  }
}

export function readRequestBodyWithLimit(
  req: IncomingMessage,
  options: { maxBytes: number; timeoutMs: number },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const timer = setTimeout(() => {
      req.destroy();
      reject(new BodyLimitError(408));
    }, options.timeoutMs);
    let rejected = false;
    req.on("data", (chunk: Buffer) => {
      if (rejected) return; // drain the rest so the 413 can still be written
      total += chunk.length;
      if (total > options.maxBytes) {
        rejected = true;
        chunks.length = 0;
        clearTimeout(timer);
        reject(new BodyLimitError(413));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      clearTimeout(timer);
      if (!rejected) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", () => {
      clearTimeout(timer);
      reject(new BodyLimitError(400));
    });
  });
}

const STATIC_FILES = new Set([
  "index.html",
  "styles.css",
  "app.js",
  "accent-theme.js",
  "talk-state.js",
  "orb-visualizer.js",
  "waveform-visualizer.js",
  "media-session.js",
  "call-support.js",
]);
const MAX_IDLE_TIMERS = 64;
const CALL_ID = /^[A-Za-z0-9-]{8,64}$/u;
const ITEM_ID = /^[A-Za-z0-9._:-]{1,96}$/u;
const SPEAKERS = new Set(["user", "assistant", "hermes"]);

function parseTranscriptItems(value: unknown): TranscriptItem[] | null {
  if (!Array.isArray(value) || value.length > 200) return null;
  const items: TranscriptItem[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") return null;
    const item = raw as Record<string, unknown>;
    if (
      typeof item.id !== "string" ||
      !ITEM_ID.test(item.id) ||
      typeof item.speaker !== "string" ||
      !SPEAKERS.has(item.speaker) ||
      typeof item.text !== "string" ||
      item.text.length > 8_000 ||
      !Number.isSafeInteger(item.atMs) ||
      (item.atMs as number) < 0
    ) {
      return null;
    }
    items.push({ id: item.id, speaker: item.speaker as TranscriptItem["speaker"], text: item.text, atMs: item.atMs as number });
  }
  return items;
}
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
};

function secureHeaders(res: ServerResponse, contentType: string): void {
  res.setHeader("cache-control", "no-store, max-age=0");
  res.setHeader("pragma", "no-cache");
  res.setHeader("content-type", contentType);
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("permissions-policy", "camera=(), geolocation=(), payment=(), usb=()");
  res.setHeader("cross-origin-opener-policy", "same-origin");
  res.setHeader(
    "content-security-policy",
    `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; frame-ancestors https://web.telegram.org https://*.telegram.org; base-uri 'none'; form-action 'none'`,
  );
}

function json(res: ServerResponse, status: number, value: unknown): void {
  secureHeaders(res, "application/json; charset=utf-8");
  if (status === 413) res.setHeader("connection", "close");
  res.statusCode = status;
  res.end(JSON.stringify(value));
}

function safePath(req: IncomingMessage): string {
  try {
    return new URL(req.url ?? "/", "https://local.invalid").pathname;
  } catch {
    return "";
  }
}

function isJsonContentType(value: string | undefined): boolean {
  return typeof value === "string" && /^application\/json\b/iu.test(value.trim());
}

/** Behind a reverse proxy on loopback the real client is in x-forwarded-for; elsewhere the socket. */
function clientBucket(req: IncomingMessage): string {
  const socketIp = req.socket?.remoteAddress ?? "unknown";
  const loopback = socketIp === "127.0.0.1" || socketIp === "::1" || socketIp === "::ffff:127.0.0.1";
  const forwarded = req.headers["x-forwarded-for"];
  const forwardedIp =
    loopback && typeof forwarded === "string" ? forwarded.split(",")[0]!.trim() : "";
  const ip = forwardedIp || socketIp;
  return createHash("sha256").update(`telegram-talk-auth:${ip}`).digest("hex");
}

function isHistory(value: unknown): value is LiveHistoryMessage[] {
  return (
    Array.isArray(value) &&
    value.length <= 24 &&
    value.every(
      (item) =>
        item &&
        typeof item === "object" &&
        (item as LiveHistoryMessage).type === "message" &&
        ["assistant", "user"].includes((item as LiveHistoryMessage).role) &&
        Array.isArray((item as LiveHistoryMessage).content) &&
        (item as LiveHistoryMessage).content.every(
          (part) =>
            part &&
            typeof part === "object" &&
            ["input_text", "output_text"].includes(part.type) &&
            typeof part.text === "string" &&
            part.text.length <= 2_000,
        ),
    )
  );
}

export function createTalkHttpHandler(config: TalkConfig, deps: HttpDeps) {
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? ((line: string) => console.warn(`telegram-talk: ${line}`));
  const failures =
    deps.failures ?? new FailedAuthLimiter(config.failedAuthWindowMs, config.failedAuthMaxAttempts);
  const replay =
    deps.replay ??
    createTelegramInitDataReplayGuard(
      (config.authMaxAgeSeconds + config.authFutureSkewSeconds) * 1000,
      config.stateDir,
    );
  const tokens = deps.tokens ?? createLaunchTokenStore(config.talkTokenTtlMs);
  const transcripts = deps.transcripts ?? createTranscriptStore(transcriptOptions(config));
  const createLive =
    deps.createLive ??
    ((params) =>
      createLiveSession({
        config,
        env,
        sdpOffer: params.sdpOffer,
        voice: params.voice,
        history: params.history,
        signal: params.signal,
      }));
  const webRoot = deps.webRoot ?? fileURLToPath(new URL("../../web/", import.meta.url));

  async function readJson(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
    const raw = await readRequestBodyWithLimit(req, { maxBytes, timeoutMs: 5_000 });
    const body = JSON.parse(raw) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("invalid_payload");
    return body as Record<string, unknown>;
  }

  function rejectApi(res: ServerResponse, error: unknown, stage: string): void {
    if (error instanceof BodyLimitError) {
      json(res, error.statusCode, { error: error.message });
      return;
    }
    if (error instanceof LiveSessionError) {
      log(`${stage} rejected reason=${error.code}`);
      json(res, error.status, { error: error.code });
      return;
    }
    log(`${stage} rejected reason=${error instanceof Error && error.message === "invalid_payload" ? "invalid_payload" : `${stage}_failed`}`);
    json(res, 400, { error: "invalid_payload" });
  }

  function requireOwner(req: IncomingMessage, res: ServerResponse): boolean {
    if (req.method !== "POST") {
      json(res, 405, { error: "method_not_allowed" });
      return false;
    }
    if (req.headers.origin !== config.miniAppOrigin) {
      json(res, 403, { error: "origin_rejected" });
      return false;
    }
    if (!tokens.verify(req.headers.authorization, now())) {
      json(res, 401, { error: "talk_token_rejected" });
      return false;
    }
    return true;
  }

  async function handleExchange(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") {
      json(res, 405, { error: "method_not_allowed" });
      return;
    }
    if (req.headers.origin !== config.miniAppOrigin) {
      json(res, 403, { error: "origin_rejected" });
      return;
    }
    if (!isJsonContentType(req.headers["content-type"])) {
      json(res, 415, { error: "json_required" });
      return;
    }
    const nowMs = now();
    const bucket = clientBucket(req);
    if (failures.isLimited(bucket, nowMs)) {
      json(res, 429, { error: "auth_rate_limited" });
      return;
    }
    let stage = "body";
    try {
      const body = await readJson(req, 16 * 1024);
      if (typeof body.initData !== "string" || Object.keys(body).some((key) => key !== "initData")) {
        throw new Error("invalid_payload");
      }
      stage = "init_data";
      const { botToken } = deps;
      const valid = validateTelegramInitData({
        raw: body.initData,
        botToken,
        ownerId: config.ownerId,
        nowMs,
        maxAgeSeconds: config.authMaxAgeSeconds,
        futureSkewSeconds: config.authFutureSkewSeconds,
      });
      stage = "replay";
      if (!(await replay.consume(valid.replayDigest, nowMs))) throw new Error("replayed_init_data");
      stage = "token";
      const issued = tokens.issue(nowMs);
      json(res, 200, {
        talkToken: issued.token,
        expiresAtMs: issued.expiresAtMs,
        live: liveStatus(config, env),
        app: { assistantName: config.app.assistantName },
      });
    } catch (error) {
      const limit = error instanceof BodyLimitError;
      log(`exchange rejected stage=${stage} reason=${limit ? "body_limit_rejected" : `${stage}_rejected`}`);
      failures.recordFailure(bucket, nowMs);
      json(res, limit ? error.statusCode : 401, {
        error: limit ? error.message : "authentication_failed",
      });
    }
  }

  async function handleSession(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!requireOwner(req, res)) return;
    try {
      const body = await readJson(req, 256 * 1024);
      if (typeof body.sdp !== "string" || body.sdp.length < 10 || !body.sdp.startsWith("v=0")) {
        throw new Error("invalid_payload");
      }
      const voice = typeof body.voice === "string" ? body.voice : undefined;
      const history = body.history === undefined ? undefined : body.history;
      if (history !== undefined && !isHistory(history)) throw new Error("invalid_payload");
      const result = await createLive({ sdpOffer: body.sdp, voice, history, signal: AbortSignal.timeout(45_000) });
      if (res.destroyed) return;
      json(res, 200, result);
    } catch (error) {
      if (res.destroyed) return;
      rejectApi(res, error, "session");
    }
  }

  async function handleDelegate(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!requireOwner(req, res)) return;
    let request: DelegateRequest;
    try {
      const body = await readJson(req, 64 * 1024);
      if (
        typeof body.delegationId !== "string" ||
        !/^[A-Za-z0-9._:-]{1,128}$/u.test(body.delegationId) ||
        typeof body.prompt !== "string" ||
        (body.context !== undefined && typeof body.context !== "string") ||
        (body.callId !== undefined && (typeof body.callId !== "string" || !CALL_ID.test(body.callId))) ||
        (body.mode !== undefined && body.mode !== "background")
      ) {
        throw new Error("invalid_payload");
      }
      request = { delegationId: body.delegationId, prompt: body.prompt, context: (body.context as string) ?? "" };
      // The call id lets a turn that finishes after the call land in that call's transcript too.
      if (typeof body.callId === "string") request.callId = body.callId;
      if (body.mode === "background") request.mode = "background";
    } catch (error) {
      rejectApi(res, error, "delegate");
      return;
    }
    // (req is auto-destroyed once its body is consumed; only the response tells us the client is gone.)
    if (res.destroyed) return;
    secureHeaders(res, "text/event-stream; charset=utf-8");
    res.setHeader("x-accel-buffering", "no");
    res.statusCode = 200;
    res.flushHeaders();
    // The browser going away (webview closed, fetch aborted) is signalled to this run only; a turn
    // that already reached Hermes moves to the background (reply → owner chat) instead of aborting.
    const gone = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) gone.abort();
    });
    const write = (event: DelegateEvent) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    };
    const keepalive = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) res.write(": keepalive\n\n");
    }, 15_000);
    if (request.callId && request.mode !== "background") touchCall(request.callId);
    try {
      await deps.delegator.run(request, write, gone.signal);
    } finally {
      clearInterval(keepalive);
      res.end();
    }
  }

  // Wrap-up (delegate.ts wrapUp): api/end from the browser at hang-up, or, when the webview was
  // killed without one, after `wrapup.idle_minutes` with no transcript batch or spoken turn.
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  function touchCall(callId: string): void {
    clearTimeout(idleTimers.get(callId));
    idleTimers.delete(callId);
    const timer = setTimeout(() => {
      idleTimers.delete(callId);
      void deps.delegator.wrapUp(callId).catch(() => undefined);
    }, config.wrapup.idleMs);
    timer.unref();
    idleTimers.set(callId, timer);
    while (idleTimers.size > MAX_IDLE_TIMERS) {
      const oldest = idleTimers.keys().next().value as string;
      clearTimeout(idleTimers.get(oldest));
      idleTimers.delete(oldest);
    }
  }

  async function handleEnd(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!requireOwner(req, res)) return;
    let callId: string;
    try {
      const body = await readJson(req, 4 * 1024);
      if (typeof body.callId !== "string" || !CALL_ID.test(body.callId)) throw new Error("invalid_payload");
      callId = body.callId;
    } catch (error) {
      rejectApi(res, error, "end");
      return;
    }
    clearTimeout(idleTimers.get(callId));
    idleTimers.delete(callId);
    void deps.delegator.wrapUp(callId).catch(() => undefined);
    json(res, 200, { ok: true });
  }

  async function handleTranscript(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!requireOwner(req, res)) return;
    let callId: string;
    let items: TranscriptItem[];
    try {
      const body = await readJson(req, 256 * 1024);
      const parsed = parseTranscriptItems(body.items);
      if (typeof body.callId !== "string" || !CALL_ID.test(body.callId) || !parsed) throw new Error("invalid_payload");
      callId = body.callId;
      items = parsed;
    } catch (error) {
      rejectApi(res, error, "transcript");
      return;
    }
    try {
      const stored = await transcripts.append(callId, items);
      touchCall(callId);
      json(res, 200, { ok: true, stored });
    } catch (error) {
      log(`transcript write failed reason=${error instanceof Error && "code" in error ? String((error as { code: unknown }).code) : "unknown"}`);
      json(res, 500, { error: "transcript_write_failed" });
    }
  }

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const pathname = safePath(req);
    if (!pathname.startsWith(TALK_ROUTE)) return false;
    res.setHeader(HEALTH_HEADER, TALK_HEALTH_MARKER);

    if (pathname === TALK_HEALTH_ROUTE && req.method === "GET") {
      json(res, 200, { ok: true, service: "telegram-talk", version: 2 });
      return true;
    }
    if (pathname === TALK_EXCHANGE_ROUTE) {
      await handleExchange(req, res);
      return true;
    }
    if (pathname === TALK_SESSION_ROUTE) {
      await handleSession(req, res);
      return true;
    }
    if (pathname === TALK_DELEGATE_ROUTE) {
      await handleDelegate(req, res);
      return true;
    }
    if (pathname === TALK_INTERRUPT_ROUTE) {
      if (!requireOwner(req, res)) return true;
      json(res, 200, { ok: true, interrupted: deps.delegator.interrupt() });
      return true;
    }
    if (pathname === TALK_END_ROUTE) {
      await handleEnd(req, res);
      return true;
    }
    if (pathname === TALK_TRANSCRIPT_ROUTE) {
      await handleTranscript(req, res);
      return true;
    }
    if (pathname === TALK_REFRESH_ROUTE) {
      // A valid, unexpired launch token buys a fresh one (and supersedes itself) so a long call
      // never 401s. Telegram launch data stays single-use; this is the only renewal path.
      if (!requireOwner(req, res)) return true;
      const issued = tokens.issue(now());
      json(res, 200, { talkToken: issued.token, expiresAtMs: issued.expiresAtMs });
      return true;
    }
    if (req.method !== "GET") {
      json(res, 405, { error: "method_not_allowed" });
      return true;
    }
    const relative = pathname === TALK_ROUTE ? "index.html" : pathname.slice(TALK_ROUTE.length);
    if (!STATIC_FILES.has(relative)) {
      json(res, 404, { error: "not_found" });
      return true;
    }
    try {
      const body = await readFile(`${webRoot}${relative}`);
      secureHeaders(res, CONTENT_TYPES[relative.slice(relative.lastIndexOf("."))] ?? "application/octet-stream");
      res.statusCode = 200;
      res.end(body);
    } catch {
      json(res, 404, { error: "not_found" });
    }
    return true;
  };
  return handle;
}
