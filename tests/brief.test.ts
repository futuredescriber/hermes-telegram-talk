import assert from "node:assert/strict";
import { utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { buildCallBrief, CALL_GUIDANCE_NOTE, localStamp, VOICE_LIVE_TURN_NOTE } from "../src/service/brief.ts";
import { createTranscriptStore, transcriptOptions } from "../src/service/transcript-store.ts";
import { fixtureConfig, tempDir } from "./helpers.ts";

const NOW = Date.parse("2026-10-21T20:03:20Z");
const CALL = "ee14d1d3-eddf-4451-a1c7-18ff498e0659";

async function writeCall(config: ReturnType<typeof fixtureConfig>, callId: string, startMs: number, lines: string[]) {
  const store = createTranscriptStore({ ...transcriptOptions(config), now: () => startMs });
  await store.append(callId, lines.map((text, i) => ({ id: `${callId}-${i}`, speaker: i % 2 ? "assistant" : "user", text, atMs: startMs + i * 1_000 })));
}

describe("localStamp", () => {
  it("gives date, time and weekday in the requested zone", () => {
    assert.deepEqual(localStamp(NOW), { date: "2026-10-21", dateTime: "2026-10-21 20:03", weekday: "Wednesday" });
    assert.deepEqual(localStamp(NOW, "Asia/Tokyo"), { date: "2026-10-22", dateTime: "2026-10-22 05:03", weekday: "Thursday" });
  });
});

describe("buildCallBrief", () => {
  it("is off by default: header, voice note and call guidance only, even with a file and old calls around", async () => {
    const dir = tempDir();
    const file = path.join(dir, "brief.md");
    writeFileSync(file, "OPERATOR SECRET NOTES");
    const config = fixtureConfig({ brief: { file } });
    await writeCall(config, "11111111-2222-4333-8444-555555555555", NOW - 86_400_000, ["earlier call line"]);
    const brief = buildCallBrief({ config, callId: CALL, sessionId: `telegram-talk-${CALL}`, nowMs: NOW });
    assert.ok(brief.startsWith("# Talk call — 2026-10-21 20:03 (Wednesday, UTC)\n"), brief);
    assert.ok(brief.includes(`Hermes session: telegram-talk-${CALL}`));
    assert.ok(brief.includes(VOICE_LIVE_TURN_NOTE));
    assert.ok(brief.includes(CALL_GUIDANCE_NOTE));
    assert.equal(brief.includes("OPERATOR SECRET NOTES"), false);
    assert.equal(brief.includes("earlier call line"), false);
    for (const hint of ["3 minutes", "partial", "posted to the owner's chat", "not questions", "Promises"]) assert.ok(CALL_GUIDANCE_NOTE.includes(hint), hint);
  });

  it("is deterministic for the same inputs (the cache prefix depends on identical bytes)", () => {
    const config = fixtureConfig();
    const a = buildCallBrief({ config, callId: CALL, sessionId: "s", nowMs: NOW });
    assert.equal(buildCallBrief({ config, callId: CALL, sessionId: "s", nowMs: NOW }), a);
  });

  it("when enabled: adds the operator file (capped, age noted when stale) and the end of the last other calls", async () => {
    const dir = tempDir();
    const file = path.join(dir, "brief.md");
    writeFileSync(file, `# About\nThe owner runs a small bakery in Springfield.\n${"filler ".repeat(500)}`);
    const config = fixtureConfig({
      brief: { enabled: true, file, file_max_chars: 600, recent_calls: 2, recent_call_chars: 200, stale_after_hours: 1 },
    });
    // Three earlier calls (only the newest two make it) and the current one (never included).
    await writeCall(config, "aaaaaaaa-2222-4333-8444-555555555555", NOW - 3 * 3_600_000, ["oldest call"]);
    await writeCall(config, "bbbbbbbb-2222-4333-8444-555555555555", NOW - 2 * 3_600_000, ["middle call", `${"x".repeat(400)} middle end`]);
    await writeCall(config, "cccccccc-2222-4333-8444-555555555555", NOW - 3_600_000, ["newest call"]);
    await writeCall(config, CALL, NOW, ["this call"]);
    const fresh = buildCallBrief({ config, callId: CALL, sessionId: "s", nowMs: Date.now() });
    assert.ok(fresh.includes("## Operator brief\n# About\nThe owner runs a small bakery in Springfield."), fresh);
    assert.ok(fresh.includes("[... cut at 600 chars]"));
    assert.equal(fresh.includes("hours old"), false);
    assert.ok(fresh.includes("## Recent calls"));
    assert.equal(fresh.includes("oldest call"), false);
    assert.equal(fresh.includes("this call"), false, "the current call is not its own history");
    assert.ok(fresh.indexOf("middle end") < fresh.indexOf("newest call"), "oldest first, newest last");
    assert.ok(fresh.includes("[... earlier"), "each call is cut to recent_call_chars");
    assert.ok(fresh.includes("### # Talk call — "), "each call keeps its date line");

    const old = (Date.now() - 5 * 3_600_000) / 1000;
    utimesSync(file, old, old);
    assert.match(buildCallBrief({ config, callId: CALL, sessionId: "s", nowMs: Date.now() }), /this file is about 5 hours old/u);
  });

  it("when enabled: says so when the file is missing, and caps the whole brief at max_chars", async () => {
    const missing = fixtureConfig({ brief: { enabled: true, file: path.join(tempDir(), "nope.md"), recent_calls: 0 } });
    assert.ok(buildCallBrief({ config: missing, sessionId: "s", nowMs: NOW }).includes("## Operator brief\n(not available"));
    const dir = tempDir();
    const file = path.join(dir, "big.md");
    writeFileSync(file, "y".repeat(40_000));
    const capped = fixtureConfig({ brief: { enabled: true, file, file_max_chars: 40_000, max_chars: 4_000 } });
    const brief = buildCallBrief({ config: capped, sessionId: "s", nowMs: NOW });
    assert.ok(brief.length <= 4_000, String(brief.length));
    assert.ok(brief.endsWith("[brief cut at 4000 chars]"));
  });
});
