// Browser-side helpers that carry no DOM (web/call-support.js, web/talk-state.js): exercised in
// node with injected timers and fetch.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  approvalNoticeLine,
  createContextCursor,
  createPrefetchPolicy,
  createDisconnectGrace,
  createTranscriptSync,
  delegationOutcomeLine,
  tokenRefreshDelayMs,
} from "../web/call-support.js";
import {
  OPENING_GREETINGS,
  chooseOpeningGreeting,
  createFailClosedController,
  createStartupDeadline,
  openingGreetingInstruction,
} from "../web/talk-state.js";

type Timer = { at: number; fn: () => void; id: number };
function fakeClock() {
  let nowMs = 1_000;
  let nextId = 1;
  const timers: Timer[] = [];
  return {
    now: () => nowMs,
    setTimeout: (fn: () => void, ms: number) => {
      const timer = { at: nowMs + ms, fn, id: nextId++ };
      timers.push(timer);
      return timer.id;
    },
    clearTimeout: (id: number) => {
      const index = timers.findIndex((t) => t.id === id);
      if (index !== -1) timers.splice(index, 1);
    },
    async advance(ms: number) {
      const target = nowMs + ms;
      while (true) {
        const due = timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.splice(timers.indexOf(due), 1);
        nowMs = due.at;
        due.fn();
        await Promise.resolve();
      }
      nowMs = target;
    },
    pending: () => timers.length,
  };
}

describe("createTranscriptSync", () => {
  it("finalizes a speaker turn when the speaker changes or the deltas settle, then posts in batches", async () => {
    const clock = fakeClock();
    const posts: Array<{ body: any; options: any }> = [];
    const sync = createTranscriptSync({
      callId: "call-1",
      post: async (body: unknown, options: unknown) => {
        posts.push({ body, options });
        return true;
      },
      settleMs: 1_500,
      flushMs: 3_000,
      ...clock,
    });
    sync.delta("user", "what's ", clock.now());
    sync.delta("user", "up", clock.now());
    sync.delta("assistant", "Not much.", clock.now());
    assert.equal(posts.length, 0);
    await clock.advance(1_500); // assistant turn settles
    await clock.advance(3_000); // flush timer fires
    assert.equal(posts.length, 1);
    assert.equal(posts[0]!.body.callId, "call-1");
    assert.deepEqual(
      posts[0]!.body.items.map((i: any) => [i.id, i.speaker, i.text]),
      [["call-1-1", "user", "what's up"], ["call-1-2", "assistant", "Not much."]],
    );
    assert.equal(typeof posts[0]!.body.items[0].atMs, "number");
    assert.equal(posts[0]!.options.keepalive, false);
  });

  it("flush() sends the partial turn too, uses keepalive, and re-queues on failure (same ids)", async () => {
    const clock = fakeClock();
    const posts: any[] = [];
    let fail = true;
    const sync = createTranscriptSync({
      callId: "c",
      post: async (body: unknown, options: unknown) => {
        posts.push({ body, options });
        return !fail;
      },
      ...clock,
    });
    sync.delta("user", "bye", clock.now());
    sync.add("hermes", "Goodbye.", clock.now());
    await sync.flush({ keepalive: true });
    assert.equal(posts.length, 1);
    assert.equal(posts[0].options.keepalive, true);
    assert.deepEqual(posts[0].body.items.map((i: any) => [i.id, i.speaker]), [["c-1", "user"], ["c-2", "hermes"]]);
    fail = false;
    await sync.flush();
    assert.equal(posts.length, 2);
    assert.deepEqual(posts[1].body.items.map((i: any) => i.id), ["c-1", "c-2"], "retried with the same ids");
    await sync.flush();
    assert.equal(posts.length, 2, "nothing left to send");
    assert.equal(sync.pendingCount(), 0);
  });

  it("drops empty text and caps the queue", async () => {
    const clock = fakeClock();
    const sync = createTranscriptSync({ callId: "c", post: async () => false, maxPending: 3, ...clock });
    sync.add("user", "   ", clock.now());
    assert.equal(sync.pendingCount(), 0);
    for (let i = 0; i < 5; i += 1) sync.add("user", `line ${i}`, clock.now());
    assert.equal(sync.pendingCount(), 3);
  });
});

describe("createDisconnectGrace", () => {
  it("ends the call only if `disconnected` lasts the grace period; `connected` cancels it", async () => {
    const clock = fakeClock();
    let ended = 0;
    const grace = createDisconnectGrace({ graceMs: 5_000, onEnd: () => (ended += 1), ...clock });
    grace.state("disconnected");
    await clock.advance(4_000);
    grace.state("connected");
    await clock.advance(5_000);
    assert.equal(ended, 0);
    grace.state("disconnected");
    await clock.advance(5_000);
    assert.equal(ended, 1);
    grace.state("disconnected");
    grace.dispose();
    await clock.advance(10_000);
    assert.equal(ended, 1);
  });

  it("ends immediately on `failed`", async () => {
    const clock = fakeClock();
    let ended = 0;
    const grace = createDisconnectGrace({ graceMs: 5_000, onEnd: () => (ended += 1), ...clock });
    grace.state("failed");
    assert.equal(ended, 1);
    assert.equal(clock.pending(), 0);
  });
});

describe("tokenRefreshDelayMs", () => {
  it("refreshes at half the remaining life, never later than five minutes before expiry, never sooner than 30 s", () => {
    const now = 1_000_000;
    assert.equal(tokenRefreshDelayMs(now, now + 7_200_000), 3_600_000);
    assert.equal(tokenRefreshDelayMs(now, now + 8 * 60_000), 3 * 60_000);
    assert.equal(tokenRefreshDelayMs(now, now + 40_000), 30_000);
    assert.equal(tokenRefreshDelayMs(now, now - 1), 30_000);
  });
});

describe("approvalNoticeLine", () => {
  it("points the owner at the Hermes chat and never offers to approve by voice", () => {
    const line = approvalNoticeLine("Ada");
    assert.equal(line, "Ada needs your approval for a command before it can continue. Approve it in the Hermes chat and I will carry on.");
    assert.doesNotMatch(line, /say (yes|approve)|confirm now/iu);
    assert.ok(approvalNoticeLine("  ").startsWith("the assistant needs your approval"));
  });
});

describe("delegationOutcomeLine", () => {
  const UNREACHABLE = "I couldn't reach the assistant just now.";

  it("a slow turn is handed to Telegram, never called a connection failure", () => {
    assert.equal(
      delegationOutcomeLine("backgrounded"),
      "That one's taking longer than a call allows; I'll send the answer to you in Telegram.",
    );
    for (const code of ["backgrounded", "hermes_turn_timeout", "hermes_turn_failed", "interrupted", "delegate_stream_lost"]) {
      assert.notEqual(delegationOutcomeLine(code), UNREACHABLE, code);
    }
  });

  it("says nothing about a superseded or abandoned turn", () => {
    assert.equal(delegationOutcomeLine("superseded"), null);
    assert.equal(delegationOutcomeLine("client_gone"), null);
  });

  it("only a real connection failure says couldn't reach", () => {
    for (const code of [
      "hermes_unreachable",
      "hermes_http_502",
      "hermes_auth_rejected",
      "hermes_session_missing",
      "hermes_busy",
      "hermes_key_missing",
      "delegate_unreachable",
    ]) {
      assert.equal(delegationOutcomeLine(code), UNREACHABLE, code);
    }
  });

  it("names the assistant the service configured, and falls back when the name is blank", () => {
    assert.equal(delegationOutcomeLine("delegate_unreachable", "Ada"), "I couldn't reach Ada just now.");
    assert.equal(delegationOutcomeLine("hermes_turn_failed", "Ada"), "Ada ran into an error on that one.");
    assert.equal(delegationOutcomeLine("interrupted", "Ada"), "That request was stopped before Ada finished.");
    assert.equal(
      delegationOutcomeLine("delegate_stream_lost", "Ada"),
      "I lost the connection to Ada partway through that one.",
    );
    assert.equal(delegationOutcomeLine("hermes_stream_ended", "Ada"), delegationOutcomeLine("delegate_stream_lost", "Ada"));
    assert.equal(delegationOutcomeLine("superseded", "Ada"), null);
    assert.equal(delegationOutcomeLine("hermes_busy", "   "), UNREACHABLE);
    assert.equal(delegationOutcomeLine("hermes_busy", undefined), UNREACHABLE);
    assert.equal(delegationOutcomeLine("hermes_busy", 42 as never), UNREACHABLE);
  });
});

describe("createContextCursor", () => {
  const frag = (endMs: number, text: string) => ({ speaker: "user", text, startMs: endMs - 1_000, endMs });
  const window = { windowMs: 5 * 60_000, maxFragments: 80 };

  it("sends the rolling window before anything was delegated, then only what is new plus an overlap", () => {
    const cursor = createContextCursor({ overlapMs: 45_000 });
    const fragments = [frag(10_000, "a"), frag(100_000, "b"), frag(200_000, "c"), frag(320_000, "d")];
    assert.deepEqual(cursor.select(fragments, window).map((f) => f.text), ["b", "c", "d"], "5-minute window");
    cursor.markDelegated(200_000);
    assert.equal(cursor.delegatedThroughMs, 200_000);
    const later = [...fragments, frag(230_000, "e"), frag(260_000, "f")];
    // Floor = 200_000 - 45_000 = 155_000: c (the delegated line) stays as overlap, b is gone.
    assert.deepEqual(cursor.select(later, window).map((f) => f.text), ["c", "d", "e", "f"]);
  });

  it("never moves backwards, ignores bad marks, and keeps the fragment cap", () => {
    const cursor = createContextCursor();
    cursor.markDelegated(50_000);
    cursor.markDelegated(40_000);
    cursor.markDelegated(Number.NaN);
    cursor.markDelegated(undefined as never);
    assert.equal(cursor.delegatedThroughMs, 50_000);
    const many = Array.from({ length: 120 }, (_, i) => frag(60_000 + i * 1_000, `t${i}`));
    const picked = cursor.select(many, { windowMs: 5 * 60_000, maxFragments: 80 });
    assert.equal(picked.length, 80);
    assert.equal(picked.at(-1)!.text, "t119");
    assert.deepEqual(cursor.select([], { windowMs: 1, maxFragments: 1 }), []);
  });
});

describe("createPrefetchPolicy", () => {
  it("fires a background turn once enough new speech has piled up with no delegation, then backs off", () => {
    const policy = createPrefetchPolicy({ minUserChars: 450, minGapMs: 60_000, maxPerCall: 2 });
    policy.observeUser("x".repeat(300));
    assert.equal(policy.due(10_000, { busy: false }), false, "not enough yet");
    policy.observeUser("y".repeat(200));
    assert.equal(policy.due(10_000, { busy: true }), false, "never while a turn is running");
    assert.equal(policy.due(10_000, { busy: false }), true);
    policy.fire(10_000);
    policy.observeUser("z".repeat(600));
    assert.equal(policy.due(40_000, { busy: false }), false, "within the gap after the last turn");
    assert.equal(policy.due(71_000, { busy: false }), true);
    policy.fire(71_000);
    policy.observeUser("w".repeat(600));
    assert.equal(policy.due(200_000, { busy: false }), false, "per-call cap");
  });

  it("a real delegation resets the pile and the clock", () => {
    const policy = createPrefetchPolicy({ minUserChars: 100, minGapMs: 30_000 });
    policy.observeUser("a".repeat(150));
    policy.noteDelegation(5_000);
    assert.equal(policy.due(6_000, { busy: false }), false);
    policy.observeUser("b".repeat(150));
    assert.equal(policy.due(20_000, { busy: false }), false, "gap counts from the real delegation");
    assert.equal(policy.due(36_000, { busy: false }), true);
  });
});

// talk-state.js is DOM-free too: the call lifecycle helpers app.js imports.
describe("opening greeting", () => {
  it("avoids the last three greetings and remembers the newest first", () => {
    const recent = [OPENING_GREETINGS[0]!.id, OPENING_GREETINGS[1]!.id, OPENING_GREETINGS[2]!.id];
    for (const random of [0, 0.25, 0.5, 0.999]) {
      const { greeting, nextRecentIds } = chooseOpeningGreeting(recent, random);
      assert.ok(!recent.includes(greeting.id), greeting.id);
      assert.deepEqual(nextRecentIds, [greeting.id, recent[0], recent[1]]);
    }
  });

  it("tolerates junk history and an out-of-range random value", () => {
    const { greeting, nextRecentIds } = chooseOpeningGreeting("nope" as never, 7);
    assert.equal(greeting, OPENING_GREETINGS.at(-1));
    assert.deepEqual(nextRecentIds, [greeting.id]);
    assert.equal(
      openingGreetingInstruction("Hey."),
      'Open the conversation now by saying exactly: "Hey." Then listen.',
    );
  });
});

describe("createStartupDeadline", () => {
  it("fires once when not finished, never after finish()", async () => {
    let fired = 0;
    const late = createStartupDeadline(() => (fired += 1), 5);
    late.start();
    late.start();
    const done = createStartupDeadline(() => (fired += 100), 5);
    done.start();
    done.finish();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(fired, 1);
  });
});

describe("createFailClosedController", () => {
  it("runs every step once in order, survives a throwing step, and shares one promise", async () => {
    const steps: string[] = [];
    const failClosed = createFailClosedController({
      disableStart: () => steps.push("disableStart"),
      cancelRealtime: () => {
        steps.push("cancelRealtime");
        throw new Error("channel already closed");
      },
      getActiveRunIds: () => ["d1"],
      teardown: () => steps.push("teardown"),
      cancelRuns: async (ids: string[]) => {
        steps.push(`cancelRuns:${ids.join(",")}`);
      },
      closeService: () => steps.push("closeService"),
      clearState: () => steps.push("clearState"),
      showRelaunch: () => steps.push("showRelaunch"),
    });
    const first = failClosed();
    assert.equal(failClosed(), first);
    await first;
    assert.deepEqual(steps, [
      "disableStart",
      "cancelRealtime",
      "teardown",
      "cancelRuns:d1",
      "closeService",
      "clearState",
      "showRelaunch",
    ]);
  });

  it("does not wait forever for a hung cancelRuns", async () => {
    let shown = false;
    const failClosed = createFailClosedController({
      disableStart: () => {},
      cancelRealtime: () => {},
      getActiveRunIds: () => ["d1"],
      teardown: () => {},
      cancelRuns: () => new Promise(() => {}),
      closeService: () => {},
      clearState: () => {},
      showRelaunch: () => (shown = true),
      timeoutMs: 10,
    });
    await failClosed();
    assert.equal(shown, true);
  });
});
