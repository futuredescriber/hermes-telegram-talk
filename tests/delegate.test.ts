import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { VOICE_LIVE_TURN_NOTE } from "../src/service/brief.ts";
import { BACKGROUND_TURN_NOTE, backgroundMessage, createDelegator, delegationMessage, parseSse, SPOKEN_TURN_NOTE, WRAPUP_TURN_NOTE, type DelegateEvent } from "../src/service/delegate.ts";
import type { TranscriptItem, TranscriptStore } from "../src/service/transcript-store.ts";
import { fixtureConfig, sseBody } from "./helpers.ts";

const HERMES_KEY_FIXTURE = "fixture-api-server-key";
const config = fixtureConfig();
const env = { API_SERVER_KEY: HERMES_KEY_FIXTURE };

type Call = { url: string; init: RequestInit };
type Frames = Array<{ event: string; data: unknown }>;

/** Config with test-sized limits (below what config.toml validation allows). */
function quick(turnTimeoutMs: number, backgroundTimeoutMs = 5_000) {
  return { ...config, hermes: { ...config.hermes, turnTimeoutMs, backgroundTimeoutMs } };
}

async function waitFor(check: () => boolean, ms = 2_000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** The owner's chat and the call transcript, as the delegator sees them. */
function owner() {
  const posted: string[] = [];
  const appended: Array<{ callId: string; items: TranscriptItem[] }> = [];
  const transcripts: TranscriptStore = {
    append: async (callId, items) => {
      appended.push({ callId, items });
      return items.length;
    },
    readTail: async (callId, maxChars) => (callId === "ee14d1d3-eddf-4451-a1c7-18ff498e0659" ? `17:18 Owner: and the contact details?\n17:18 Assistant: I'll send them to your chat.\n`.slice(-maxChars) : ""),
  };
  return { posted, appended, transcripts, notifyOwner: async (text: string) => void posted.push(text) };
}

/** A fake api_server: records calls, answers session create then streams the given frames. */
function fakeHermes(
  frames: Frames,
  options: { createStatus?: number; hang?: boolean; holdAbort?: boolean } = {},
) {
  const calls: Call[] = [];
  // `holdAbort`: an aborted hanging stream does not end until `release()` — stands in for
  // api_server still winding the old run down after our interrupt.
  const held: Array<() => void> = [];
  // Hanging streams in order; `complete(i, frames)` lets the i-th run finish later.
  const open: Array<ReadableStreamDefaultController<Uint8Array>> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const auth = (init!.headers as Record<string, string>).authorization;
    calls.push({ url: String(url), init: init! });
    if (auth !== `Bearer ${HERMES_KEY_FIXTURE}`) return new Response("{}", { status: 401 });
    if (String(url).endsWith("/api/sessions")) return new Response("{}", { status: options.createStatus ?? 201 });
    if (options.hang) {
      return new Response(
        new ReadableStream({
          start(controller) {
            open.push(controller);
            controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
            init!.signal?.addEventListener("abort", () => {
              const end = () => controller.error(new Error("aborted"));
              if (options.holdAbort) held.push(end);
              else end();
            });
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    return new Response(sseBody(frames), { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  const release = () => held.splice(0).forEach((end) => end());
  const complete = (index: number, more: Frames) => {
    open[index]!.enqueue(new TextEncoder().encode(sseBody(more)));
    open[index]!.close();
  };
  return { calls, fetchImpl, release, complete };
}

async function collect(run: Promise<void>, events: DelegateEvent[]): Promise<DelegateEvent[]> {
  await run;
  return events;
}

describe("delegationMessage", () => {
  it("puts the spoken request first and the recent exchange after it (the request is the recall query)", () => {
    const message = delegationMessage("  what's   on today ", "User: hi\nVoice assistant: hey");
    assert.ok(message.startsWith("what's on today\n\n"), message);
    assert.ok(message.includes("[Recent spoken conversation for context, newest last:\nUser: hi\nVoice assistant: hey]"));
    assert.equal(delegationMessage("x", ""), `x\n\n${SPOKEN_TURN_NOTE}`);
    assert.equal(delegationMessage("x", "   "), `x\n\n${SPOKEN_TURN_NOTE}`);
  });

  it("sends hermes.model / hermes.effort with every turn when configured", async () => {
    const hermes = fakeHermes([{ event: "assistant.completed", data: { content: "ok" } }]);
    const chosen = { ...config, hermes: { ...config.hermes, model: "opus", effort: "medium" } };
    const own = owner();
    const delegator = createDelegator({ config: chosen, env, fetchImpl: hermes.fetchImpl, wrapUpGraceMs: 0, ...own });
    const callId = "ee14d1d3-eddf-4451-a1c7-18ff498e0659";
    await delegator.run({ delegationId: "d1", prompt: "hi", context: "", callId }, () => undefined);
    await delegator.run({ delegationId: "bg", prompt: "", context: "User: thinking", callId, mode: "background" }, () => undefined);
    await delegator.wrapUp(callId);
    const bodies = hermes.calls.filter((call) => call.url.endsWith("/chat/stream")).map((call) => JSON.parse(String(call.init.body)) as Record<string, unknown>);
    assert.equal(bodies.length, 3);
    for (const body of bodies) assert.deepEqual([body.model, body.model_options], ["opus", { reasoning_effort: "medium" }]);
  });

  it("ends every spoken request with the spoken-turn note so a superseded read-along turn never sets the format", () => {
    // Without it, the turn after an aborted read-along can answer in the "Ready:" notes format.
    const message = delegationMessage("what does that clause mean", "User: so if the landlord says no");
    assert.ok(message.endsWith(`]\n\n${SPOKEN_TURN_NOTE}`), message);
    for (const hint of ["Spoken request", "answer the owner directly", "not a read-along"]) assert.ok(SPOKEN_TURN_NOTE.includes(hint), hint);
  });

  it("caps the request and keeps the newest end of a long context", () => {
    const message = delegationMessage("p".repeat(5_000), `${"old ".repeat(2_000)}NEWEST`);
    assert.ok(message.startsWith("p".repeat(4_000) + "\n\n"));
    assert.ok(message.includes("NEWEST]\n\n"));
    assert.ok(message.length < 4_000 + 9_000 + SPOKEN_TURN_NOTE.length + 100);
  });

  it("a background turn sends the note and the exchange, never a spoken request", () => {
    const message = backgroundMessage("User: so the delivery van is late again\nVoice assistant: mm");
    assert.ok(message.startsWith(BACKGROUND_TURN_NOTE));
    assert.ok(message.endsWith("[Spoken exchange so far, newest last:\nUser: so the delivery van is late again\nVoice assistant: mm]"));
    for (const hint of ["thinking out loud", "not asked", "Ready:", "not spoken", "120 words"]) assert.ok(BACKGROUND_TURN_NOTE.includes(hint), hint);
  });
});

describe("parseSse", () => {
  it("splits frames, ignores comments and joins multi-line data", async () => {
    const body = new Response(": keepalive\n\nevent: a\ndata: 1\ndata: 2\n\ndata: {\"b\":true}\n\n").body!;
    const frames = [];
    for await (const frame of parseSse(body)) frames.push(frame);
    assert.deepEqual(frames, [
      { event: "a", data: "1\n2" },
      { event: "message", data: '{"b":true}' },
    ]);
  });
});

describe("delegator", () => {
  it("creates the Talk session once, streams deltas/tools/completion, and sends the note in the message", async () => {
    const hermes = fakeHermes([
      { event: "run.started", data: {} },
      { event: "assistant.delta", data: { delta: "Checking. " } },
      { event: "tool.started", data: { tool_name: "memory_search" } },
      { event: "assistant.delta", data: { delta: "Nothing today." } },
      { event: "assistant.completed", data: { content: "Checking. Nothing today." } },
      { event: "done", data: {} },
    ]);
    const delegator = createDelegator({ config, env: { API_SERVER_KEY: HERMES_KEY_FIXTURE }, fetchImpl: hermes.fetchImpl });
    const events: DelegateEvent[] = [];
    await collect(delegator.run({ delegationId: "d1", prompt: "anything today?", context: "User: anything today?" }, (e) => events.push(e)), events);
    assert.deepEqual(events, [
      { type: "delta", text: "Checking. " },
      { type: "tool", name: "memory_search" },
      { type: "delta", text: "Nothing today." },
      { type: "completed", text: "Checking. Nothing today." },
      { type: "done" },
    ]);
    assert.equal(hermes.calls[0]!.url, "http://127.0.0.1:8642/api/sessions");
    assert.deepEqual(JSON.parse(String(hermes.calls[0]!.init.body)), { id: "telegram-talk", title: "Telegram Talk", source: "api_server" });
    assert.equal(hermes.calls[1]!.url, "http://127.0.0.1:8642/api/sessions/telegram-talk/chat/stream");
    const body = JSON.parse(String(hermes.calls[1]!.init.body)) as { message: string; system_message?: unknown };
    assert.ok(body.message.startsWith("anything today?"));
    assert.ok(body.message.includes("[Recent spoken conversation for context, newest last:\nUser: anything today?]"));
    assert.ok(typeof body.system_message === "string" && body.system_message.startsWith("# Talk call — "), "the brief rides as system_message");
    assert.ok((body.system_message as string).includes(VOICE_LIVE_TURN_NOTE));
    assert.ok(!body.message.includes(VOICE_LIVE_TURN_NOTE), "the voice note is in the brief, not repeated per turn");
    assert.ok((body.system_message as string).includes("Hermes session: telegram-talk"));
    assert.ok(!("model" in body) && !("model_options" in body), "no model keys unless configured");

    const again: DelegateEvent[] = [];
    await collect(delegator.run({ delegationId: "d2", prompt: "again", context: "" }, (e) => again.push(e)), again);
    assert.equal(hermes.calls.length, 3, "session create is not repeated");
    assert.equal(delegator.busy, false);
  });

  it("gives each call its own Hermes session and the same brief on every turn of that call", async () => {
    const hermes = fakeHermes([{ event: "assistant.completed", data: { content: "ok" } }]);
    // 2026-10-21 14:03 in the configured zone; the clock advances a minute per read, so a brief rebuilt on
    // a later turn would carry a different header and break the equality below.
    let ticks = 0;
    const now = () => Date.parse("2026-10-21T19:03:20Z") + ticks++ * 60_000;
    const chicago = fixtureConfig({ transcripts: { time_zone: "America/Chicago" } });
    const delegator = createDelegator({ config: chicago, env, fetchImpl: hermes.fetchImpl, now });
    const callId = "ee14d1d3-eddf-4451-a1c7-18ff498e0659";
    await delegator.run({ delegationId: "d1", prompt: "how's my week", context: "", callId }, () => undefined);
    await delegator.run({ delegationId: "d2", prompt: "and money?", context: "User: how's my week", callId }, () => undefined);
    assert.deepEqual(JSON.parse(String(hermes.calls[0]!.init.body)), {
      id: `telegram-talk-${callId}`,
      title: "Talk call 2026-10-21 14:03",
      source: "api_server",
    });
    const streams = hermes.calls.filter((call) => call.url.endsWith("/chat/stream"));
    assert.equal(streams.length, 2);
    assert.ok(streams.every((call) => call.url === `http://127.0.0.1:8642/api/sessions/telegram-talk-${callId}/chat/stream`));
    const bodies = streams.map((call) => JSON.parse(String(call.init.body)) as { message: string; system_message: string });
    assert.equal(bodies[0]!.system_message, bodies[1]!.system_message, "byte-identical across the call (cache prefix)");
    assert.ok(bodies[0]!.system_message.includes(`Hermes session: telegram-talk-${callId}`));
    assert.ok(bodies[1]!.system_message.startsWith("# Talk call — 2026-10-21 14:03 (Wednesday"), "turn 2 keeps the turn-1 brief");
    assert.equal(hermes.calls.filter((call) => call.url.endsWith("/api/sessions")).length, 1, "created once per call");

    // A second call gets its own session.
    const other = "11111111-2222-4333-8444-555555555555";
    await delegator.run({ delegationId: "d3", prompt: "hi", context: "", callId: other }, () => undefined);
    const creates = hermes.calls.filter((call) => call.url.endsWith("/api/sessions"));
    assert.equal(creates.length, 2);
    assert.equal((JSON.parse(String(creates[1]!.init.body)) as { id: string }).id, `telegram-talk-${other}`);
  });

  it("wraps a call up once: one more turn on the call session whose reply is posted to Telegram as the recap", async () => {
    const nowMs = Date.parse("2026-10-21T23:23:00Z");
    const hermes = fakeHermes([{ event: "assistant.completed", data: { content: "Covered the supplier switch. Sent: the two quotes. Open: the delivery day." } }]);
    const own = owner();
    const delegator = createDelegator({ config, env, fetchImpl: hermes.fetchImpl, now: () => nowMs, wrapUpGraceMs: 0, ...own });
    const callId = "ee14d1d3-eddf-4451-a1c7-18ff498e0659";
    await delegator.run({ delegationId: "d1", prompt: "which supplier is cheaper", context: "", callId }, () => undefined);
    assert.equal(await delegator.wrapUp(callId), true);
    assert.equal(await delegator.wrapUp(callId), false, "a second wrap-up of the same call does nothing");
    const streams = hermes.calls.filter((call) => call.url.endsWith("/chat/stream"));
    assert.equal(streams.length, 2);
    assert.equal(streams[1]!.url, `http://127.0.0.1:8642/api/sessions/telegram-talk-${callId}/chat/stream`);
    const body = JSON.parse(String(streams[1]!.init.body)) as { message: string; system_message: string };
    // The transcript tail comes first (memory recall keys off the start of the message), the note last.
    assert.ok(body.message.startsWith("[The end of the call's transcript, newest last:\n17:18 Owner: and the contact details?"), body.message);
    assert.ok(body.message.endsWith(WRAPUP_TURN_NOTE), body.message);
    assert.equal(body.system_message, (JSON.parse(String(streams[0]!.init.body)) as { system_message: string }).system_message, "same brief as the call");
    for (const hint of ["call ended", "told the owner", "do it now", "owner's chat", "Nothing to send."]) assert.ok(WRAPUP_TURN_NOTE.includes(hint), hint);
    assert.deepEqual(own.posted, ["Talk call recap:\nCovered the supplier switch. Sent: the two quotes. Open: the delivery day."]);
    assert.equal(own.appended.at(-1)!.items[0]!.text, "[recap sent to Telegram] Covered the supplier switch. Sent: the two quotes. Open: the delivery day.");
    assert.equal(own.appended.at(-1)!.items[0]!.speaker, "hermes");
  });

  it("a wrap-up after hanging up mid-turn waits for the backgrounded run and stays on the call's own session", async () => {
    const hanging = fakeHermes([], { hang: true });
    const chat = owner();
    const delegator = createDelegator({ config, env, fetchImpl: hanging.fetchImpl, wrapUpGraceMs: 0, ...chat });
    const callId = "ee14d1d3-eddf-4451-a1c7-18ff498e0659";
    const gone = new AbortController();
    const run = delegator.run({ delegationId: "d1", prompt: "look that up", context: "", callId }, () => undefined, gone.signal);
    await waitFor(() => hanging.calls.length === 2);
    gone.abort(); // End pressed mid-turn: the run is backgrounded
    await run;
    const wrap = delegator.wrapUp(callId);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(hanging.calls.length, 2, "no wrap-up turn while the backgrounded run holds the session");
    hanging.complete(0, [{ event: "assistant.completed", data: { content: "Found it." } }]);
    await waitFor(() => hanging.calls.length === 3);
    assert.equal(hanging.calls[2]!.url, `http://127.0.0.1:8642/api/sessions/telegram-talk-${callId}/chat/stream`, "same session, not the sibling");
    hanging.complete(1, [{ event: "assistant.completed", data: { content: "Recap." } }]);
    assert.equal(await wrap, true);
    assert.deepEqual(chat.posted, ["From your Talk call: Found it.", "Talk call recap:\nRecap."]);
  });

  it("wrap-up: 'Nothing to send.' posts nothing; a call with no spoken turn or wrap-up off never starts one", async () => {
    const callId = "ee14d1d3-eddf-4451-a1c7-18ff498e0659";
    const quiet = fakeHermes([{ event: "assistant.completed", data: { content: "Nothing to send." } }]);
    const own = owner();
    const delegator = createDelegator({ config, env, fetchImpl: quiet.fetchImpl, wrapUpGraceMs: 0, ...own });
    await delegator.run({ delegationId: "d1", prompt: "hi", context: "", callId }, () => undefined);
    assert.equal(await delegator.wrapUp(callId), true);
    assert.deepEqual(own.posted, []);
    assert.equal(own.appended.at(-1)!.items[0]!.text, "[recap: nothing to send]");

    const untouched = fakeHermes([{ event: "assistant.completed", data: { content: "Ready: nothing to add." } }]);
    const bg = createDelegator({ config, env, fetchImpl: untouched.fetchImpl, wrapUpGraceMs: 0, ...owner() });
    await bg.run({ delegationId: "bg-1", prompt: "", context: "User: thinking", callId, mode: "background" }, () => undefined);
    assert.equal(await bg.wrapUp(callId), false, "read-along only: nothing was promised");
    assert.equal(await bg.wrapUp("11111111-2222-4333-8444-555555555555"), false, "unknown call");
    assert.equal(untouched.calls.filter((call) => call.url.endsWith("/chat/stream")).length, 1);

    const off = createDelegator({ config: { ...config, wrapup: { ...config.wrapup, enabled: false } }, env, fetchImpl: untouched.fetchImpl, wrapUpGraceMs: 0, ...owner() });
    await off.run({ delegationId: "d1", prompt: "hi", context: "", callId }, () => undefined);
    assert.equal(await off.wrapUp(callId), false);
  });

  it("a background turn is aborted, not backgrounded to Telegram, when the call cannot wait", async () => {
    const hanging = fakeHermes([], { hang: true });
    const chat = owner();
    const delegator = createDelegator({ config: quick(40, 3_000), env, fetchImpl: hanging.fetchImpl, ...chat });
    const events: DelegateEvent[] = [];
    await delegator.run(
      { delegationId: "bg-1", prompt: "", context: "User: thinking out loud", callId: "call-1234", mode: "background" },
      (e) => events.push(e),
    );
    assert.deepEqual(events, [{ type: "error", code: "hermes_turn_timeout" }, { type: "done" }]);
    assert.ok(hanging.calls[1]!.init.signal!.aborted, "the Hermes run is interrupted");
    const body = JSON.parse(String(hanging.calls[1]!.init.body)) as { message: string };
    assert.ok(body.message.startsWith(BACKGROUND_TURN_NOTE));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(chat.posted, [], "nothing goes to Telegram for a background turn");
    assert.deepEqual(chat.appended, []);
  });

  it("tolerates an existing session (409) and reports auth / missing-key failures as codes", async () => {
    const existing = fakeHermes([{ event: "assistant.completed", data: { content: "ok" } }], { createStatus: 409 });
    const delegator = createDelegator({ config, env: { API_SERVER_KEY: HERMES_KEY_FIXTURE }, fetchImpl: existing.fetchImpl });
    const events: DelegateEvent[] = [];
    await collect(delegator.run({ delegationId: "d", prompt: "p", context: "" }, (e) => events.push(e)), events);
    assert.deepEqual(events, [{ type: "completed", text: "ok" }, { type: "done" }]);

    const noKey: DelegateEvent[] = [];
    await createDelegator({ config, env: {}, fetchImpl: existing.fetchImpl }).run({ delegationId: "d", prompt: "p", context: "" }, (e) => noKey.push(e));
    assert.deepEqual(noKey, [{ type: "error", code: "hermes_key_missing" }, { type: "done" }]);

    const wrongKey: DelegateEvent[] = [];
    await createDelegator({ config, env: { API_SERVER_KEY: "other" }, fetchImpl: existing.fetchImpl }).run({ delegationId: "d", prompt: "p", context: "" }, (e) => wrongKey.push(e));
    assert.deepEqual(wrongKey, [{ type: "error", code: "hermes_auth_rejected" }, { type: "done" }]);
  });

  it("reports a failed turn once (error + done, no stream-ended) and surfaces approval requests", async () => {
    const failing = fakeHermes([
      { event: "run.started", data: {} },
      { event: "approval.request", data: { command: "rm   -rf /tmp/x", choices: ["once", "deny"] } },
      { event: "error", data: { message: "boom" } },
      { event: "done", data: {} },
    ]);
    const delegator = createDelegator({ config, env: { API_SERVER_KEY: HERMES_KEY_FIXTURE }, fetchImpl: failing.fetchImpl });
    const events: DelegateEvent[] = [];
    await collect(delegator.run({ delegationId: "d", prompt: "p", context: "" }, (e) => events.push(e)), events);
    assert.deepEqual(events, [
      { type: "approval", command: "rm -rf /tmp/x" },
      { type: "error", code: "hermes_turn_failed" },
      { type: "done" },
    ]);
  });

  it("a call-time timeout keeps the agent's run alive and posts the reply to the owner's chat instead of aborting", async () => {
    const hanging = fakeHermes([], { hang: true });
    const chat = owner();
    const delegator = createDelegator({ config: quick(40), env, fetchImpl: hanging.fetchImpl, ...chat });
    const events: DelegateEvent[] = [];
    await delegator.run(
      { delegationId: "d1", prompt: "find the invoice template", context: "", callId: "call-1234" },
      (e) => events.push(e),
    );
    assert.deepEqual(events, [{ type: "backgrounded" }, { type: "done" }], "the browser is released at the limit");
    assert.equal(hanging.calls[1]!.init.signal!.aborted, false, "the Hermes stream (and run) stays alive");
    assert.equal(delegator.busy, false);
    assert.deepEqual(chat.posted, []);
    hanging.complete(0, [
      { event: "tool.started", data: { tool_name: "terminal" } },
      { event: "assistant.delta", data: { delta: "It's in the shared drive." } },
      { event: "assistant.completed", data: { content: "It's in the shared drive." } },
      { event: "done", data: {} },
    ]);
    await waitFor(() => chat.appended.length > 0);
    assert.deepEqual(chat.posted, ["From your Talk call: It's in the shared drive."]);
    assert.equal(chat.appended[0]!.callId, "call-1234");
    assert.deepEqual(
      chat.appended[0]!.items.map((item) => [item.id, item.speaker, item.text]),
      [["d1-telegram", "hermes", "[sent to Telegram] It's in the shared drive."]],
    );
    assert.equal(events.length, 2, "nothing more reaches the (gone) browser");
  });

  it("a browser that leaves mid-turn backgrounds it; an already-gone client never starts a turn", async () => {
    const hanging = fakeHermes([], { hang: true });
    const chat = owner();
    const delegator = createDelegator({ config, env, fetchImpl: hanging.fetchImpl, ...chat });
    const gone = new AbortController();
    const events: DelegateEvent[] = [];
    const run = delegator.run({ delegationId: "d1", prompt: "one", context: "" }, (e) => events.push(e), gone.signal);
    await waitFor(() => hanging.calls.length === 2);
    gone.abort();
    await run;
    assert.deepEqual(events, [{ type: "backgrounded" }, { type: "done" }]);
    assert.equal(hanging.calls[1]!.init.signal!.aborted, false, "the Hermes run was not interrupted");
    const already: DelegateEvent[] = [];
    await delegator.run({ delegationId: "d2", prompt: "two", context: "" }, (e) => already.push(e), gone.signal);
    assert.deepEqual(already, [{ type: "error", code: "client_gone" }, { type: "done" }]);
    assert.equal(hanging.calls.length, 2, "an already-gone client never starts a Hermes turn");
    hanging.complete(0, [{ event: "assistant.completed", data: { content: "Done." } }]);
    await waitFor(() => chat.posted.length > 0);
    assert.deepEqual(chat.posted, ["From your Talk call: Done."]);
  });

  it("a backgrounded turn of a call sends that call's next turn to its own sibling; another call is unaffected", async () => {
    const hanging = fakeHermes([], { hang: true });
    const chat = owner();
    const now = () => Date.parse("2026-10-21T20:03:20Z");
    const delegator = createDelegator({ config: quick(60_000, 3_000), env, fetchImpl: hanging.fetchImpl, now, ...chat });
    const callId = "ee14d1d3-eddf-4451-a1c7-18ff498e0659";
    const session = `telegram-talk-${callId}`;
    const creates = () => hanging.calls.filter((call) => call.url.endsWith("/api/sessions")).map((call) => JSON.parse(String(call.init.body)) as { id: string; title: string });
    const streams = () => hanging.calls.filter((call) => call.url.endsWith("/chat/stream"));

    // d1 reaches Hermes on the call's session, then the browser goes away: backgrounded.
    const gone1 = new AbortController();
    await Promise.all([
      delegator.run({ delegationId: "d1", prompt: "slow one", context: "", callId }, () => undefined, gone1.signal),
      waitFor(() => hanging.calls.length === 2).then(() => gone1.abort()),
    ]);
    assert.deepEqual(creates()[0], { id: session, title: "Talk call 2026-10-21 20:03", source: "api_server" } as never);

    // d2 (same call) must not share the live session: it goes to the call's sibling.
    const secondRun = delegator.run({ delegationId: "d2", prompt: "quick one", context: "", callId }, () => undefined);
    await waitFor(() => hanging.calls.length === 4);
    assert.deepEqual(creates()[1], { id: `${session}-2`, title: "Talk call 2026-10-21 20:03 (2)", source: "api_server" } as never);
    assert.equal(streams()[1]!.url, `http://127.0.0.1:8642/api/sessions/${session}-2/chat/stream`);
    hanging.complete(1, [{ event: "assistant.completed", data: { content: "Noon." } }]);
    await secondRun;

    // A different call while d1 still holds the background slot uses its own session, not a sibling.
    const other = "11111111-2222-4333-8444-555555555555";
    const thirdRun = delegator.run({ delegationId: "d3", prompt: "hi", context: "", callId: other }, () => undefined);
    await waitFor(() => hanging.calls.length === 6);
    assert.equal(creates()[2]!.id, `telegram-talk-${other}`);
    assert.equal(streams()[2]!.url, `http://127.0.0.1:8642/api/sessions/telegram-talk-${other}/chat/stream`);
    hanging.complete(2, [{ event: "assistant.completed", data: { content: "hey" } }]);
    await thirdRun;
    assert.equal(streams()[0]!.init.signal!.aborted, false, "the background run is untouched");
    hanging.complete(0, [{ event: "assistant.completed", data: { content: "Found it." } }]);
    await waitFor(() => chat.posted.length > 0);
  });

  it("one background run at a time; foreground turns meanwhile use the sibling session", async () => {
    const hanging = fakeHermes([], { hang: true });
    const chat = owner();
    const delegator = createDelegator({ config, env, fetchImpl: hanging.fetchImpl, ...chat });
    const stream = (index: number) => hanging.calls.filter((call) => call.url.endsWith("/chat/stream"))[index]!;

    // d1 reaches Hermes on the Talk session, then the call goes away: it is backgrounded.
    const gone1 = new AbortController();
    await Promise.all([
      delegator.run({ delegationId: "d1", prompt: "slow one", context: "" }, () => undefined, gone1.signal),
      waitFor(() => hanging.calls.length === 2).then(() => gone1.abort()),
    ]);

    // d2 must not share telegram-talk with the live d1 run: it creates and uses telegram-talk-2.
    const second: DelegateEvent[] = [];
    const secondRun = delegator.run({ delegationId: "d2", prompt: "quick one", context: "" }, (e) => second.push(e));
    await waitFor(() => hanging.calls.length === 4);
    assert.equal(hanging.calls[2]!.url, "http://127.0.0.1:8642/api/sessions");
    assert.deepEqual(JSON.parse(String(hanging.calls[2]!.init.body)), { id: "telegram-talk-2", title: "Telegram Talk (2)", source: "api_server" });
    assert.equal(stream(1).url, "http://127.0.0.1:8642/api/sessions/telegram-talk-2/chat/stream");
    hanging.complete(1, [{ event: "assistant.completed", data: { content: "Noon." } }]);
    await secondRun;
    assert.deepEqual(second, [{ type: "completed", text: "Noon." }, { type: "done" }]);
    assert.equal(stream(0).init.signal!.aborted, false, "the background run is untouched by the new turn");

    // d3 also outlives the call while d1 still holds the background slot: that one is stopped.
    const gone3 = new AbortController();
    const third: DelegateEvent[] = [];
    const thirdRun = delegator.run({ delegationId: "d3", prompt: "another slow one", context: "" }, (e) => third.push(e), gone3.signal);
    await waitFor(() => hanging.calls.length === 5);
    gone3.abort();
    await thirdRun;
    assert.deepEqual(third, [{ type: "error", code: "client_gone" }, { type: "done" }]);
    assert.ok(stream(2).init.signal!.aborted);

    // Once d1 finishes (and is delivered) the Talk session is free again.
    hanging.complete(0, [{ event: "assistant.completed", data: { content: "Found it." } }]);
    await waitFor(() => chat.posted.length > 0);
    assert.deepEqual(chat.posted, ["From your Talk call: Found it."]);
    const fourthRun = delegator.run({ delegationId: "d4", prompt: "next", context: "" }, () => undefined);
    await waitFor(() => hanging.calls.length === 6);
    assert.equal(stream(3).url, "http://127.0.0.1:8642/api/sessions/telegram-talk/chat/stream");
    hanging.complete(3, [{ event: "assistant.completed", data: { content: "ok" } }]);
    await fourthRun;
  });

  it("a background run that hits the hard cap is stopped and Telegram gets one short line", async () => {
    const hanging = fakeHermes([], { hang: true });
    const chat = owner();
    const delegator = createDelegator({ config: quick(20, 40), env, fetchImpl: hanging.fetchImpl, ...chat });
    const events: DelegateEvent[] = [];
    await delegator.run({ delegationId: "d1", prompt: "find   the repo", context: "" }, (e) => events.push(e));
    assert.deepEqual(events, [{ type: "backgrounded" }, { type: "done" }]);
    await waitFor(() => chat.posted.length > 0);
    assert.equal(chat.posted.length, 1);
    assert.match(chat.posted[0]!, /^From your Talk call: I stopped "find the repo" after \d+ minutes without an answer\.$/u);
    assert.ok(hanging.calls[1]!.init.signal!.aborted, "the run is interrupted at the cap");
  });

  it("a background run that fails posts one short failure line", async () => {
    const hanging = fakeHermes([], { hang: true });
    const chat = owner();
    const delegator = createDelegator({ config: quick(20), env, fetchImpl: hanging.fetchImpl, ...chat });
    await delegator.run({ delegationId: "d1", prompt: "check the logs", context: "" }, () => undefined);
    hanging.complete(0, [{ event: "error", data: { message: "boom" } }, { event: "done", data: {} }]);
    await waitFor(() => chat.posted.length > 0);
    assert.deepEqual(chat.posted, ['From your Talk call: I couldn\'t finish "check the logs": it stopped before there was an answer.']);
  });

  it("only a real connection failure is reported as unreachable", async () => {
    const refused = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const events: DelegateEvent[] = [];
    await createDelegator({ config, env, fetchImpl: refused }).run({ delegationId: "d", prompt: "p", context: "" }, (e) => events.push(e));
    assert.deepEqual(events, [{ type: "error", code: "hermes_unreachable" }, { type: "done" }]);
    const serverError = (async (url: string | URL | Request) =>
      String(url).endsWith("/api/sessions") ? new Response("{}", { status: 201 }) : new Response("{}", { status: 502 })) as typeof fetch;
    const http: DelegateEvent[] = [];
    await createDelegator({ config, env, fetchImpl: serverError }).run({ delegationId: "d", prompt: "p", context: "" }, (e) => http.push(e));
    assert.deepEqual(http, [{ type: "error", code: "hermes_http_502" }, { type: "done" }]);
  });

  it("forwards mid-turn commentary that was not already streamed", async () => {
    const hermes = fakeHermes([
      { event: "assistant.commentary", data: { text: "This needs a few minutes, I'll send it to Telegram.", already_streamed: false } },
      { event: "assistant.commentary", data: { text: "Streamed already.", already_streamed: true } },
      { event: "assistant.completed", data: { content: "Done." } },
    ]);
    const events: DelegateEvent[] = [];
    await createDelegator({ config, env, fetchImpl: hermes.fetchImpl }).run({ delegationId: "d", prompt: "p", context: "" }, (e) => events.push(e));
    assert.deepEqual(events, [
      { type: "commentary", text: "This needs a few minutes, I'll send it to Telegram." },
      { type: "completed", text: "Done." },
      { type: "done" },
    ]);
  });

  it("supersedes an in-flight turn with a newer delegation and can be interrupted", async () => {
    const hanging = fakeHermes([], { hang: true });
    const delegator = createDelegator({ config, env: { API_SERVER_KEY: HERMES_KEY_FIXTURE }, fetchImpl: hanging.fetchImpl });
    const first: DelegateEvent[] = [];
    const firstRun = delegator.run({ delegationId: "d1", prompt: "one", context: "" }, (e) => first.push(e));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(delegator.busy, true);
    const second: DelegateEvent[] = [];
    const secondRun = delegator.run({ delegationId: "d2", prompt: "two", context: "" }, (e) => second.push(e));
    await firstRun;
    assert.deepEqual(first, [{ type: "error", code: "superseded" }, { type: "done" }]);
    assert.ok(hanging.calls[1]!.init.signal!.aborted, "the first Hermes stream was aborted");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(delegator.interrupt(), true);
    await secondRun;
    assert.deepEqual(second, [{ type: "error", code: "interrupted" }, { type: "done" }]);
    assert.equal(delegator.interrupt(), false);
  });

  it("starts the superseding turn only after the old stream has ended", async () => {
    const hanging = fakeHermes([], { hang: true, holdAbort: true });
    const delegator = createDelegator({ config, env: { API_SERVER_KEY: HERMES_KEY_FIXTURE }, fetchImpl: hanging.fetchImpl });
    const first: DelegateEvent[] = [];
    const firstRun = delegator.run({ delegationId: "d1", prompt: "one", context: "" }, (e) => first.push(e));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second: DelegateEvent[] = [];
    const secondRun = delegator.run({ delegationId: "d2", prompt: "two", context: "" }, (e) => second.push(e));
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.ok(hanging.calls[1]!.init.signal!.aborted, "the old stream was interrupted at once");
    assert.equal(hanging.calls.length, 2, "no new chat/stream while the old one is still open");
    assert.deepEqual(first, [], "the old run has not ended yet");
    assert.equal(delegator.busy, true);
    hanging.release();
    await firstRun;
    assert.deepEqual(first, [{ type: "error", code: "superseded" }, { type: "done" }]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(hanging.calls.length, 3, "the new chat/stream started after the old run ended");
    assert.equal(hanging.calls[2]!.url, "http://127.0.0.1:8642/api/sessions/telegram-talk/chat/stream");
    assert.equal(delegator.interrupt(), true);
    hanging.release();
    await secondRun;
    assert.deepEqual(second, [{ type: "error", code: "interrupted" }, { type: "done" }]);
  });

  it("a superseding turn whose browser leaves while waiting never reaches Hermes", async () => {
    const hanging = fakeHermes([], { hang: true, holdAbort: true });
    const delegator = createDelegator({ config, env: { API_SERVER_KEY: HERMES_KEY_FIXTURE }, fetchImpl: hanging.fetchImpl });
    const firstRun = delegator.run({ delegationId: "d1", prompt: "one", context: "" }, () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const gone = new AbortController();
    const second: DelegateEvent[] = [];
    const secondRun = delegator.run({ delegationId: "d2", prompt: "two", context: "" }, (e) => second.push(e), gone.signal);
    await new Promise((resolve) => setTimeout(resolve, 20));
    gone.abort();
    hanging.release();
    await Promise.all([firstRun, secondRun]);
    assert.deepEqual(second, [{ type: "error", code: "client_gone" }, { type: "done" }]);
    assert.equal(hanging.calls.length, 2, "the second turn was never posted");
    assert.equal(delegator.busy, false);
  });
});
