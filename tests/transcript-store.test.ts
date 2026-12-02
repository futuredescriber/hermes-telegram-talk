import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { callSessionTitle } from "../src/service/session-id.ts";
import { createTranscriptStore, formatTranscriptLine, transcriptFileName, transcriptOptions } from "../src/service/transcript-store.ts";
import { fixtureConfig, tempDir } from "./helpers.ts";

// 2026-10-11 20:03:22Z; in America/Chicago (CDT, UTC-5) that is 15:03:22.
const CALL_START_MS = Date.UTC(2026, 9, 11, 20, 3, 22);
const NAMES = { ownerName: "Sam", assistantName: "Ada" };

describe("transcript file naming", () => {
  it("names the file from the call start in the configured zone (UTC by default)", () => {
    assert.equal(transcriptFileName(CALL_START_MS), "2026-10-11-200322-talk.md");
    assert.equal(transcriptFileName(CALL_START_MS, "America/Chicago"), "2026-10-11-150322-talk.md");
    // Just after midnight UTC is still the previous evening west of Greenwich.
    assert.equal(transcriptFileName(Date.UTC(2026, 9, 12, 1, 0, 0), "America/Chicago"), "2026-10-11-200000-talk.md");
  });

  it("formats speakers with the configured display names and a local clock time, one line each", () => {
    const format = { ...NAMES, timeZone: "America/Chicago" };
    assert.equal(formatTranscriptLine({ speaker: "user", text: "hey\nthere  ", atMs: CALL_START_MS }, format), "15:03:22 Sam: hey there");
    assert.equal(formatTranscriptLine({ speaker: "assistant", text: "Hi.", atMs: CALL_START_MS + 1_000 }, format), "15:03:23 Ada: Hi.");
    assert.equal(formatTranscriptLine({ speaker: "hermes", text: "Done.", atMs: CALL_START_MS + 2_000 }, format), "15:03:24 Ada (agent): Done.");
    assert.equal(formatTranscriptLine({ speaker: "user", text: "x", atMs: CALL_START_MS }), "20:03:22 Owner: x", "defaults");
    assert.equal(formatTranscriptLine({ speaker: "hermes", text: "x", atMs: CALL_START_MS }), "20:03:22 Assistant (agent): x");
  });

  it("titles a call's Hermes session in the same zone", () => {
    assert.equal(callSessionTitle(CALL_START_MS), "Talk call 2026-10-11 20:03");
    assert.equal(callSessionTitle(CALL_START_MS, "America/Chicago"), "Talk call 2026-10-11 15:03");
  });
});

describe("transcript store", () => {
  it("writes one 0600 file per call in a 0700 dir, appends in order, ignores repeated item ids", async () => {
    const dir = path.join(tempDir(), "talk-transcripts");
    const store = createTranscriptStore({ dir, now: () => CALL_START_MS, timeZone: "America/Chicago", ...NAMES });
    const first = await store.append("call-1", [
      { id: "a", speaker: "user", text: "hello", atMs: CALL_START_MS },
      { id: "b", speaker: "assistant", text: "hey", atMs: CALL_START_MS + 500 },
    ]);
    assert.equal(first, 2);
    const again = await store.append("call-1", [
      { id: "b", speaker: "assistant", text: "hey", atMs: CALL_START_MS + 500 },
      { id: "c", speaker: "hermes", text: "Nothing on the calendar.", atMs: CALL_START_MS + 4_000 },
    ]);
    assert.equal(again, 1);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    const files = readdirSync(dir);
    assert.deepEqual(files, ["2026-10-11-150322-talk.md"]);
    const file = path.join(dir, files[0]!);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const text = readFileSync(file, "utf8");
    assert.ok(text.startsWith("# Talk call — 2026-10-11 15:03:22 (America/Chicago)\n"));
    assert.ok(text.includes("call: call-1\n"));
    assert.ok(text.endsWith("15:03:22 Sam: hello\n15:03:22 Ada: hey\n15:03:26 Ada (agent): Nothing on the calendar.\n"), text);
  });

  it("takes zone and names from the config", async () => {
    const config = fixtureConfig({ app: { owner_name: "Sam", assistant_name: "Ada" }, transcripts: { dir: path.join(tempDir(), "t"), time_zone: "Asia/Tokyo" } });
    const store = createTranscriptStore({ ...transcriptOptions(config), now: () => CALL_START_MS });
    await store.append("call-1", [{ id: "a", speaker: "user", text: "hi", atMs: CALL_START_MS }]);
    assert.deepEqual(readdirSync(config.transcripts.dir), ["2026-10-12-050322-talk.md"]);
    assert.equal(await store.readTail("call-1", 100), "05:03:22 Sam: hi\n");
  });

  it("names the call's Hermes session in the header when told how to derive it", async () => {
    const dir = path.join(tempDir(), "t");
    const store = createTranscriptStore({ dir, now: () => CALL_START_MS, sessionIdFor: (callId) => `telegram-talk-${callId}` });
    await store.append("call-9", [{ id: "1", speaker: "user", text: "a", atMs: CALL_START_MS }]);
    const text = readFileSync(path.join(dir, readdirSync(dir)[0]!), "utf8");
    assert.ok(text.includes("\ncall: call-9\nsource: telegram-talk\nhermes_session: telegram-talk-call-9\n\n"), text);
  });

  it("keeps calls apart and never lets two calls share a file", async () => {
    const dir = path.join(tempDir(), "t");
    const store = createTranscriptStore({ dir, now: () => CALL_START_MS });
    await store.append("call-a", [{ id: "1", speaker: "user", text: "a", atMs: CALL_START_MS }]);
    await store.append("call-b", [{ id: "1", speaker: "user", text: "b", atMs: CALL_START_MS }]);
    const files = readdirSync(dir).sort();
    assert.equal(files.length, 2);
    assert.ok(files.every((name) => name.startsWith("2026-10-11-200322") && name.endsWith("-talk.md")));
    const contents = files.map((name) => readFileSync(path.join(dir, name), "utf8"));
    assert.ok(contents.some((c) => c.endsWith("Owner: a\n")) && contents.some((c) => c.endsWith("Owner: b\n")));
  });

  it("reads the end of a call's transcript without its header, and nothing for a call it never saw", async () => {
    const dir = path.join(tempDir(), "talk-transcripts");
    const store = createTranscriptStore({ dir, now: () => CALL_START_MS });
    await store.append("call-1", [
      { id: "a", speaker: "user", text: "hello", atMs: CALL_START_MS },
      { id: "b", speaker: "assistant", text: "hey " + "x".repeat(200), atMs: CALL_START_MS + 500 },
      { id: "c", speaker: "user", text: "the last thing I said", atMs: CALL_START_MS + 4_000 },
    ]);
    const whole = await store.readTail("call-1", 10_000);
    assert.ok(whole.startsWith("20:03:22 Owner: hello\n"), whole);
    assert.ok(whole.endsWith("20:03:26 Owner: the last thing I said\n"), whole);
    assert.ok(!whole.includes("# Talk call") && !whole.includes("call: call-1"), "header is not part of the tail");
    const short = await store.readTail("call-1", 60);
    assert.ok(short.length <= 60 && short.endsWith("the last thing I said\n"), short);
    assert.equal(await store.readTail("never-seen", 1_000), "");
  });

  it("stores nothing for an empty batch and does not create the file", async () => {
    const dir = path.join(tempDir(), "t");
    const store = createTranscriptStore({ dir, now: () => CALL_START_MS });
    assert.equal(await store.append("call-x", []), 0);
    assert.throws(() => readdirSync(dir));
  });
});
