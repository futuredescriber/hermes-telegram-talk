// Service configuration: routes, constants, and the validated view of config.toml. Ids and secrets
// never live in the file: TALK_OWNER_ID and the keys come from the environment, read on demand.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parseToml, type TomlTable } from "./toml.ts";

export const TALK_ROUTE = "/plugins/telegram-talk/";
export const TALK_HEALTH_ROUTE = `${TALK_ROUTE}health`;
export const TALK_EXCHANGE_ROUTE = `${TALK_ROUTE}api/exchange`;
export const TALK_SESSION_ROUTE = `${TALK_ROUTE}api/session`;
export const TALK_DELEGATE_ROUTE = `${TALK_ROUTE}api/delegate`;
export const TALK_INTERRUPT_ROUTE = `${TALK_ROUTE}api/interrupt`;
export const TALK_TRANSCRIPT_ROUTE = `${TALK_ROUTE}api/transcript`;
export const TALK_REFRESH_ROUTE = `${TALK_ROUTE}api/refresh`;
export const TALK_END_ROUTE = `${TALK_ROUTE}api/end`;
export const TALK_VERSION = "0.1.2";
// Health contract the menu installer checks before writing a button (the `x-telegram-talk` header
// and `version: 2` in the health payload). It is not the release version.
export const TALK_HEALTH_MARKER = "v2";
export const ALLOWED_LIVE_HOST = "api.openai.com";
export const ALLOWED_TELEGRAM_API_HOST = "api.telegram.org";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
export const DEFAULT_PORT = 18790;
export const LISTEN_HOST = "127.0.0.1";

export type TalkConfig = {
  ownerId: string;
  miniAppUrl: string;
  miniAppOrigin: string;
  stateDir: string;
  authMaxAgeSeconds: number;
  authFutureSkewSeconds: number;
  failedAuthWindowMs: number;
  failedAuthMaxAttempts: number;
  talkTokenTtlMs: number;
  /** Display names: transcript speaker labels and the voice persona. */
  app: { assistantName: string; ownerName: string };
  transcripts: {
    dir: string;
    /** IANA zone for transcript file names, clock times, call titles and the voice's date line. */
    timeZone: string;
  };
  hermes: {
    baseUrl: string;
    sessionId: string;
    sessionTitle: string;
    turnTimeoutMs: number;
    backgroundTimeoutMs: number;
    /** Model and reasoning effort for call turns (api_server per-request `model` / `model_options`);
     *  null = the Hermes defaults. */
    model: string | null;
    effort: string | null;
  };
  live: {
    baseUrl: string;
    model: string;
    voice: string;
    instructions: string;
    /** A short paragraph about who the voice talks to; optional, goes to the voice model only. */
    about: string;
    voices: string[];
  };
  /** The per-call brief the agent gets as the appended system message (see brief.ts). */
  brief: BriefConfig;
  wrapup: WrapupConfig;
  telegramApiRoot: string;
};

export type BriefConfig = {
  /** Off by default: then the brief is only the voice and call-guidance notes. */
  enabled: boolean;
  /** Operator-supplied Markdown read once per call; "" = none. */
  file: string;
  fileMaxChars: number;
  /** Past this age the brief says how old the file is (whatever writes it may have stopped). */
  staleAfterMs: number;
  recentCalls: number;
  recentCallChars: number;
  maxChars: number;
};

/** The wrap-up turn after a call (delegate.ts wrapUp): the agent does what it promised on the call
 *  and writes the recap that goes to the owner's chat. */
export type WrapupConfig = {
  enabled: boolean;
  /** With no end signal (webview killed), a call is wrapped up this long after its last activity. */
  idleMs: number;
  /** How much of the end of the transcript rides along with the wrap-up turn. */
  tailChars: number;
};

// Mirrors tools/voice_live.py GPT_LIVE_VOICES.
export const GPT_LIVE_VOICES = [
  "marin",
  "cedar",
  "quartz",
  "ripple",
  "vesper",
  "willow",
  "stone",
  "gleam",
  "meridian",
  "bossa",
  "tempo",
  "beacon",
  "delta",
  "cinder",
];

function optionalText(value: unknown, pattern: RegExp, name: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !pattern.test(value)) throw new Error(`invalid ${name}`);
  return value;
}

function integer(value: unknown, fallback: number, min: number, max: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || (resolved as number) < min || (resolved as number) > max) {
    throw new Error(`invalid ${name}`);
  }
  return resolved as number;
}

function text(value: unknown, fallback: string | undefined, name: string): string {
  const resolved = value ?? fallback;
  if (typeof resolved !== "string" || resolved.trim() === "") throw new Error(`missing ${name}`);
  return resolved;
}

function bool(value: unknown, fallback: boolean, name: string): boolean {
  const resolved = value ?? fallback;
  if (typeof resolved !== "boolean") throw new Error(`invalid ${name}`);
  return resolved;
}

function displayName(value: unknown, fallback: string, name: string): string {
  const resolved = value ?? fallback;
  // One line, no brackets or colons: the name prefixes transcript lines ("Name: text").
  if (typeof resolved !== "string" || !/^[^\n\r\[\]:]{1,40}$/u.test(resolved) || resolved.trim() !== resolved) {
    throw new Error(`invalid ${name}`);
  }
  return resolved;
}

export function validateTimeZone(value: unknown, name = "transcripts.time_zone"): string {
  if (typeof value !== "string" || value === "") throw new Error(`invalid ${name}`);
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    throw new Error(`invalid ${name}`);
  }
}

function publicUrl(raw: unknown, name: string): URL {
  if (typeof raw !== "string") throw new Error(`missing ${name}`);
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search) {
    throw new Error(`invalid ${name}`);
  }
  return url;
}

function section(table: TomlTable, name: string): TomlTable {
  const value = table[name];
  if (value === undefined) return {};
  if (typeof value !== "object") throw new Error(`invalid [${name}]`);
  return value;
}

export function validateOwnerId(raw: unknown): string {
  if (typeof raw !== "string" || !/^[1-9][0-9]{0,15}$/u.test(raw)) throw new Error("invalid TALK_OWNER_ID");
  const ownerNumber = Number(raw);
  if (!Number.isSafeInteger(ownerNumber) || ownerNumber <= 0 || String(ownerNumber) !== raw) {
    throw new Error("invalid TALK_OWNER_ID");
  }
  return raw;
}

/** Build the config from a parsed TOML table plus the identifying env values (ids live in env only). */
export function resolveTalkConfig(table: TomlTable, env: NodeJS.ProcessEnv): TalkConfig {
  const ownerId = validateOwnerId(env.TALK_OWNER_ID);
  const hermesHome = (env.HERMES_HOME ?? "").trim() || path.join((env.HOME ?? "").trim() || homedir(), ".hermes");
  const defaultDataDir = path.join(hermesHome, "plugin-data", "hermes-telegram-talk");
  const mini = publicUrl(table.mini_app_url, "mini_app_url");
  if (mini.pathname !== TALK_ROUTE) throw new Error(`mini_app_url path must be ${TALK_ROUTE}`);
  const app = section(table, "app");
  const auth = section(table, "auth");
  const transcripts = section(table, "transcripts");
  const hermes = section(table, "hermes");
  const live = section(table, "live");
  const telegram = section(table, "telegram");
  const brief = section(table, "brief");
  const wrapup = section(table, "wrapup");
  let hermesBase: URL;
  try {
    hermesBase = new URL(text(hermes.base_url, "http://127.0.0.1:8642", "hermes.base_url"));
  } catch {
    throw new Error("invalid hermes.base_url");
  }
  if (
    (hermesBase.protocol !== "https:" && !(hermesBase.protocol === "http:" && LOOPBACK_HOSTS.has(hermesBase.hostname))) ||
    hermesBase.username ||
    hermesBase.password ||
    hermesBase.search ||
    hermesBase.hash
  ) {
    throw new Error("invalid hermes.base_url");
  }
  const sessionId = text(hermes.session_id, "telegram-talk", "hermes.session_id");
  if (!/^[A-Za-z0-9._-]{1,64}$/u.test(sessionId)) throw new Error("invalid hermes.session_id");
  let liveBase: URL;
  try {
    liveBase = new URL(text(live.base_url, "https://api.openai.com/v1", "live.base_url"));
  } catch {
    throw new Error("invalid live.base_url");
  }
  if (
    liveBase.protocol !== "https:" ||
    liveBase.hostname !== ALLOWED_LIVE_HOST ||
    liveBase.port !== "" ||
    liveBase.username ||
    liveBase.password ||
    liveBase.search ||
    liveBase.hash
  ) {
    throw new Error("invalid live.base_url");
  }
  const voice = text(live.voice, "marin", "live.voice");
  if (!/^[a-z][a-z0-9-]{0,31}$/u.test(voice)) throw new Error("invalid live.voice");
  let apiRootUrl: URL;
  try {
    apiRootUrl = new URL(text(telegram.api_root, "https://api.telegram.org", "telegram.api_root"));
  } catch {
    throw new Error("invalid telegram.api_root");
  }
  if (
    apiRootUrl.protocol !== "https:" ||
    apiRootUrl.hostname !== ALLOWED_TELEGRAM_API_HOST ||
    apiRootUrl.port !== "" ||
    apiRootUrl.username ||
    apiRootUrl.password ||
    apiRootUrl.search ||
    apiRootUrl.hash
  ) {
    throw new Error("invalid telegram.api_root");
  }
  const apiRoot = apiRootUrl.href;
  const instructions = live.instructions ?? "";
  if (typeof instructions !== "string") throw new Error("invalid live.instructions");
  const about = live.about ?? "";
  if (typeof about !== "string" || about.length > 4_000) throw new Error("invalid live.about");
  const briefFile = brief.file ?? "";
  if (typeof briefFile !== "string") throw new Error("invalid brief.file");
  return {
    ownerId,
    miniAppUrl: mini.href,
    miniAppOrigin: mini.origin,
    stateDir: text(table.state_dir, defaultDataDir, "state_dir"),
    authMaxAgeSeconds: integer(auth.max_age_seconds, 300, 30, 600, "auth.max_age_seconds"),
    authFutureSkewSeconds: integer(auth.future_skew_seconds, 30, 0, 60, "auth.future_skew_seconds"),
    failedAuthWindowMs: integer(auth.failed_window_ms, 300_000, 10_000, 3_600_000, "auth.failed_window_ms"),
    failedAuthMaxAttempts: integer(auth.failed_max_attempts, 10, 1, 100, "auth.failed_max_attempts"),
    // 2 h: a long call must never 401 mid-conversation (the browser also refreshes, see api/refresh).
    talkTokenTtlMs: integer(auth.talk_token_ttl_ms, 2 * 3_600_000, 60_000, 4 * 3_600_000, "auth.talk_token_ttl_ms"),
    app: {
      assistantName: displayName(app.assistant_name, "Assistant", "app.assistant_name"),
      ownerName: displayName(app.owner_name, "Owner", "app.owner_name"),
    },
    transcripts: {
      dir: text(transcripts.dir, path.join(defaultDataDir, "transcripts"), "transcripts.dir"),
      timeZone: validateTimeZone(transcripts.time_zone ?? "UTC"),
    },
    hermes: {
      baseUrl: hermesBase.href.replace(/\/+$/u, ""),
      sessionId,
      sessionTitle: text(hermes.session_title, "Telegram Talk", "hermes.session_title"),
      model: optionalText(hermes.model, /^[A-Za-z0-9._:\/\[\]-]{1,80}$/u, "hermes.model"),
      effort: optionalText(hermes.effort, /^(low|medium|high|xhigh|max)$/u, "hermes.effort"),
      turnTimeoutMs: integer(hermes.turn_timeout_ms, 180_000, 10_000, 900_000, "hermes.turn_timeout_ms"),
      // Hard cap for a turn that outlived the call and finishes in the background (reply → owner chat).
      backgroundTimeoutMs: integer(hermes.background_timeout_ms, 900_000, 60_000, 3_600_000, "hermes.background_timeout_ms"),
    },
    live: {
      baseUrl: liveBase.href.replace(/\/+$/u, ""),
      model: text(live.model, "gpt-live-1", "live.model"),
      voice,
      instructions,
      about,
      voices: GPT_LIVE_VOICES.includes(voice) ? GPT_LIVE_VOICES : [voice, ...GPT_LIVE_VOICES],
    },
    brief: {
      enabled: bool(brief.enabled, false, "brief.enabled"),
      file: briefFile,
      fileMaxChars: integer(brief.file_max_chars, 12_000, 500, 40_000, "brief.file_max_chars"),
      staleAfterMs: integer(brief.stale_after_hours, 36, 1, 240, "brief.stale_after_hours") * 3_600_000,
      recentCalls: integer(brief.recent_calls, 2, 0, 5, "brief.recent_calls"),
      recentCallChars: integer(brief.recent_call_chars, 1_800, 200, 6_000, "brief.recent_call_chars"),
      maxChars: integer(brief.max_chars, 24_000, 4_000, 60_000, "brief.max_chars"),
    },
    wrapup: {
      enabled: bool(wrapup.enabled, true, "wrapup.enabled"),
      idleMs: integer(wrapup.idle_minutes, 4, 1, 30, "wrapup.idle_minutes") * 60_000,
      tailChars: integer(wrapup.tail_chars, 3_000, 500, 9_000, "wrapup.tail_chars"),
    },
    telegramApiRoot: apiRoot.replace(/\/+$/u, ""),
  };
}

export function loadTalkConfig(path: string, env: NodeJS.ProcessEnv = process.env): TalkConfig {
  return resolveTalkConfig(parseToml(readFileSync(path, "utf8")), env);
}

export function resolvePort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.TALK_PORT;
  if (raw === undefined || raw === "") return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("invalid TALK_PORT");
  return port;
}

/** Secrets are read on demand so a rotated env value is picked up without copying it anywhere. */
export function readSecret(env: NodeJS.ProcessEnv, ...names: string[]): string {
  for (const name of names) {
    const value = env[name];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}
