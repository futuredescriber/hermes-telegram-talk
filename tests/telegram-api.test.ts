import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTelegramBotApi, TelegramApiError } from "../src/menu/telegram-api.ts";
import { BOT_TOKEN, fixtureConfig } from "./helpers.ts";

const config = fixtureConfig();

describe("Telegram Bot API menu scope", () => {
  it("reads exact-owner and global/default state separately and only writes exact-owner state", async () => {
    const requests: Array<{ method: string; body: Record<string, unknown> }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      assert.ok(url.startsWith(`https://api.telegram.org/bot${BOT_TOKEN}/`));
      const method = url.slice(url.lastIndexOf("/") + 1);
      requests.push({ method, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      const result = method === "getChatMenuButton" ? { type: "default" } : true;
      return new Response(JSON.stringify({ ok: true, result }), { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const bot = createTelegramBotApi({ config, botToken: BOT_TOKEN, fetchImpl });
    await bot.getExactChatMenuButton();
    await bot.getGlobalDefaultMenuButton();
    await bot.setExactChatMenuButton({ type: "default" });
    assert.deepEqual(requests, [
      { method: "getChatMenuButton", body: { chat_id: config.ownerId } },
      { method: "getChatMenuButton", body: {} },
      { method: "setChatMenuButton", body: { chat_id: config.ownerId, menu_button: { type: "default" } } },
    ]);
  });

  it("sends plain text only to the owner's own chat, split under Telegram's cap", async () => {
    const requests: Array<{ method: string; body: Record<string, unknown> }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push({ method: url.slice(url.lastIndexOf("/") + 1), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
    }) as typeof fetch;
    const bot = createTelegramBotApi({ config, botToken: BOT_TOKEN, fetchImpl });
    await bot.sendOwnerMessage("From your Talk call: hi");
    await bot.sendOwnerMessage("x".repeat(5_000));
    assert.deepEqual(requests[0], { method: "sendMessage", body: { chat_id: config.ownerId, text: "From your Talk call: hi" } });
    assert.deepEqual(requests.slice(1).map((r) => [r.method, r.body.chat_id, (r.body.text as string).length]), [
      ["sendMessage", config.ownerId, 3_500],
      ["sendMessage", config.ownerId, 1_500],
    ]);
    assert.equal(requests.some((r) => r.body.parse_mode !== undefined), false, "plain text");
  });

  it("maps transport, envelope and API failures to closed codes", async () => {
    const failing = (response: () => Response | never) =>
      createTelegramBotApi({ config, botToken: BOT_TOKEN, fetchImpl: (async () => response()) as typeof fetch });
    await assert.rejects(
      () => failing(() => { throw new Error("down"); }).getExactChatMenuButton(),
      (error: unknown) => error instanceof TelegramApiError && error.code === "telegram_unreachable",
    );
    await assert.rejects(
      () => failing(() => new Response("<html>")).getExactChatMenuButton(),
      (error: unknown) => error instanceof TelegramApiError && error.code === "telegram_invalid_response",
    );
    await assert.rejects(
      () => failing(() => new Response(JSON.stringify({ ok: false, error_code: 401 }), { status: 401 })).getExactChatMenuButton(),
      (error: unknown) => error instanceof TelegramApiError && error.code === "telegram_api_401",
    );
    assert.throws(() => createTelegramBotApi({ config, botToken: " " }), TelegramApiError);
  });
});
