import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildSessionConfig, createLiveSession, LIVE_PERSONA, LiveSessionError, liveInstructions, livePersona, liveStatus } from "../src/service/live-session.ts";
import { fixtureConfig } from "./helpers.ts";

const FAKE_KEY = "fixture-live-key-not-real";
const config = fixtureConfig({ live: { instructions: "The owner likes it blunt." } });

describe("GPT-Live session creation", () => {
  it("shapes the client-delegation session like tools/voice_live.py", () => {
    const session = buildSessionConfig(config, { voice: "cedar" });
    assert.equal(session.model, "gpt-live-1");
    assert.deepEqual(session.delegation, { type: "client" });
    assert.deepEqual(session.audio, { output: { voice: "cedar" } });
    assert.ok(String(session.instructions).startsWith(`${LIVE_PERSONA}\n\n`));
    assert.ok(String(session.instructions).includes("The owner likes it blunt."));
    assert.equal("input" in session, false);
    assert.deepEqual(buildSessionConfig(config, { voice: "not-a-voice" }).audio, { output: { voice: "marin" } });
  });

  it("tells the voice the date in the configured zone, who it talks to, and what never to improvise", () => {
    // Default zone UTC; Asia/Tokyo (+9, no DST) is already 05:03 the next day.
    const nowMs = Date.parse("2026-10-21T20:03:20Z");
    const withAbout = fixtureConfig({
      live: { instructions: "Keep it short.", about: "The owner runs a small bakery in Springfield." },
    });
    const text = liveInstructions(withAbout, nowMs);
    assert.ok(text.startsWith(LIVE_PERSONA));
    assert.ok(text.includes("Today is Wednesday, 2026-10-21, 20:03 (UTC)."), text);
    assert.ok(text.includes("About the owner:\nThe owner runs a small bakery in Springfield."));
    assert.ok(text.indexOf("About the owner:") < text.indexOf("Keep it short."), "config instructions come last");
    for (const rule of ["never improvise", "keep listening", "reading along", "a minute or two", "do not read them out"]) assert.ok(text.includes(rule), rule);
    const withoutAbout = liveInstructions(fixtureConfig(), nowMs);
    assert.equal(withoutAbout.includes("About the owner:"), false);
    assert.ok(withoutAbout.includes("Today is Wednesday"));
    assert.ok(String(buildSessionConfig(withAbout, { nowMs }).instructions).includes("2026-10-21, 20:03"));
    const tokyo = liveInstructions(fixtureConfig({ transcripts: { time_zone: "Asia/Tokyo" } }), nowMs);
    assert.ok(tokyo.includes("Today is Thursday, 2026-10-22, 05:03 (Asia/Tokyo)."), tokyo);
  });

  it("names the voice after [app] assistant_name and keeps the voice_live.py policy paragraphs", () => {
    const named = liveInstructions(fixtureConfig({ app: { assistant_name: "Ada" } }), 0);
    assert.ok(named.startsWith(livePersona("Ada")));
    assert.ok(named.includes("You are the voice of Ada, a personal AI agent"));
    assert.ok(named.includes("- Ada on Hermes: a full AI agent with tools"));
    for (const policy of ["Backchannel policy:", "Interruption policy:", "Delegation policy:", "Delegate to the backend when:", "Do not delegate to the backend when:"]) {
      assert.ok(named.includes(policy), policy);
    }
    assert.ok(LIVE_PERSONA.includes("You are the voice of Assistant"));
  });

  it("sends the key only in the Authorization header and returns only session id + sdp", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init! });
      return new Response(
        JSON.stringify({
          session: { id: "sess_1", extra: "x" },
          transport: { type: "webrtc", sdp: "v=0 answer", secret: "no" },
          debug: FAKE_KEY,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const result = await createLiveSession({
      config,
      env: { OPENAI_API_KEY: FAKE_KEY },
      sdpOffer: "v=0 offer",
      fetchImpl,
    });
    assert.deepEqual(result, { session: { id: "sess_1" }, transport: { type: "webrtc", sdp: "v=0 answer" } });
    assert.equal(calls[0]!.url, "https://api.openai.com/v1/live/sessions");
    const headers = calls[0]!.init.headers as Record<string, string>;
    assert.equal(headers.authorization, `Bearer ${FAKE_KEY}`);
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    assert.equal(JSON.stringify(body).includes(FAKE_KEY), false);
    assert.deepEqual(body.transport, { type: "webrtc", sdp: "v=0 offer" });
  });

  it("prefers VOICE_TOOLS_OPENAI_KEY and fails closed without any key or on a vendor error", async () => {
    let seen = "";
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      seen = (init!.headers as Record<string, string>).authorization;
      return new Response("nope", { status: 401 });
    }) as typeof fetch;
    await assert.rejects(
      () => createLiveSession({ config, env: { VOICE_TOOLS_OPENAI_KEY: "a", OPENAI_API_KEY: "b" }, sdpOffer: "v=0", fetchImpl }),
      (error: unknown) => error instanceof LiveSessionError && error.code === "live_rejected_401",
    );
    assert.equal(seen, "Bearer a");
    await assert.rejects(
      () => createLiveSession({ config, env: {}, sdpOffer: "v=0", fetchImpl }),
      (error: unknown) => error instanceof LiveSessionError && error.code === "live_key_missing" && error.status === 503,
    );
    assert.equal(liveStatus(config, {}).available, false);
    assert.equal(liveStatus(config, { OPENAI_API_KEY: "k" }).available, true);
    assert.equal(JSON.stringify(liveStatus(config, { OPENAI_API_KEY: "k" })).includes("k\""), false);
  });
});
