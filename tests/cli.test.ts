import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { OWNER_ID, tempDir } from "./helpers.ts";
import { loopbackFetch } from "../src/menu/cli.ts";

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "menu", "cli.ts");

describe("menu CLI", () => {
  it("dry-runs by default: prints the plan, makes no network call, never prints the owner id", () => {
    const dir = tempDir("talk-cli-");
    const configPath = path.join(dir, "config.toml");
    writeFileSync(configPath, 'mini_app_url = "https://talk.example/plugins/telegram-talk/"\n');
    const result = spawnSync(process.execPath, [cli, "menu", "--config", configPath], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME: dir, TALK_OWNER_ID: OWNER_ID, NODE_OPTIONS: "--no-warnings" },
    });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout) as Record<string, unknown>;
    assert.equal(output.mode, "dry-run");
    assert.equal(output.networkCallsMade, 0);
    assert.deepEqual(output.menuButton, { type: "web_app", text: "Talk", web_app: { url: "https://talk.example/plugins/telegram-talk/" } });
    assert.equal(result.stdout.includes(OWNER_ID), false);
  });

  it("refuses --apply without a bot token and rejects unknown flags", () => {
    const dir = tempDir("talk-cli-");
    const configPath = path.join(dir, "config.toml");
    writeFileSync(configPath, 'mini_app_url = "https://talk.example/plugins/telegram-talk/"\n');
    const env = { PATH: process.env.PATH ?? "", HOME: dir, TALK_OWNER_ID: OWNER_ID, NODE_OPTIONS: "--no-warnings" };
    const apply = spawnSync(process.execPath, [cli, "menu", "--config", configPath, "--apply"], { encoding: "utf8", env });
    assert.equal(apply.status, 1);
    assert.match(apply.stderr, /TELEGRAM_BOT_TOKEN is required/u);
    const unknown = spawnSync(process.execPath, [cli, "menu", "--bogus"], { encoding: "utf8", env });
    assert.equal(unknown.status, 2);
  });

  it("--via-loopback sends the health check to the loopback origin but reports the public url", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(String(input));
      return new Response('{"ok":true}', { status: 200, headers: { "x-marker": "v2", "cache-control": "no-store" } });
    }) as typeof fetch;
    const wrapped = loopbackFetch("https://talk.example", "http://127.0.0.1:18790", fetchImpl);
    const response = await wrapped("https://talk.example/plugins/telegram-talk/health", { method: "GET", redirect: "manual" });
    assert.deepEqual(seen, ["http://127.0.0.1:18790/plugins/telegram-talk/health"]);
    assert.equal(response.url, "https://talk.example/plugins/telegram-talk/health");
    assert.equal(response.status, 200);
    assert.equal(response.redirected, false);
    assert.equal(response.headers.get("x-marker"), "v2");
    assert.equal(await response.text(), '{"ok":true}');
    // Anything outside the public origin (the Telegram Bot API) is passed through untouched.
    await wrapped("https://api.telegram.org/botX/getMe");
    assert.equal(seen[1], "https://api.telegram.org/botX/getMe");
  });
});
