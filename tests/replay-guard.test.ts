import assert from "node:assert/strict";
import { chmodSync, existsSync, statSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { createTelegramInitDataReplayGuard } from "../src/gate/replay-guard.ts";
import { tempDir } from "./helpers.ts";

const digest = "a".repeat(64);

describe("Telegram initData replay guard", () => {
  it("rejects a replay after a fresh guard instance reads the shared state file", async () => {
    const stateDir = path.join(tempDir("replay-"), "nested");
    const first = createTelegramInitDataReplayGuard(300_000, stateDir);
    assert.equal(await first.consume(digest, 1_800_000_000_000), true);
    const afterRestart = createTelegramInitDataReplayGuard(300_000, stateDir);
    assert.equal(await afterRestart.consume(digest, 1_800_000_000_001), false);
    const file = path.join(stateDir, "init-data-replay.json");
    assert.ok(existsSync(file));
    assert.equal(statSync(file).mode & 0o777, 0o600);
  });

  it("forgets digests after the ttl and rejects malformed digests", async () => {
    const guard = createTelegramInitDataReplayGuard(1_000, tempDir("replay-"));
    assert.equal(await guard.consume(digest, 1_000), true);
    assert.equal(await guard.consume(digest, 1_500), false);
    assert.equal(await guard.consume(digest, 2_001), true);
    assert.equal(await guard.consume("not-a-digest", 2_002), false);
  });

  it("fails closed when the state cannot be written", async () => {
    const stateDir = tempDir("replay-");
    chmodSync(stateDir, 0o500);
    try {
      const guard = createTelegramInitDataReplayGuard(1_000, stateDir);
      assert.equal(await guard.consume(digest, 1_000), false);
    } finally {
      chmodSync(stateDir, 0o700);
    }
  });
});
