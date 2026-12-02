import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FailedAuthLimiter } from "../src/gate/failed-auth-limiter.ts";
import * as gate from "../src/gate/index.ts";

describe("failed-auth limiter", () => {
  it("limits a key after `maximum` failures inside the window, per key", () => {
    const limiter = new FailedAuthLimiter(1_000, 3);
    for (let i = 0; i < 3; i += 1) {
      assert.equal(limiter.isLimited("a", 100), false);
      limiter.recordFailure("a", 100 + i);
    }
    assert.equal(limiter.isLimited("a", 200), true);
    assert.equal(limiter.isLimited("b", 200), false, "other keys are unaffected");
  });

  it("forgets failures once they leave the sliding window", () => {
    const limiter = new FailedAuthLimiter(1_000, 2);
    limiter.recordFailure("a", 0);
    limiter.recordFailure("a", 500);
    assert.equal(limiter.isLimited("a", 999), true);
    assert.equal(limiter.isLimited("a", 1_000), false, "the first failure aged out");
    limiter.recordFailure("a", 1_001);
    assert.equal(limiter.isLimited("a", 1_002), true);
    assert.equal(limiter.isLimited("a", 2_600), false);
  });

  it("stays bounded: past maxKeys the stalest key is evicted", () => {
    const limiter = new FailedAuthLimiter(10_000, 1, 2);
    limiter.recordFailure("old", 0);
    limiter.recordFailure("mid", 1);
    limiter.recordFailure("new", 2);
    assert.equal(limiter.isLimited("old", 3), false, "evicted");
    assert.equal(limiter.isLimited("mid", 3), true);
    assert.equal(limiter.isLimited("new", 3), true);
  });
});

describe("gate library entry point", () => {
  it("re-exports the whole owner gate", () => {
    for (const name of [
      "validateTelegramInitData",
      "InitDataError",
      "createTelegramInitDataReplayGuard",
      "createLaunchTokenStore",
      "FailedAuthLimiter",
    ]) {
      assert.equal(typeof (gate as Record<string, unknown>)[name], "function", name);
    }
  });
});
