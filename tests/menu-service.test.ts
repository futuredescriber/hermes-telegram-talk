// Menu lifecycle against a fake Bot API and a fake public Mini App (health marker v2).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TALK_ROUTE } from "../src/service/config.ts";
import { createMenuService, MENU_TEXT } from "../src/menu/menu-service.ts";
import type { TelegramBotApi, TelegramMenuButton } from "../src/menu/telegram-api.ts";
import { fixtureConfig, responseAt } from "./helpers.ts";

const config = fixtureConfig();

function healthyFetch() {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url === config.miniAppUrl) {
      return responseAt(url, "<!doctype html><title>Talk</title>", {
        status: 200,
        headers: { "cache-control": "no-store, max-age=0", "content-type": "text/html; charset=utf-8", "x-telegram-talk": "v2" },
      });
    }
    return responseAt(url, JSON.stringify({ ok: true, service: "telegram-talk", version: 2 }), {
      status: 200,
      headers: { "cache-control": "no-store", "content-type": "application/json; charset=utf-8", "x-telegram-talk": "v2" },
    });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function botApi(exact: () => TelegramMenuButton, global: () => TelegramMenuButton, set?: (value: TelegramMenuButton) => void) {
  const writes: TelegramMenuButton[] = [];
  const api: TelegramBotApi = {
    getExactChatMenuButton: async () => exact(),
    getGlobalDefaultMenuButton: async () => global(),
    setExactChatMenuButton: async (value) => {
      writes.push(value);
      set?.(value);
    },
  };
  return { api, writes };
}

describe("Telegram menu lifecycle", () => {
  it("health-checks, writes the exact desired button, and verifies readback", async () => {
    let current: TelegramMenuButton = { type: "default" };
    const bot = botApi(() => current, () => ({ type: "commands" }), (value) => (current = value));
    const healthy = healthyFetch();
    const service = createMenuService(config, { botApi: bot.api, fetchImpl: healthy.fetchImpl });
    const result = await service.install();
    assert.equal(result.exactChat.matches, true);
    assert.deepEqual(result.globalDefault, { scope: "global-default", type: "commands", talkInstalled: false });
    assert.deepEqual(bot.writes, [{ type: "web_app", text: MENU_TEXT, web_app: { url: config.miniAppUrl } }]);
    assert.equal(MENU_TEXT, "Talk");
    assert.deepEqual(healthy.calls, [config.miniAppUrl, `${config.miniAppOrigin}${TALK_ROUTE}health`]);
  });

  it("reports exact-chat Talk separately from a sanitized global/default readback", async () => {
    const bot = botApi(
      () => ({ type: "web_app", text: MENU_TEXT, web_app: { url: config.miniAppUrl } }),
      () => ({ type: "web_app", text: "Different App", web_app: { url: "https://other.example/app" } }),
    );
    const result = await createMenuService(config, { botApi: bot.api }).status();
    assert.deepEqual(result.exactChat, {
      scope: "exact-chat",
      installed: true,
      matches: true,
      current: { type: "web_app", text: MENU_TEXT, url: config.miniAppUrl },
    });
    assert.deepEqual(result.globalDefault, { scope: "global-default", type: "web_app", talkInstalled: false });
    assert.equal(JSON.stringify(result).includes("other.example"), false);
    assert.equal(JSON.stringify(result).includes(config.ownerId), false);
  });

  it("flags a global Talk button without exposing or mutating it, and ignores non-https lookalikes", async () => {
    for (const menu of [
      { type: "web_app", text: MENU_TEXT, web_app: { url: "https://other.example/app" } },
      { type: "web_app", text: "Old voice", web_app: { url: "https://stale.example/plugins/telegram-talk/" } },
    ]) {
      const bot = botApi(() => ({ type: "default" }), () => menu);
      const result = await createMenuService(config, { botApi: bot.api }).status();
      assert.deepEqual(result.globalDefault, { scope: "global-default", type: "web_app", talkInstalled: true });
      assert.equal(JSON.stringify(result).includes(".example"), false);
      assert.equal(bot.writes.length, 0);
    }
    const bot = botApi(() => ({ type: "default" }), () => ({ type: "web_app", text: "Old voice", web_app: { url: "http://stale.example/plugins/telegram-talk/" } }));
    assert.equal((await createMenuService(config, { botApi: bot.api }).status()).globalDefault.talkInstalled, false);
    const odd = botApi(() => ({ type: `unexpected-${config.ownerId}` }), () => ({ type: `unexpected-${config.ownerId}` }));
    const result = await createMenuService(config, { botApi: odd.api }).status();
    assert.deepEqual(result.exactChat.current, { type: "other" });
    assert.equal(JSON.stringify(result).includes(config.ownerId), false);
  });

  it("fails closed with no menu write when the public health check is wrong", async () => {
    const mutations: Array<(url: string, response: Response) => Response> = [
      (url, response) => (url === config.miniAppUrl ? Response.redirect("https://talk.example/elsewhere", 302) : response),
      (url, response) =>
        url === config.miniAppUrl
          ? responseAt(url, "ok", { status: 200, headers: { "cache-control": "max-age=60", "content-type": "text/html", "x-telegram-talk": "v2" } })
          : response,
      (url, response) =>
        url.endsWith("/health")
          ? responseAt(url, JSON.stringify({ ok: true, service: "other", version: 2 }), {
              status: 200,
              headers: { "cache-control": "no-store", "content-type": "application/json", "x-telegram-talk": "v2" },
            })
          : response,
      (url, response) =>
        url.endsWith("/health")
          ? responseAt(url, JSON.stringify({ ok: true, service: "telegram-talk", version: 2 }), {
              status: 200,
              headers: { "cache-control": "no-store", "content-type": "application/json" },
            })
          : response,
      (url, response) =>
        url.endsWith("/health")
          ? responseAt(url, JSON.stringify({ ok: true, service: "telegram-talk", version: 2, padding: "x".repeat(16 * 1024) }), {
              status: 200,
              headers: { "cache-control": "no-store", "content-type": "application/json", "x-telegram-talk": "v2" },
            })
          : response,
    ];
    for (const mutate of mutations) {
      const baseline = healthyFetch();
      const bot = botApi(() => ({ type: "default" }), () => ({ type: "commands" }));
      const service = createMenuService(config, {
        botApi: bot.api,
        fetchImpl: (async (input: string | URL | Request) => mutate(String(input), await baseline.fetchImpl(input))) as typeof fetch,
      });
      await assert.rejects(() => service.install(), /mini_app_health_failed/u);
      assert.equal(bot.writes.length, 0);
    }
    const unreachable = createMenuService(config, {
      botApi: botApi(() => ({ type: "default" }), () => ({ type: "commands" })).api,
      fetchImpl: (async () => {
        throw new Error("down");
      }) as typeof fetch,
    });
    await assert.rejects(() => unreachable.install(), /mini_app_unreachable/u);
  });

  it("fails closed before and after the write while any global Talk button exists", async () => {
    const before = botApi(() => ({ type: "default" }), () => ({ type: "web_app", text: "Stale", web_app: { url: "https://old.example/plugins/telegram-talk/" } }));
    await assert.rejects(() => createMenuService(config, { botApi: before.api, fetchImpl: healthyFetch().fetchImpl }).install(), /global_talk_menu_conflict/u);
    assert.equal(before.writes.length, 0);

    let current: TelegramMenuButton = { type: "default" };
    let globalRead = 0;
    const racing = botApi(
      () => current,
      () => (++globalRead === 1 ? { type: "commands" } : { type: "web_app", text: "Stale", web_app: { url: "https://old.example/plugins/telegram-talk/" } }),
      (value) => (current = value),
    );
    await assert.rejects(() => createMenuService(config, { botApi: racing.api, fetchImpl: healthyFetch().fetchImpl }).install(), /global_talk_menu_conflict/u);
    assert.equal(racing.writes.length, 1);
  });
});
