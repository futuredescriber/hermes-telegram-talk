// The handler is exercised through a real loopback server so headers, bodies and SSE framing are
// the ones a browser would see.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { TALK_ROUTE } from "../src/service/config.ts";
import { createDelegator, type DelegateEvent, type Delegator } from "../src/service/delegate.ts";
import { createTalkHttpHandler, FailedAuthLimiter } from "../src/service/http.ts";
import { createLaunchTokenStore } from "../src/gate/launch-token.ts";
import { createTranscriptStore, transcriptOptions } from "../src/service/transcript-store.ts";
import { BOT_TOKEN, fixtureConfig, ownerFields, signedInitData, tempDir } from "./helpers.ts";

const transcriptDir = path.join(tempDir(), "talk-transcripts");
const config = fixtureConfig({ transcripts: { dir: transcriptDir }, app: { assistant_name: "Ada", owner_name: "Sam" } });
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; frame-ancestors https://web.telegram.org https://*.telegram.org; base-uri 'none'; form-action 'none'";
const BODY_MARKER = "marker-that-must-never-reach-the-logs";

function fakeDelegator(script: DelegateEvent[] = [{ type: "delta", text: "hi" }, { type: "completed", text: "hi" }, { type: "done" }]) {
  const runs: Array<{ delegationId: string; prompt: string; context: string }> = [];
  const cancelled: string[] = [];
  const wrappedUp: string[] = [];
  let interrupted = 0;
  const delegator: Delegator = {
    runs,
    wrapUp: async (callId: string) => {
      wrappedUp.push(callId);
      return true;
    },
    run: async (request, emit, cancel) => {
      runs.push(request);
      if (request.delegationId.startsWith("hang")) {
        await new Promise<void>((resolve) => cancel!.addEventListener("abort", () => resolve(), { once: true }));
        cancelled.push(request.delegationId);
        emit({ type: "error", code: "client_gone" });
        emit({ type: "done" });
        return;
      }
      for (const event of script) emit(event);
    },
    interrupt: () => {
      interrupted += 1;
      return true;
    },
    get busy() {
      return false;
    },
  } as unknown as Delegator & { runs: typeof runs };
  return { delegator, runs, cancelled, wrappedUp, interrupted: () => interrupted };
}

describe("Telegram Talk HTTP handler", () => {
  let server: Server;
  let base: string;
  const logs: string[] = [];
  const tokens = createLaunchTokenStore(60_000);
  const seen = new Set<string>();
  const fake = fakeDelegator();
  const liveCalls: unknown[] = [];
  const handler = createTalkHttpHandler(config, {
    env: { OPENAI_API_KEY: "fixture-key", API_SERVER_KEY: "fixture-api-server-key", TELEGRAM_BOT_TOKEN: BOT_TOKEN },
    botToken: BOT_TOKEN,
    tokens,
    log: (line) => logs.push(line),
    failures: new FailedAuthLimiter(60_000, 20),
    replay: { consume: async (digest) => (seen.has(digest) ? false : (seen.add(digest), true)) },
    delegator: fake.delegator,
    transcripts: createTranscriptStore({ ...transcriptOptions(config), now: () => Date.UTC(2026, 9, 11, 20, 3, 22) }),
    createLive: async (params) => {
      liveCalls.push(params);
      return { session: { id: "sess" }, transport: { type: "webrtc", sdp: "v=0 answer" } };
    },
  });

  before(async () => {
    server = createServer((req, res) => {
      void handler(req, res).then((handled) => {
        if (!handled) {
          res.statusCode = 404;
          res.end();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    base = `http://127.0.0.1:${address.port}`;
  });
  after(() => server.close());

  const post = (route: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${TALK_ROUTE}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: config.miniAppOrigin, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  it("serves health with no-store and the marker header", async () => {
    const response = await fetch(`${base}${TALK_ROUTE}health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, service: "telegram-talk", version: 2 });
    assert.equal(response.headers.get("cache-control"), "no-store, max-age=0");
    assert.equal(response.headers.get("x-telegram-talk"), "v2");
    assert.ok(response.headers.get("content-type")!.startsWith("application/json"));
  });

  it("serves the allow-listed Mini App files and nothing else", async () => {
    const index = await fetch(`${base}${TALK_ROUTE}`);
    assert.equal(index.status, 200);
    assert.equal(index.headers.get("content-security-policy"), CSP);
    assert.ok(index.headers.get("content-type")!.startsWith("text/html"));
    assert.ok((await index.text()).includes("waveform"));
    const app = await fetch(`${base}${TALK_ROUTE}app.js`);
    assert.equal(app.status, 200);
    const source = await app.text();
    const imports = [...source.matchAll(/(?:from\s+|import\()["'](\.\/[^"']+)["']/gu)].map((m) => m[1]!);
    assert.ok(imports.includes("./talk-state.js"));
    assert.ok(imports.includes("./waveform-visualizer.js"));
    for (const specifier of imports) {
      const asset = await fetch(`${base}${TALK_ROUTE}${specifier.replace(/^\.\//u, "")}`);
      assert.equal(asset.status, 200, specifier);
      assert.equal(asset.headers.get("content-type"), "text/javascript; charset=utf-8");
    }
    assert.equal((await fetch(`${base}${TALK_ROUTE}../package.json`)).status, 404);
    assert.equal((await fetch(`${base}${TALK_ROUTE}PLAN.md`)).status, 404);
    for (const gone of ["subscription-audio.js", "subscription-worklet.js", "health/voice"]) {
      assert.equal((await fetch(`${base}${TALK_ROUTE}${gone}`)).status, 404, gone);
    }
    for (const file of ["index.html", "styles.css", "app.js", "accent-theme.js", "talk-state.js", "orb-visualizer.js", "waveform-visualizer.js", "media-session.js", "call-support.js"]) {
      const asset = await fetch(`${base}${TALK_ROUTE}${file}`);
      assert.equal(asset.status, 200, file);
      assert.equal(asset.headers.get("content-security-policy"), CSP, file);
      await asset.arrayBuffer();
    }
    assert.equal((await fetch(`${base}/other`)).status, 404);
    assert.equal((await fetch(`${base}${TALK_ROUTE}styles.css`, { method: "DELETE" })).status, 405);
  });

  it("exchange: authenticates once, issues a talk token, then rejects the replay", async () => {
    const initData = signedInitData(ownerFields());
    const first = await post("api/exchange", { initData });
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("cache-control"), "no-store, max-age=0");
    const body = (await first.json()) as { talkToken: string; expiresAtMs: number; live: Record<string, unknown>; app: unknown };
    assert.deepEqual(Object.keys(body).sort(), ["app", "expiresAtMs", "live", "talkToken"]);
    assert.equal(typeof body.talkToken, "string");
    assert.deepEqual(body.app, { assistantName: "Ada" });
    assert.deepEqual(Object.keys(body.live).sort(), ["available", "model", "reason", "voice", "voices"]);
    assert.equal(body.live.available, true);
    assert.equal(body.live.model, "gpt-live-1");
    assert.equal(JSON.stringify(body).includes(config.ownerId), false);
    assert.equal(JSON.stringify(body).includes("fixture-key"), false);
    assert.equal(JSON.stringify(body).includes(BOT_TOKEN), false);
    assert.equal(tokens.verify(`Bearer ${body.talkToken}`, Date.now()), true);

    const replayed = await post("api/exchange", { initData });
    assert.equal(replayed.status, 401);
    assert.deepEqual(await replayed.json(), { error: "authentication_failed" });
    assert.ok(logs.includes("exchange rejected stage=replay reason=replay_rejected"));
  });

  it("exchange: rejects cross-origin, wrong content type, extra keys and bad json without leaking", async () => {
    const initData = signedInitData(ownerFields());
    assert.equal((await post("api/exchange", { initData }, { origin: "https://attacker.example" })).status, 403);
    assert.equal((await post("api/exchange", { initData }, { "content-type": "text/plain" })).status, 415);
    assert.equal((await post("api/exchange", { initData, extra: 1 })).status, 401);
    const broken = await post("api/exchange", `{"initData":"${BODY_MARKER}","broken":`);
    assert.equal(broken.status, 401);
    assert.equal(logs.some((line) => line.includes(BODY_MARKER)), false);
    assert.ok(logs.includes("exchange rejected stage=body reason=body_rejected"));
    const oversized = await post("api/exchange", { initData: "x".repeat(20_000) });
    assert.equal(oversized.status, 413);
  });

  it("exchange: rate-limits a client after repeated failures", async () => {
    const fresh = createTalkHttpHandler(config, {
      botToken: BOT_TOKEN,
      failures: new FailedAuthLimiter(60_000, 2),
      replay: { consume: async () => true },
      delegator: fake.delegator,
      log: () => undefined,
    });
    const limited = createServer((req, res) => void fresh(req, res));
    await new Promise<void>((resolve) => limited.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(limited.address() as { port: number }).port}${TALK_ROUTE}api/exchange`;
      const attempt = () =>
        fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", origin: config.miniAppOrigin },
          body: JSON.stringify({ initData: "hash=00" }),
        });
      assert.equal((await attempt()).status, 401);
      assert.equal((await attempt()).status, 401);
      assert.equal((await attempt()).status, 429);
    } finally {
      limited.close();
    }
  });

  it("exchange: fails closed without clobbering state when the replay file is corrupt", async () => {
    const corruptStateDir = tempDir("corrupt-replay-");
    const replayFile = path.join(corruptStateDir, "init-data-replay.json");
    writeFileSync(replayFile, "{not-json", { mode: 0o600 });
    const corruptLogs: string[] = [];
    const corruptConfig = fixtureConfig({ state_dir: corruptStateDir });
    const handlerWithFileReplay = createTalkHttpHandler(corruptConfig, {
      botToken: BOT_TOKEN,
      delegator: fake.delegator,
      log: (line) => corruptLogs.push(line),
    });
    const corruptServer = createServer((req, res) => void handlerWithFileReplay(req, res));
    await new Promise<void>((resolve) => corruptServer.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(corruptServer.address() as { port: number }).port}${TALK_ROUTE}api/exchange`;
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", origin: corruptConfig.miniAppOrigin },
        body: JSON.stringify({ initData: signedInitData(ownerFields()) }),
      });
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { error: "authentication_failed" });
      assert.ok(corruptLogs.includes("exchange rejected stage=replay reason=replay_rejected"));
      assert.equal(readFileSync(replayFile, "utf8"), "{not-json");
    } finally {
      corruptServer.close();
    }
  });

  it("session/delegate/interrupt/transcript/refresh require the talk token and the Mini App origin", async () => {
    for (const route of ["api/session", "api/delegate", "api/interrupt", "api/transcript", "api/refresh", "api/end"]) {
      assert.equal((await post(route, { sdp: "v=0" })).status, 401, route);
      assert.equal((await post(route, { sdp: "v=0" }, { authorization: "Bearer nope" })).status, 401, route);
      assert.equal((await post(route, {}, { origin: "https://attacker.example" })).status, 403, route);
      assert.equal((await fetch(`${base}${TALK_ROUTE}${route}`)).status, 405, route);
    }
    assert.equal(liveCalls.length, 0);
    assert.equal(fake.runs.length, 0);
  });

  it("session: exchanges the SDP offer server-side and returns only id + answer", async () => {
    const { token } = tokens.issue(Date.now());
    const auth = { authorization: `Bearer ${token}` };
    const response = await post("api/session", { sdp: "v=0\r\no=- offer", voice: "cedar" }, auth);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { session: { id: "sess" }, transport: { type: "webrtc", sdp: "v=0 answer" } });
    assert.deepEqual(
      liveCalls.map((call) => ({ ...(call as object), signal: undefined })),
      [{ sdpOffer: "v=0\r\no=- offer", voice: "cedar", history: undefined, signal: undefined }],
    );
    assert.equal((await post("api/session", { sdp: "not an offer" }, auth)).status, 400);
    assert.equal((await post("api/session", { sdp: "v=0 ok", history: [{ type: "bogus" }] }, auth)).status, 400);
  });

  it("delegate: streams the delegator's events as SSE; interrupt stops the turn", async () => {
    const { token } = tokens.issue(Date.now());
    const auth = { authorization: `Bearer ${token}` };
    const response = await post("api/delegate", { delegationId: "dlg_1", prompt: "what's up", context: "User: what's up" }, auth);
    assert.equal(response.status, 200);
    assert.ok(response.headers.get("content-type")!.startsWith("text/event-stream"));
    assert.equal(response.headers.get("cache-control"), "no-store, max-age=0");
    const text = await response.text();
    assert.equal(
      text,
      'event: delta\ndata: {"type":"delta","text":"hi"}\n\n' +
        'event: completed\ndata: {"type":"completed","text":"hi"}\n\n' +
        'event: done\ndata: {"type":"done"}\n\n',
    );
    assert.deepEqual(fake.runs, [{ delegationId: "dlg_1", prompt: "what's up", context: "User: what's up" }]);
    assert.equal((await post("api/delegate", { delegationId: "bad id!", prompt: "x" }, auth)).status, 400);
    const callId = "11111111-2222-4333-8444-555555555555";
    await (await post("api/delegate", { delegationId: "dlg_2", prompt: "x", callId }, auth)).text();
    assert.deepEqual(fake.runs[1], { delegationId: "dlg_2", prompt: "x", context: "", callId });
    assert.equal((await post("api/delegate", { delegationId: "dlg_3", prompt: "x", callId: "../x" }, auth)).status, 400);
    await (await post("api/delegate", { delegationId: "dlg_4", prompt: "", context: "User: hmm", callId, mode: "background" }, auth)).text();
    assert.deepEqual(fake.runs[2], { delegationId: "dlg_4", prompt: "", context: "User: hmm", callId, mode: "background" });
    assert.equal((await post("api/delegate", { delegationId: "dlg_5", prompt: "x", mode: "loud" }, auth)).status, 400);
    const interrupt = await post("api/interrupt", {}, auth);
    assert.deepEqual(await interrupt.json(), { ok: true, interrupted: true });
    assert.equal(fake.interrupted(), 1);
  });

  it("refresh: a valid token is exchanged for a fresh one with a new expiry; the old one stops working", async () => {
    const issuedAt = Date.now();
    const { token } = tokens.issue(issuedAt);
    const response = await post("api/refresh", {}, { authorization: `Bearer ${token}` });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store, max-age=0");
    const body = (await response.json()) as { talkToken: string; expiresAtMs: number };
    assert.equal(typeof body.talkToken, "string");
    assert.notEqual(body.talkToken, token);
    assert.ok(body.expiresAtMs >= issuedAt + 60_000);
    assert.equal(tokens.verify(`Bearer ${body.talkToken}`, Date.now()), true);
    assert.equal(tokens.verify(`Bearer ${token}`, Date.now()), false);
    assert.equal((await post("api/refresh", {}, { authorization: `Bearer ${token}` })).status, 401);
  });

  it("end: wraps the call up right away; a call that just stops gets wrapped up after the idle time", async () => {
    const { token } = tokens.issue(Date.now());
    const auth = { authorization: `Bearer ${token}` };
    const callId = "22222222-2222-4333-8444-555555555555";
    const ended = await post("api/end", { callId }, auth);
    assert.equal(ended.status, 200);
    assert.deepEqual(await ended.json(), { ok: true });
    assert.deepEqual(fake.wrappedUp, [callId]);
    // The page sends api/end on every close: a repeat (or a call with no spoken turn) is still 200.
    const repeat = await post("api/end", { callId }, auth);
    assert.equal(repeat.status, 200);
    assert.deepEqual(await repeat.json(), { ok: true });
    const silent = await post("api/end", { callId: "44444444-2222-4333-8444-555555555555" }, auth);
    assert.deepEqual(await silent.json(), { ok: true });
    assert.equal((await post("api/end", { callId: "nope" }, auth)).status, 400);

    // Idle fallback: a transcript batch arms the timer; no end call, no further batch → wrap-up.
    const idle = fakeDelegator();
    const quick = createTalkHttpHandler({ ...config, wrapup: { ...config.wrapup, idleMs: 120 } }, {
      botToken: BOT_TOKEN,
      tokens,
      replay: { consume: async () => true },
      delegator: idle.delegator,
      transcripts: createTranscriptStore({ dir: tempDir(), now: () => Date.UTC(2026, 9, 11, 20, 3, 22) }),
      log: () => undefined,
    });
    const idleServer = createServer((req, res) => void quick(req, res));
    await new Promise<void>((resolve) => idleServer.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(idleServer.address() as { port: number }).port}${TALK_ROUTE}api/transcript`;
      const other = "33333333-2222-4333-8444-555555555555";
      const batch = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", origin: config.miniAppOrigin, ...auth },
        body: JSON.stringify({ callId: other, items: [{ id: "x1", speaker: "user", text: "bye", atMs: Date.now() }] }),
      });
      assert.equal(batch.status, 200);
      assert.deepEqual(idle.wrappedUp, []);
      // An empty batch is the browser's heartbeat: it re-arms the timer like a real one.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const heartbeat = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", origin: config.miniAppOrigin, ...auth },
        body: JSON.stringify({ callId: other, items: [] }),
      });
      assert.deepEqual(await heartbeat.json(), { ok: true, stored: 0 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(idle.wrappedUp, [], "the heartbeat pushed the idle wrap-up back");
      await new Promise((resolve) => setTimeout(resolve, 140));
      assert.deepEqual(idle.wrappedUp, [other]);
    } finally {
      idleServer.close();
    }
  });

  it("transcript: stores finalized lines per call, idempotently, and rejects malformed items", async () => {
    const { token } = tokens.issue(Date.now());
    const auth = { authorization: `Bearer ${token}` };
    const atMs = Date.UTC(2026, 9, 11, 20, 3, 25);
    const items = [
      { id: "c1-1", speaker: "user", text: "what's on today", atMs },
      { id: "c1-2", speaker: "assistant", text: "Let me check.", atMs: atMs + 800 },
      { id: "c1-3", speaker: "hermes", text: "Nothing on the calendar.", atMs: atMs + 4_000 },
    ];
    const first = await post("api/transcript", { callId: "11111111-2222-4333-8444-555555555555", items }, auth);
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { ok: true, stored: 3 });
    const again = await post("api/transcript", { callId: "11111111-2222-4333-8444-555555555555", items: items.slice(1) }, auth);
    assert.deepEqual(await again.json(), { ok: true, stored: 0 });
    const files = readdirSync(transcriptDir);
    assert.deepEqual(files, ["2026-10-11-200322-talk.md"]);
    const text = readFileSync(path.join(transcriptDir, files[0]!), "utf8");
    assert.ok(text.includes("20:03:25 Sam: what's on today\n20:03:25 Ada: Let me check.\n20:03:29 Ada (agent): Nothing on the calendar.\n"), text);
    assert.equal(text.includes(config.ownerId), false);

    const bad = async (body: unknown) => (await post("api/transcript", body, auth)).status;
    assert.equal(await bad({ callId: "x", items }), 400);
    assert.equal(await bad({ callId: "11111111-2222-4333-8444-555555555555", items: [{ id: "q", speaker: "bot", text: "x", atMs }] }), 400);
    assert.equal(await bad({ callId: "11111111-2222-4333-8444-555555555555", items: [{ id: "q", speaker: "user", text: 1, atMs }] }), 400);
    assert.equal(await bad({ callId: "11111111-2222-4333-8444-555555555555", items: "nope" }), 400);
    assert.equal(await bad({ callId: "11111111-2222-4333-8444-555555555555", items: [] }), 200);
    assert.equal(logs.some((line) => line.includes("what's on today")), false, "transcript text never hits the log");
  });

  it("delegate: a browser that disconnects mid-stream cancels that run", async () => {
    const { token } = tokens.issue(Date.now());
    const controller = new AbortController();
    const pending = fetch(`${base}${TALK_ROUTE}api/delegate`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: config.miniAppOrigin, authorization: `Bearer ${token}` },
      body: JSON.stringify({ delegationId: "hang_1", prompt: "slow", context: "" }),
      signal: controller.signal,
    });
    const response = await pending;
    assert.equal(response.status, 200);
    controller.abort();
    for (let attempt = 0; attempt < 50 && fake.cancelled.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(fake.cancelled, ["hang_1"]);
  });
});

describe("api/delegate with the real delegator", () => {
  it("streams SSE to the browser without ever leaking the API server key or the bot token", async () => {
    const apiKey = "fixture-api-server-key-SECRET";
    const hermesSeen: Array<{ url: string; authorization: string }> = [];
    let mode: "ok" | "error" | "reject" = "ok";
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      hermesSeen.push({ url: String(url), authorization: (init!.headers as Record<string, string>).authorization });
      if (String(url).endsWith("/api/sessions")) return new Response("{}", { status: 201 });
      if (mode === "reject") return new Response(JSON.stringify({ error: `bad key ${apiKey}` }), { status: 401 });
      const frames =
        mode === "error"
          ? [{ event: "error", data: { message: `upstream said ${apiKey} ${BOT_TOKEN}` } }]
          : [
              { event: "assistant.delta", data: { delta: "All good." } },
              { event: "assistant.completed", data: { content: "All good." } },
            ];
      return new Response(frames.map((f) => `event: ${f.event}\ndata: ${JSON.stringify(f.data)}\n\n`).join(""), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;
    const env = { API_SERVER_KEY: apiKey, TELEGRAM_BOT_TOKEN: BOT_TOKEN, OPENAI_API_KEY: "fixture-live-key" };
    const own = fixtureConfig();
    const delegator = createDelegator({ config: own, env, fetchImpl, wrapUpGraceMs: 0 });
    const tokens = createLaunchTokenStore(60_000);
    const handler = createTalkHttpHandler(own, { env, botToken: BOT_TOKEN, tokens, delegator, replay: { consume: async () => true }, log: () => undefined });
    const server = createServer((req, res) => void handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}${TALK_ROUTE}api/delegate`;
      const { token } = tokens.issue(Date.now());
      const bodies: string[] = [];
      for (const next of ["ok", "error", "reject"] as const) {
        mode = next;
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", origin: own.miniAppOrigin, authorization: `Bearer ${token}` },
          body: JSON.stringify({ delegationId: `d-${next}`, prompt: "status?", callId: "55555555-2222-4333-8444-555555555555" }),
        });
        assert.equal(response.status, 200);
        bodies.push(await response.text());
      }
      assert.ok(bodies[0]!.includes('"type":"completed","text":"All good."'), bodies[0]);
      assert.ok(bodies[1]!.includes('"code":"hermes_turn_failed"'), bodies[1]);
      assert.ok(bodies[2]!.includes('"code":"hermes_auth_rejected"'), bodies[2]);
      for (const body of bodies) {
        assert.equal(body.includes(apiKey), false);
        assert.equal(body.includes(BOT_TOKEN), false);
        assert.equal(body.includes("fixture-live-key"), false);
      }
      assert.ok(hermesSeen.length > 0 && hermesSeen.every((call) => call.authorization === `Bearer ${apiKey}` && call.url.startsWith("http://127.0.0.1:8642/")));
    } finally {
      server.close();
    }
  });
});
