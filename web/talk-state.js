// DOM-free call lifecycle helpers for app.js: one startup deadline, the opening greeting, and the
// fail-closed controller that turns any startup or transport failure into one orderly shutdown.

// One deadline for the whole launch, not a fresh budget at each network hop.
export function createStartupDeadline(onTimeout, timeoutMs = 30_000) {
  let timer;
  let settled = false;
  return {
    start() {
      if (timer || settled) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (settled) return;
        settled = true;
        onTimeout();
      }, timeoutMs);
    },
    finish() {
      settled = true;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}

// The voice opens every call itself with a short line; the last three are remembered (by id, in
// localStorage) so consecutive calls do not open the same way.
export const OPENING_GREETINGS = Object.freeze([
  Object.freeze({ id: "hey", text: "Hey." }),
  Object.freeze({ id: "hey-whats-up", text: "Hey, what’s up?" }),
  Object.freeze({ id: "hi-there", text: "Hi there." }),
  Object.freeze({ id: "im-listening", text: "I’m listening." }),
  Object.freeze({ id: "whats-on-your-mind", text: "What’s on your mind?" }),
  Object.freeze({ id: "go-ahead", text: "Go ahead, I’m here." }),
  Object.freeze({ id: "ready-when-you-are", text: "Ready when you are." }),
  Object.freeze({ id: "hey-whats-happening", text: "Hey, what’s happening?" }),
  Object.freeze({ id: "hello", text: "Hello." }),
  Object.freeze({ id: "what-can-i-do", text: "What can I do for you?" }),
]);

export function openingGreetingInstruction(text) {
  return `Open the conversation now by saying exactly: "${text}" Then listen.`;
}

export function chooseOpeningGreeting(recentIds = [], randomValue = Math.random()) {
  const recent = Array.isArray(recentIds)
    ? recentIds.filter((value) => typeof value === "string").slice(0, 3)
    : [];
  const recentSet = new Set(recent);
  const eligible = OPENING_GREETINGS.filter((greeting) => !recentSet.has(greeting.id));
  const candidates = eligible.length > 0 ? eligible : OPENING_GREETINGS;
  const boundedRandom = Math.min(0.999_999, Math.max(0, Number(randomValue) || 0));
  const greeting = candidates[Math.floor(boundedRandom * candidates.length)];
  return {
    greeting,
    nextRecentIds: [greeting.id, ...recent.filter((id) => id !== greeting.id)].slice(0, 3),
  };
}

function runBounded(action, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    Promise.resolve().then(action).then(finish, finish);
  });
}

// Returns an idempotent `failClosed()`: the first call runs every step once (each guarded, so one
// throwing step never blocks the rest) and later calls share the same promise. Synchronous steps run
// first so the microphone and peer are released immediately; cancelling in-flight agent turns is
// bounded by `timeoutMs` before the token is dropped and the relaunch card is shown.
export function createFailClosedController({
  cancelRealtime,
  getActiveRunIds,
  cancelRuns,
  teardown,
  closeService,
  clearState,
  disableStart,
  showRelaunch,
  timeoutMs = 1_000,
}) {
  let closing = null;
  return () => {
    if (closing) return closing;

    let resolveClosing;
    closing = new Promise((resolve) => {
      resolveClosing = resolve;
    });

    try {
      disableStart();
    } catch {}
    try {
      cancelRealtime();
    } catch {}
    let runIds = [];
    try {
      runIds = [...getActiveRunIds()];
    } catch {}
    try {
      teardown();
    } catch {}

    void (async () => {
      await runBounded(() => cancelRuns(runIds), timeoutMs);
      try {
        closeService();
      } catch {}
      try {
        clearState();
      } catch {}
      try {
        showRelaunch();
      } catch {}
      resolveClosing();
    })();

    return closing;
  };
}
