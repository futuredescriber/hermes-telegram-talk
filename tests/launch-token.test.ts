import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createLaunchTokenStore } from "../src/gate/launch-token.ts";

describe("launch token store", () => {
  it("issues a bearer that verifies until expiry and is superseded by the next issue", () => {
    const store = createLaunchTokenStore(1_000);
    assert.equal(store.verify("Bearer anything", 0), false);
    const first = store.issue(0);
    assert.equal(first.expiresAtMs, 1_000);
    assert.equal(store.verify(`Bearer ${first.token}`, 999), true);
    assert.equal(store.verify(`Bearer ${first.token}`, 1_000), false);
    assert.equal(store.verify(`Bearer ${first.token.slice(1)}`, 10), false);
    assert.equal(store.verify(`Bearer ${first.token}!!!`, 10), false);
    assert.equal(store.verify(`Bearer ${first.token}=`, 10), false);
    assert.equal(store.verify(`Bearer  ${first.token}`, 10), false);
    assert.equal(store.verify(first.token, 10), false);
    const second = store.issue(10);
    assert.notEqual(second.token, first.token);
    assert.equal(store.verify(`Bearer ${first.token}`, 20), false);
    assert.equal(store.verify(`Bearer ${second.token}`, 20), true);
    store.revoke();
    assert.equal(store.verify(`Bearer ${second.token}`, 20), false);
  });
});
