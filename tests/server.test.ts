// The entry point wires the delegator to the Telegram client and the shared transcript store.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, it } from "node:test";
import { TALK_ROUTE } from "../src/service/config.ts";
import { startTalkServer } from "../src/service/server.ts";
import { BOT_TOKEN, OWNER_ID, tempDir } from "./helpers.ts";

describe("startTalkServer", () => {
  it("boots on loopback and answers health", async () => {
    const dir = tempDir();
    const configPath = path.join(dir, "config.toml");
    writeFileSync(configPath, `mini_app_url = "https://talk.example${TALK_ROUTE}"\nstate_dir = "${dir}/state"\n`);
    const server = startTalkServer({
      env: { TALK_CONFIG: configPath, TALK_OWNER_ID: OWNER_ID, TELEGRAM_BOT_TOKEN: BOT_TOKEN, HOME: dir },
      port: 0,
    });
    try {
      await new Promise<void>((resolve) => server.once("listening", resolve));
      const { address, port } = server.address() as AddressInfo;
      assert.equal(address, "127.0.0.1");
      const response = await fetch(`http://127.0.0.1:${port}${TALK_ROUTE}health`);
      assert.equal(response.status, 200);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
