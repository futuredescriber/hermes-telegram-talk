// Menu-button lifecycle: health-check the public Mini App, then write the exact-owner menu button
// and read it back. Global/default menu state is only inspected (never mutated) and reported
// sanitized, so the Talk button never appears for anyone but the owner.
import { TALK_HEALTH_MARKER, TALK_HEALTH_ROUTE, TALK_ROUTE, type TalkConfig } from "../service/config.ts";
import type { TelegramBotApi, TelegramMenuButton } from "./telegram-api.ts";

export const MENU_TEXT = "Talk";
export const HEALTH_HEADER = "x-telegram-talk";
const SAFE_MENU_TYPES = new Set(["default", "commands", "web_app"]);
type SanitizedMenuType = "default" | "commands" | "web_app" | "other";

export type TalkMenuStatus = {
  exactChat: {
    scope: "exact-chat";
    installed: boolean;
    matches: boolean;
    current: { type: string; text?: string; url?: string };
  };
  globalDefault: { scope: "global-default"; type: string; talkInstalled: boolean };
  health: { telegramApi: true; exactChatReadback: true; globalDefaultReadback: true };
};

type Dependencies = { fetchImpl?: typeof fetch; botApi: TelegramBotApi };

function sanitizeMenuType(value: string): SanitizedMenuType {
  return SAFE_MENU_TYPES.has(value) ? (value as SanitizedMenuType) : "other";
}

function view(menu: TelegramMenuButton, desired: TelegramMenuButton) {
  const isTalk =
    menu.type === desired.type &&
    menu.text === desired.text &&
    menu.web_app?.url === desired.web_app?.url;
  return {
    type: sanitizeMenuType(menu.type),
    ...(isTalk && desired.text ? { text: desired.text } : {}),
    ...(isTalk && desired.web_app?.url ? { url: desired.web_app.url } : {}),
  };
}

function hasNoStore(response: Response): boolean {
  return response.headers.get("cache-control")?.toLowerCase().includes("no-store") === true;
}

function isExactNoRedirectResponse(response: Response, expectedUrl: string): boolean {
  return (
    response.status === 200 &&
    !response.redirected &&
    response.type !== "opaqueredirect" &&
    response.url === expectedUrl
  );
}

async function readBoundedResponseText(response: Response, maxBytes = 16 * 1024): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let complete = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        complete = true;
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) throw new Error("health_payload_too_large");
      chunks.push(value);
    }
  } finally {
    if (!complete) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function isReviewedTalkUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      url.origin !== "null" &&
      url.pathname.startsWith(TALK_ROUTE)
    );
  } catch {
    return false;
  }
}

function isGlobalTalkButton(menu: TelegramMenuButton): boolean {
  return menu.text === MENU_TEXT || isReviewedTalkUrl(menu.web_app?.url);
}

export function desiredMenuButton(config: TalkConfig): TelegramMenuButton {
  return { type: "web_app", text: MENU_TEXT, web_app: { url: config.miniAppUrl } };
}

export function createMenuService(config: TalkConfig, deps: Dependencies) {
  const bot = deps.botApi;
  const desired = desiredMenuButton(config);
  const fetchImpl = deps.fetchImpl ?? fetch;

  async function health(): Promise<{ miniApp: { ok: true; marker: string } }> {
    const healthUrl = new URL(TALK_HEALTH_ROUTE, config.miniAppOrigin).href;
    let rootResponse: Response;
    let healthResponse: Response;
    try {
      [rootResponse, healthResponse] = await Promise.all([
        fetchImpl(config.miniAppUrl, {
          method: "GET",
          redirect: "manual",
          headers: { accept: "text/html" },
          signal: AbortSignal.timeout(8_000),
        }),
        fetchImpl(healthUrl, {
          method: "GET",
          redirect: "manual",
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(8_000),
        }),
      ]);
    } catch {
      throw new Error("mini_app_unreachable");
    }
    const rootHealthy =
      isExactNoRedirectResponse(rootResponse, config.miniAppUrl) &&
      rootResponse.headers.get(HEALTH_HEADER) === TALK_HEALTH_MARKER &&
      rootResponse.headers.get("content-type")?.toLowerCase().startsWith("text/html") === true &&
      hasNoStore(rootResponse);
    await rootResponse.body?.cancel().catch(() => undefined);
    if (!rootHealthy) throw new Error("mini_app_health_failed");
    const healthHeadersValid =
      isExactNoRedirectResponse(healthResponse, healthUrl) &&
      healthResponse.headers.get(HEALTH_HEADER) === TALK_HEALTH_MARKER &&
      healthResponse.headers.get("content-type")?.toLowerCase().startsWith("application/json") ===
        true &&
      hasNoStore(healthResponse);
    let healthPayload: unknown;
    try {
      healthPayload = healthHeadersValid
        ? JSON.parse(await readBoundedResponseText(healthResponse))
        : undefined;
    } catch {
      healthPayload = undefined;
    } finally {
      await healthResponse.body?.cancel().catch(() => undefined);
    }
    const payload = healthPayload as Record<string, unknown> | undefined;
    if (
      !healthHeadersValid ||
      !payload ||
      typeof payload !== "object" ||
      Array.isArray(payload) ||
      payload.ok !== true ||
      payload.service !== "telegram-talk" ||
      payload.version !== 2
    ) {
      throw new Error("mini_app_health_failed");
    }
    return { miniApp: { ok: true, marker: TALK_HEALTH_MARKER } };
  }

  async function status(): Promise<TalkMenuStatus> {
    const [current, globalDefault] = await Promise.all([
      bot.getExactChatMenuButton(),
      bot.getGlobalDefaultMenuButton(),
    ]);
    const matches =
      current.type === desired.type &&
      current.text === desired.text &&
      current.web_app?.url === config.miniAppUrl;
    return {
      exactChat: {
        scope: "exact-chat",
        installed: current.type === "web_app",
        matches,
        current: view(current, desired),
      },
      globalDefault: {
        scope: "global-default",
        type: sanitizeMenuType(globalDefault.type),
        talkInstalled: isGlobalTalkButton(globalDefault),
      },
      health: { telegramApi: true, exactChatReadback: true, globalDefaultReadback: true },
    };
  }

  async function install(): Promise<TalkMenuStatus> {
    await health();
    const before = await status();
    if (before.globalDefault.talkInstalled) throw new Error("global_talk_menu_conflict");
    if (!before.exactChat.matches) await bot.setExactChatMenuButton(desired);
    const after = await status();
    if (after.globalDefault.talkInstalled) throw new Error("global_talk_menu_conflict");
    if (!after.exactChat.matches) throw new Error("telegram_menu_readback_failed");
    return after;
  }

  async function remove(): Promise<TalkMenuStatus> {
    await bot.setExactChatMenuButton({ type: "default" });
    const after = await status();
    if (after.exactChat.current.type !== "default") throw new Error("telegram_menu_readback_failed");
    return after;
  }

  return { health, status, install, remove };
}
