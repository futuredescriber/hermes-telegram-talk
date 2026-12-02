// DOM-free helpers for app.js, written so node can test them with injected timers/fetch:
//  - createTranscriptSync: turns transcript deltas into finalized lines and posts them to the
//    service in idempotent batches (ids are stable, so a retry or a keepalive flush on pagehide
//    never duplicates a line in the saved transcript).
//  - createDisconnectGrace: WebRTC `disconnected` gets a grace period before the call ends.
//  - tokenRefreshDelayMs: when to swap the talk token for a fresh one during a long call.
//  - delegationOutcomeLine: what the voice says when a delegated turn ends without an answer.

export function createTranscriptSync({
  callId,
  post,
  settleMs = 1_500,
  flushMs = 3_000,
  maxBatch = 40,
  maxPending = 500,
  now = () => Date.now(),
  setTimeout: schedule = globalThis.setTimeout.bind(globalThis),
  clearTimeout: cancel = globalThis.clearTimeout.bind(globalThis),
}) {
  let sequence = 0;
  let partial = null; // {speaker, text, atMs}
  let settleTimer;
  let flushTimer;
  let inFlight = null;
  const pending = [];

  function enqueue(speaker, text, atMs) {
    const clean = String(text ?? "").replace(/\s+/g, " ").trim();
    if (!clean) return;
    sequence += 1;
    pending.push({ id: `${callId}-${sequence}`, speaker, text: clean, atMs });
    while (pending.length > maxPending) pending.shift();
    if (flushTimer === undefined) {
      flushTimer = schedule(() => {
        flushTimer = undefined;
        void flush();
      }, flushMs);
    }
  }
  function finalizePartial() {
    cancel(settleTimer);
    settleTimer = undefined;
    if (!partial) return;
    const turn = partial;
    partial = null;
    enqueue(turn.speaker, turn.text, turn.atMs);
  }
  async function send(batch, keepalive) {
    let ok = false;
    try {
      ok = await post({ callId, items: batch }, { keepalive });
    } catch {
      ok = false;
    }
    if (!ok) pending.unshift(...batch); // same ids: the service de-duplicates
    return ok;
  }
  async function flush({ keepalive = false } = {}) {
    finalizePartial();
    cancel(flushTimer);
    flushTimer = undefined;
    // A keepalive flush (page closing) must go out now; the in-flight batch holds other items, so
    // overlapping is safe and the service de-duplicates by id anyway.
    if (inFlight && !keepalive) await inFlight;
    if (pending.length === 0) return true;
    const batch = pending.splice(0, maxBatch);
    inFlight = send(batch, keepalive);
    const ok = await inFlight;
    inFlight = null;
    if (ok && pending.length > 0 && !keepalive) return flush();
    return ok;
  }
  return {
    /** A transcript delta from the live session; consecutive deltas of one speaker form a line. */
    delta(speaker, text, atMs = now()) {
      if (partial && partial.speaker !== speaker) finalizePartial();
      if (!partial) partial = { speaker, text: "", atMs };
      partial.text += String(text ?? "");
      cancel(settleTimer);
      settleTimer = schedule(finalizePartial, settleMs);
    },
    /** A complete line (the agent's delegated reply) — closes any open turn first. */
    add(speaker, text, atMs = now()) {
      finalizePartial();
      enqueue(speaker, text, atMs);
    },
    flush,
    pendingCount: () => pending.length + (partial ? 1 : 0),
  };
}

export function createDisconnectGrace({
  graceMs = 5_000,
  onEnd,
  setTimeout: schedule = globalThis.setTimeout.bind(globalThis),
  clearTimeout: cancel = globalThis.clearTimeout.bind(globalThis),
}) {
  let timer;
  let disposed = false;
  const clear = () => {
    if (timer !== undefined) cancel(timer);
    timer = undefined;
  };
  return {
    state(connectionState) {
      if (disposed) return;
      if (connectionState === "failed") {
        clear();
        onEnd("webrtc_failed");
        return;
      }
      if (connectionState === "disconnected") {
        if (timer === undefined) {
          timer = schedule(() => {
            timer = undefined;
            if (!disposed) onEnd("webrtc_disconnected");
          }, graceMs);
        }
        return;
      }
      clear();
    },
    dispose() {
      disposed = true;
      clear();
    },
  };
}

export function tokenRefreshDelayMs(nowMs, expiresAtMs) {
  const remaining = expiresAtMs - nowMs;
  const delay = Math.min(remaining / 2, remaining - 5 * 60_000);
  return Math.max(30_000, Math.floor(delay));
}

// Truthful lines per outcome code (server delegate route / app.js). A slow turn is not a
// connection failure: it went to the background and its answer is posted to the owner's chat.
// Superseded or abandoned turns say nothing. null = say nothing.
const OUTCOME_LINES = {
  backgrounded: () => "That one's taking longer than a call allows; I'll send the answer to you in Telegram.",
  superseded: null,
  client_gone: null,
  hermes_turn_timeout: () =>
    "That one's taking longer than a call allows and I couldn't keep it running, so I stopped it. Ask me again in a few minutes.",
  hermes_turn_failed: (name) => `${name} ran into an error on that one.`,
  hermes_stream_ended: (name) => `I lost the connection to ${name} partway through that one.`,
  delegate_stream_lost: (name) => `I lost the connection to ${name} partway through that one.`,
  interrupted: (name) => `That request was stopped before ${name} finished.`,
};

/** Everything not listed is a real connection failure: Hermes unreachable or a non-2xx reply
 *  (hermes_unreachable, hermes_http_*, auth / key / session / busy), or this page could not reach
 *  the service (delegate_unreachable). Pure: `assistantName` is the display name the service
 *  returned from api/exchange; a blank or non-string name falls back to "the assistant". */
export function delegationOutcomeLine(code, assistantName = "the assistant") {
  const name = typeof assistantName === "string" && assistantName.trim() ? assistantName.trim() : "the assistant";
  if (!Object.hasOwn(OUTCOME_LINES, code)) return `I couldn't reach ${name} just now.`;
  const line = OUTCOME_LINES[code];
  return line === null ? null : line(name);
}

/** What the voice says when Hermes asks for approval mid-turn. The call cannot grant it and the
 *  command is not read out; the owner is pointed at the Hermes chat, where the normal prompt is. */
export function approvalNoticeLine(assistantName = "the assistant") {
  const name = typeof assistantName === "string" && assistantName.trim() ? assistantName.trim() : "the assistant";
  return `${name} needs your approval for a command before it can continue. Approve it in the Hermes chat and I will carry on.`;
}

/** Which spoken fragments ride with a delegation. The Hermes session already holds every earlier
 *  delegation's request and context, so after the first one only the exchange since the last turn
 *  that reached the agent is new; `overlapMs` keeps the lines around that turn so a follow-up still
 *  reads naturally. `markDelegated(endMs)` is called once a turn has demonstrably reached Hermes
 *  (a delta, tool, completed or backgrounded event); an aborted or unreachable turn marks nothing,
 *  so its lines are re-sent with the next request. */
export function createContextCursor({ overlapMs = 45_000 } = {}) {
  let delegatedThroughMs = null;
  return {
    get delegatedThroughMs() {
      return delegatedThroughMs;
    },
    markDelegated(endMs) {
      if (typeof endMs !== "number" || !Number.isFinite(endMs)) return;
      if (delegatedThroughMs === null || endMs > delegatedThroughMs) delegatedThroughMs = endMs;
    },
    /** Fragments (ordered by endMs) within `windowMs` of the newest one and after the last
     *  delegated point minus the overlap, newest `maxFragments` of them. */
    select(fragments, { windowMs, maxFragments }) {
      const last = fragments.at(-1);
      if (!last) return [];
      let floor = last.endMs - windowMs;
      if (delegatedThroughMs !== null) floor = Math.max(floor, delegatedThroughMs - overlapMs);
      return fragments.filter((fragment) => fragment.endMs >= floor).slice(-maxFragments);
    },
  };
}

/** When to fire a read-along (background) delegation: enough new speech from the user has piled up
 *  since the last turn that reached the agent, no turn is running, a minimum gap has passed, and the
 *  call has not used its share. A real delegation resets the pile; so does firing. */
export function createPrefetchPolicy({ minUserChars = 450, minGapMs = 60_000, maxPerCall = 12 } = {}) {
  let pendingChars = 0;
  let lastAt = null;
  let fired = 0;
  return {
    observeUser(text) {
      pendingChars += String(text ?? "").length;
    },
    noteDelegation(nowMs) {
      pendingChars = 0;
      lastAt = nowMs;
    },
    due(nowMs, { busy }) {
      if (busy || fired >= maxPerCall || pendingChars < minUserChars) return false;
      return lastAt === null || nowMs - lastAt >= minGapMs;
    },
    fire(nowMs) {
      fired += 1;
      pendingChars = 0;
      lastAt = nowMs;
    },
    get fired() {
      return fired;
    },
  };
}
