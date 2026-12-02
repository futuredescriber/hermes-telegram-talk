import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { InitDataError, validateTelegramInitData } from "../src/gate/init-data.ts";
import { BOT_TOKEN, OWNER_ID, ownerFields, signedInitData } from "./helpers.ts";

const nowMs = 1_800_000_000_000;
const fields = ownerFields(nowMs);
const params = { botToken: BOT_TOKEN, ownerId: OWNER_ID, nowMs, maxAgeSeconds: 300, futureSkewSeconds: 30 };

describe("validateTelegramInitData", () => {
  it("accepts the official two-step HMAC and exact owner", () => {
    assert.equal(validateTelegramInitData({ raw: signedInitData(fields), ...params }).ownerId, OWNER_ID);
  });

  it("maps reordered and alternate percent-encoded forms to the same replay key", () => {
    const normal = signedInitData(fields);
    const reordered = signedInitData([fields[2]!, fields[0]!, fields[1]!]).replace(/\+/gu, "%20");
    const first = validateTelegramInitData({ raw: normal, ...params });
    const second = validateTelegramInitData({ raw: reordered, ...params });
    assert.equal(second.replayDigest, first.replayDigest);
  });

  it("rejects duplicates, stale values, bad HMACs, and owner mismatch", () => {
    const cases = [
      `${signedInitData(fields)}&user=${encodeURIComponent(fields[2]![1])}`,
      signedInitData(
        fields.map(([key, value]) => [key, key === "auth_date" ? String(Math.floor(nowMs / 1000) - 301) : value]),
      ),
      signedInitData(fields).replace(/hash=[^&]+/u, `hash=${"0".repeat(64)}`),
      signedInitData(fields.map(([key, value]) => [key, key === "user" ? JSON.stringify({ id: 7 }) : value])),
      signedInitData(fields, "999999:OTHER_TOKEN"),
    ];
    for (const raw of cases) {
      assert.throws(() => validateTelegramInitData({ raw, ...params }), InitDataError);
    }
  });
});
