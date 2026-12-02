import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { createTelegramInitDataReplayGuard } from "../src/gate/replay-guard.ts";
import { tempDir } from "./helpers.ts";

const digest = "a".repeat(64);
const secondDigest = "b".repeat(64);

describe("Telegram initData replay guard", () => {
  it("starts empty when state file is genuinely absent (ENOENT) and rejects replays across restarts", async () => {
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

  it("fails closed on corrupt or truncated JSON without overwriting the state file", async () => {
    const stateDir = tempDir("replay-");
    const file = path.join(stateDir, "init-data-replay.json");
    const guard = createTelegramInitDataReplayGuard(300_000, stateDir);
    assert.equal(await guard.consume(digest, 1_000), true);

    const corrupt = '{"' + digest + '": 301000';
    writeFileSync(file, corrupt, { mode: 0o600 });
    assert.equal(await guard.consume(digest, 1_001), false);
    assert.equal(await guard.consume(secondDigest, 1_002), false);
    assert.equal(readFileSync(file, "utf8"), corrupt, "corrupt state file must not be clobbered");
  });

  it("fails closed on non-object JSON or malformed entries without overwriting the state file", async () => {
    for (const badContent of [
      "null",
      "[]",
      '"string"',
      "42",
      JSON.stringify({ "not-a-sha256": 999999 }),
      JSON.stringify({ [digest]: "not-a-number" }),
      JSON.stringify({ [digest]: null }),
    ]) {
      const stateDir = tempDir("replay-");
      const file = path.join(stateDir, "init-data-replay.json");
      writeFileSync(file, badContent, { mode: 0o600 });
      const guard = createTelegramInitDataReplayGuard(300_000, stateDir);
      assert.equal(await guard.consume(secondDigest, 1_000), false, badContent);
      assert.equal(readFileSync(file, "utf8"), badContent, `must preserve ${badContent}`);
    }
  });

  it("fails closed when the state file is unreadable or is a directory", async () => {
    const unreadableDir = tempDir("replay-");
    const unreadableFile = path.join(unreadableDir, "init-data-replay.json");
    writeFileSync(unreadableFile, JSON.stringify({ [digest]: 999_999 }), { mode: 0o600 });
    chmodSync(unreadableFile, 0o000);
    try {
      const guard = createTelegramInitDataReplayGuard(300_000, unreadableDir);
      assert.equal(await guard.consume(digest, 1_000), false);
      assert.equal(await guard.consume(secondDigest, 1_001), false);
    } finally {
      chmodSync(unreadableFile, 0o600);
    }

    const dirCollision = tempDir("replay-");
    mkdirSync(path.join(dirCollision, "init-data-replay.json"));
    const dirGuard = createTelegramInitDataReplayGuard(300_000, dirCollision);
    assert.equal(await dirGuard.consume(digest, 1_000), false);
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
