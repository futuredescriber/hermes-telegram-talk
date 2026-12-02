// Minimal Telegram Bot API client: the menu-button calls for the owner's chat and plain-text
// messages to that same chat. The bot token comes from the environment and only ever appears in
// the request URL; fetch is injectable for tests.
import type { TalkConfig } from "../service/config.ts";

export type TelegramMenuButton = { type: string; text?: string; web_app?: { url?: string } };
type FetchLike = typeof fetch;

export class TelegramApiError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

async function readBounded(response: Response, maxBytes: number): Promise<string> {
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
      if (total > maxBytes) throw new Error("payload_too_large");
      chunks.push(value);
    }
  } finally {
    if (!complete) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createTelegramBotApi(params: {
  config: TalkConfig;
  botToken: string;
  fetchImpl?: FetchLike;
}) {
  const token = params.botToken.trim();
  if (!token) throw new TelegramApiError("telegram_token_unavailable");
  const fetchImpl = params.fetchImpl ?? fetch;
  const root = params.config.telegramApiRoot;

  async function call<T>(method: string, body: Record<string, unknown>): Promise<T> {
    let response: Response;
    try {
      response = await fetchImpl(`${root}/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      throw new TelegramApiError("telegram_unreachable");
    }
    let envelope: unknown;
    try {
      envelope = JSON.parse(await readBounded(response, 32 * 1024));
    } catch {
      throw new TelegramApiError("telegram_invalid_response");
    }
    const parsed = envelope as { ok?: unknown; result?: T; error_code?: unknown };
    if (!response.ok || parsed.ok !== true) {
      const status = typeof parsed.error_code === "number" ? parsed.error_code : response.status;
      throw new TelegramApiError(`telegram_api_${status}`);
    }
    return parsed.result as T;
  }

  return {
    getExactChatMenuButton: async (): Promise<TelegramMenuButton> =>
      await call("getChatMenuButton", { chat_id: params.config.ownerId }),
    getGlobalDefaultMenuButton: async (): Promise<TelegramMenuButton> =>
      await call("getChatMenuButton", {}),
    setExactChatMenuButton: async (menuButton: TelegramMenuButton): Promise<void> => {
      await call("setChatMenuButton", { chat_id: params.config.ownerId, menu_button: menuButton });
    },
    /** Plain text to the owner's own private chat (chat id == owner id) and nowhere else; split
     *  well under Telegram's 4096-character cap. */
    sendOwnerMessage: async (text: string): Promise<void> => {
      for (let index = 0; index < text.length; index += 3_500) {
        await call("sendMessage", { chat_id: params.config.ownerId, text: text.slice(index, index + 3_500) });
      }
    },
  };
}

export type TelegramBotApi = ReturnType<typeof createTelegramBotApi>;
