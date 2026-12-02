// One Hermes turn per GPT-Live delegation, streamed from the api_server session endpoint
// (POST /api/sessions/{id}/chat/stream, SSE) into a small event stream the browser consumes.
// Each call runs in its own Hermes session (session-id.ts) and every turn carries the call's brief
// as `system_message` (brief.ts; Hermes appends it after the cached system prompt and never stores
// it). The user message is the spoken request first, then the recent exchange, so anything that
// keys off the start of the message (memory recall) sees the owner's own words.
import { buildCallBrief, VOICE_LIVE_TURN_NOTE } from "./brief.ts";
import { readSecret, type TalkConfig } from "./config.ts";
import { callSessionId, callSessionTitle } from "./session-id.ts";
import type { TranscriptStore } from "./transcript-store.ts";

export { VOICE_LIVE_TURN_NOTE };

const MAX_PROMPT_CHARS = 4_000;
// ~900 chars per minute of speech: ten minutes of a monologue fit, so a long run-up to the first
// question reaches the agent whole.
const MAX_CONTEXT_CHARS = 9_000;
const MAX_CACHED_BRIEFS = 16;
const MAX_TRACKED_ENTRIES = 256;

function addBounded(set: Set<string>, value: string, max = MAX_TRACKED_ENTRIES): void {
  set.delete(value);
  set.add(value);
  while (set.size > max) set.delete(set.values().next().value as string);
}

/** Closes every spoken request. A read-along turn (BACKGROUND_TURN_NOTE) that was aborted when
 *  the real question arrived leaves its note in the session history; without this line the next
 *  answer can come back in the read-along format ("Ready:" notes) instead of speech. */
export const SPOKEN_TURN_NOTE =
  "[Spoken request from the owner on the live call: answer the owner directly, in second person, as " +
  "speech. This is not a read-along turn.]";

/** The user message for one delegation: the spoken request first (it is the memory recall query),
 *  the recent exchange after it, the spoken-turn note last. */
export function delegationMessage(prompt: string, context: string): string {
  const spoken = prompt.replace(/\s+/g, " ").trim().slice(0, MAX_PROMPT_CHARS);
  const recent = context.trim().slice(-MAX_CONTEXT_CHARS);
  if (!recent) return `${spoken}\n\n${SPOKEN_TURN_NOTE}`;
  return `${spoken}\n\n[Recent spoken conversation for context, newest last:\n${recent}]\n\n${SPOKEN_TURN_NOTE}`;
}

/** A read-along turn: the browser fires one while the owner is laying out a situation and has not
 *  asked anything yet, so the agent looks things up first and is ready when the question comes. The
 *  reply goes to the voice model as silent notes, never spoken, and never to the owner's chat. */
export const BACKGROUND_TURN_NOTE =
  "[Background turn, not a question. The owner is thinking out loud on the call and has not asked " +
  "you anything yet; the voice is just listening. Read the exchange below and get ready: look up " +
  "what bears on it (memory, files, current numbers, dates), check anything the owner seems to " +
  "misremember, and note what they will probably ask next. Reply in at most 120 words of plain text " +
  "starting with 'Ready:' (facts, dates, numbers, the one or two things worth knowing), or 'Ready: " +
  "nothing to add.' Do not address the owner and do not give advice yet: this reply is not spoken, " +
  "it is handed to the voice as notes, and your own next turn will have everything you found.]";

/** The wrap-up turn after the call (http.ts api/end, or the idle fallback). The agent's reply is
 *  the recap for the owner's chat; "Nothing to send." posts nothing. Promised follow-ups are done
 *  here so a promise made on the call has a real mechanism behind it. */
export const WRAPUP_TURN_NOTE =
  "[The call ended; this turn is not spoken and the owner is not listening. Two things. 1) Anything " +
  "you told the owner on this call that you would do (look something up, send details, set a " +
  "reminder, draft something): do it now, in this turn, with your tools, and put anything the owner " +
  "should receive in this reply. If a step needs longer, schedule it with your tools and say the " +
  "reply will arrive in the owner's chat. 2) Reply with the message the owner should see now, under " +
  "900 characters of plain text, written to the owner directly: one line on what the call covered, " +
  "the decisions or facts established, the follow-ups and their status (done / scheduled / needs " +
  "the owner), any open question. If the call was too short or trivial for a message, reply " +
  "exactly: Nothing to send.]";

/** The transcript tail first (memory recall keys off the start of the message: the call's words,
 *  not the note), the note last. */
export function wrapUpMessage(transcriptTail: string): string {
  const tail = transcriptTail.trim();
  if (!tail) return WRAPUP_TURN_NOTE;
  return `[The end of the call's transcript, newest last:\n${tail}]\n\n${WRAPUP_TURN_NOTE}`;
}

const NOTHING_TO_SEND = /^nothing to send\.?$/iu;
const RECAP_PREFIX = "Talk call recap:\n";
const DEFAULT_WRAPUP_GRACE_MS = 1_500;

export function backgroundMessage(context: string): string {
  const recent = context.trim().slice(-MAX_CONTEXT_CHARS);
  return `${BACKGROUND_TURN_NOTE}\n\n[Spoken exchange so far, newest last:\n${recent}]`;
}

export type DelegateEvent =
  | { type: "delta"; text: string }
  | { type: "commentary"; text: string }
  | { type: "tool"; name: string }
  | { type: "approval"; command: string }
  | { type: "completed"; text: string }
  | { type: "backgrounded" }
  | { type: "error"; code: string }
  | { type: "done" };

export type DelegateRequest = {
  delegationId: string;
  prompt: string;
  context: string;
  callId?: string;
  /** `background` = a read-along turn (see BACKGROUND_TURN_NOTE): aborted rather than backgrounded. */
  mode?: "background";
};

type Deps = {
  config: TalkConfig;
  env: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
  /** Plain text to the owner's own Telegram chat (telegram-api sendOwnerMessage). */
  notifyOwner?: (text: string) => Promise<void>;
  transcripts?: TranscriptStore;
  /** Wait before a wrap-up reads the transcript (the browser's last batch may still be landing). */
  wrapUpGraceMs?: number;
};

// Why a turn's Hermes stream was aborted (AbortSignal.reason) → the code the browser gets.
const ABORT_CODES: Record<string, string> = {
  superseded: "superseded",
  client_gone: "client_gone",
  timeout: "hermes_turn_timeout",
  cap: "background_cap",
};

/** Parse SSE frames out of a byte stream; yields { event, data } per frame. */
export async function* parseSse(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf("\n\n");
        let event = "message";
        const data: string[] = [];
        for (const rawLine of frame.split("\n")) {
          const line = rawLine.replace(/\r$/u, "");
          if (line.startsWith(":") || line === "") continue;
          const colon = line.indexOf(":");
          const field = colon === -1 ? line : line.slice(0, colon);
          const valueText = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /u, "");
          if (field === "event") event = valueText;
          else if (field === "data") data.push(valueText);
        }
        if (data.length > 0) yield { event, data: data.join("\n") };
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function errorCode(status: number): string {
  if (status === 401) return "hermes_auth_rejected";
  if (status === 404) return "hermes_session_missing";
  if (status === 429) return "hermes_busy";
  return `hermes_http_${status}`;
}

function quoted(prompt: string): string {
  const clean = prompt.replace(/\s+/g, " ").trim();
  return `"${clean.length > 80 ? `${clean.slice(0, 79)}…` : clean}"`;
}

export function createDelegator(deps: Deps) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? (() => undefined);
  const { hermes } = deps.config;
  const readySessions = new Set<string>();
  // One brief per call, built on its first delegation and re-sent unchanged on every later turn
  // (Hermes's cache prefix holds only while the bytes do). Keyed by call id; `""` = no call id.
  const briefs = new Map<string, string>();
  function briefFor(callId: string | undefined, sessionId: string, nowMs: number): string {
    const key = callId ?? "";
    const cached = briefs.get(key);
    if (cached !== undefined) return cached;
    const built = buildCallBrief({ config: deps.config, callId, sessionId, nowMs });
    briefs.set(key, built);
    while (briefs.size > MAX_CACHED_BRIEFS) briefs.delete(briefs.keys().next().value as string);
    return built;
  }
  type Turn = { delegationId: string; sessionId: string; controller: AbortController; finished: Promise<void> };
  let active: Turn | null = null;
  let background: Turn | null = null;
  // Calls with at least one spoken turn that reached Hermes (only those can carry a promise), and
  // calls already wrapped up; wrap-up runs are aborted on interrupt() like background runs.
  const spokenCalls = new Set<string>();
  const wrappedCalls = new Set<string>();
  const wrapUps = new Set<AbortController>();

  /** Per-request model keys (api_server `model`, `model_options.reasoning_effort`); none when unset. */
  function modelFields(): Record<string, unknown> {
    return {
      ...(hermes.model ? { model: hermes.model } : {}),
      ...(hermes.effort ? { model_options: { reasoning_effort: hermes.effort } } : {}),
    };
  }

  function authHeaders(): Record<string, string> | null {
    const key = readSecret(deps.env, "API_SERVER_KEY");
    if (!key) return null;
    return { authorization: `Bearer ${key}`, "content-type": "application/json" };
  }

  async function ensureSession(
    sessionId: string,
    title: string,
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<string | null> {
    if (readySessions.has(sessionId)) return null;
    const response = await fetchImpl(`${hermes.baseUrl}/api/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: sessionId, title, source: "api_server" }),
      signal,
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 201 || response.status === 409) {
      addBounded(readySessions, sessionId);
      return null;
    }
    return errorCode(response.status);
  }

  /** A backgrounded turn ends in the owner's own Telegram chat and, when known, the call's transcript. */
  async function deliver(request: DelegateRequest, text: string): Promise<void> {
    try {
      await deps.notifyOwner?.(`From your Talk call: ${text}`);
      log("delegate background delivered");
    } catch (error) {
      log(`delegate background notify failed reason=${String((error as { code?: unknown })?.code ?? "unknown")}`);
    }
    if (!request.callId || !deps.transcripts) return;
    await deps.transcripts
      .append(request.callId, [
        { id: `${request.delegationId}-telegram`, speaker: "hermes", text: `[sent to Telegram] ${text}`, atMs: now() },
      ])
      .catch(() => undefined);
  }

  /** Run one turn; a newer call supersedes the running one: its stream is aborted (which makes
   *  api_server interrupt the live run) and the new turn is posted only once the old run has
   *  ended, so two turns never overlap on the session. When the call can't wait any longer (the
   *  turn timeout, or `cancel`: the browser went away) a turn that already reached Hermes is not
   *  aborted: it moves to the background (one at a time, capped by background_timeout_ms) and its
   *  reply goes to the owner's chat. Resolves when the browser is done with the turn: at its end, or as
   *  soon as it is backgrounded. */
  async function run(
    request: DelegateRequest,
    emit: (event: DelegateEvent) => void,
    cancel?: AbortSignal,
  ): Promise<void> {
    const headers = authHeaders();
    if (!headers) {
      emit({ type: "error", code: "hermes_key_missing" });
      emit({ type: "done" });
      return;
    }
    if (cancel?.aborted) {
      emit({ type: "error", code: "client_gone" });
      emit({ type: "done" });
      return;
    }
    const previous = active;
    if (previous) {
      log(`delegate superseded previous=${previous.delegationId.slice(0, 12)}`);
      previous.controller.abort("superseded");
    }
    const controller = new AbortController();
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const turnStartMs = now();
    const callSession = callSessionId(hermes.sessionId, request.callId);
    const mine: Turn = { delegationId: request.delegationId, sessionId: callSession, controller, finished };
    active = mine;
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let posted = false;
    let detached = false;
    let hardCap: ReturnType<typeof setTimeout> | undefined;
    const toBrowser = (event: DelegateEvent) => {
      if (!detached) emit(event);
    };
    const leaveCall = (reason: "timeout" | "client_gone") => {
      if (detached || controller.signal.aborted) return;
      // A read-along turn has no listener once the call moves on: stop it, never post it.
      if (!posted || background || request.mode === "background") {
        controller.abort(reason);
        return;
      }
      // Aborting now would interrupt the agent's run (api_server stops it on disconnect).
      detached = true;
      background = mine;
      if (active === mine) active = null;
      log(`delegate backgrounded reason=${reason}`);
      emit({ type: "backgrounded" });
      emit({ type: "done" });
      release();
      hardCap = setTimeout(() => controller.abort("cap"), hermes.backgroundTimeoutMs);
    };
    const onCancel = () => leaveCall("client_gone");
    cancel?.addEventListener("abort", onCancel, { once: true });
    const timer = setTimeout(() => leaveCall("timeout"), hermes.turnTimeoutMs);

    const drive = async () => {
      let completed = false;
      let failure = null as string | null;
      let reply = "";
      let streamed = "";
      const fail = (code: string) => {
        failure = code;
        toBrowser({ type: "error", code });
      };
      try {
        if (previous) await previous.finished;
        if (controller.signal.aborted) throw new Error("aborted while waiting");
        // A backgrounded run holds its Hermes session until it ends. api_server would happily start
        // a second turn on that session next to it (fresh agent per request, but one transcript and
        // one terminal task id), so a foreground turn of the same call uses the sibling meanwhile.
        const sibling = background?.sessionId === callSession;
        mine.sessionId = sibling ? `${callSession}-2` : callSession;
        const title = request.callId ? callSessionTitle(turnStartMs, deps.config.transcripts.timeZone) : hermes.sessionTitle;
        const sessionError = await ensureSession(mine.sessionId, sibling ? `${title} (2)` : title, headers, controller.signal);
        if (sessionError) {
          fail(sessionError);
          return;
        }
        const systemMessage = briefFor(request.callId, callSession, turnStartMs);
        posted = true;
        if (request.callId && request.mode !== "background") addBounded(spokenCalls, request.callId);
        const response = await fetchImpl(`${hermes.baseUrl}/api/sessions/${mine.sessionId}/chat/stream`, {
          method: "POST",
          headers: { ...headers, accept: "text/event-stream" },
          body: JSON.stringify({
            message:
              request.mode === "background"
                ? backgroundMessage(request.context)
                : delegationMessage(request.prompt, request.context),
            system_message: systemMessage,
            ...modelFields(),
          }),
          signal: controller.signal,
        });
        if (!response.ok || !response.body) {
          await response.body?.cancel().catch(() => undefined);
          if (response.status === 404) readySessions.delete(mine.sessionId);
          fail(errorCode(response.status));
          return;
        }
        for await (const frame of parseSse(response.body)) {
          let payload: Record<string, unknown> = {};
          try {
            payload = JSON.parse(frame.data) as Record<string, unknown>;
          } catch {
            continue;
          }
          switch (frame.event) {
            case "assistant.delta":
              if (typeof payload.delta === "string" && payload.delta) {
                streamed += payload.delta;
                toBrowser({ type: "delta", text: payload.delta });
              }
              break;
            case "assistant.commentary":
              // Mid-turn text beside tool calls ("this needs a few minutes…"), unless it already
              // arrived as deltas; never part of `assistant.completed`.
              if (typeof payload.text === "string" && payload.text.trim() && payload.already_streamed !== true) {
                toBrowser({ type: "commentary", text: payload.text });
              }
              break;
            case "tool.started":
              if (typeof payload.tool_name === "string" && payload.tool_name) {
                toBrowser({ type: "tool", name: payload.tool_name.slice(0, 80) });
              }
              break;
            case "approval.request": {
              // The agent is waiting for a dangerous-command approval that only the Hermes chat can
              // give; tell the voice so it can say so instead of sitting silent until the timeout.
              const command =
                typeof payload.command === "string" ? payload.command : typeof payload.preview === "string" ? payload.preview : "";
              toBrowser({ type: "approval", command: command.replace(/\s+/g, " ").slice(0, 160) });
              break;
            }
            case "assistant.completed":
              completed = true;
              reply = typeof payload.content === "string" ? payload.content : "";
              toBrowser({ type: "completed", text: reply });
              break;
            case "error":
              fail("hermes_turn_failed");
              break;
            default:
              break;
          }
        }
        if (!completed && !failure) fail("hermes_stream_ended");
      } catch (error) {
        if (controller.signal.aborted) {
          fail(ABORT_CODES[String(controller.signal.reason)] ?? "interrupted");
        } else {
          log(`delegate failed reason=${error instanceof Error ? error.name : "unknown"}`);
          fail("hermes_unreachable");
        }
      } finally {
        clearTimeout(timer);
        clearTimeout(hardCap);
        cancel?.removeEventListener("abort", onCancel);
        if (active === mine) active = null;
        if (background === mine) background = null;
        toBrowser({ type: "done" });
        release();
        finish();
        if (detached) {
          const answer = completed ? reply.trim() || streamed.trim() : "";
          const asked = quoted(request.prompt);
          await deliver(
            request,
            answer ||
              (failure === "background_cap"
                ? `I stopped ${asked} after ${Math.round(hermes.backgroundTimeoutMs / 60_000)} minutes without an answer.`
                : failure
                  ? `I couldn't finish ${asked}: it stopped before there was an answer.`
                  : `I finished ${asked} but had nothing to report.`),
          );
        }
      }
    };
    void drive();
    await released;
  }

  /** The whole reply of a non-interactive turn (deltas, or the completed content). */
  async function collectReply(body: ReadableStream<Uint8Array>): Promise<{ completed: boolean; text: string }> {
    let streamed = "";
    let reply = "";
    let completed = false;
    for await (const frame of parseSse(body)) {
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(frame.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (frame.event === "assistant.delta" && typeof payload.delta === "string") streamed += payload.delta;
      else if (frame.event === "assistant.completed") {
        completed = true;
        reply = typeof payload.content === "string" ? payload.content : "";
      }
    }
    return { completed, text: (reply.trim() || streamed.trim()) };
  }

  /** After the call: once per call that had a spoken turn, one more turn on its session (not
   *  spoken, nothing to the browser) whose reply goes to the owner's chat as the recap. Resolves when the
   *  turn is over; true if a wrap-up ran. */
  async function wrapUp(callId: string): Promise<boolean> {
    if (!deps.config.wrapup.enabled || !callId || wrappedCalls.has(callId) || !spokenCalls.has(callId)) return false;
    const headers = authHeaders();
    if (!headers) return false;
    addBounded(wrappedCalls, callId);
    const callSession = callSessionId(hermes.sessionId, callId);
    const controller = new AbortController();
    wrapUps.add(controller);
    let cap: ReturnType<typeof setTimeout> | undefined;
    try {
      // Every turn of this call still running (the one backgrounded at hang-up, or one winding
      // down) ends first: the wrap-up needs their work in the session and must not run beside
      // them. Then it runs on the call's own session, never the sibling.
      const onAbort = new Promise<void>((resolve) => controller.signal.addEventListener("abort", () => resolve(), { once: true }));
      for (;;) {
        const running = [active, background].find((turn) => turn !== null && turn.sessionId.startsWith(callSession));
        if (!running) break;
        await Promise.race([running.finished, onAbort]);
        if (controller.signal.aborted) break;
      }
      if (!controller.signal.aborted) {
        await Promise.race([new Promise((resolve) => setTimeout(resolve, deps.wrapUpGraceMs ?? DEFAULT_WRAPUP_GRACE_MS)), onAbort]);
      }
      if (controller.signal.aborted) {
        log(`wrapup stopped before its turn reason=${String(controller.signal.reason)}`);
        return true;
      }
      cap = setTimeout(() => controller.abort("cap"), hermes.backgroundTimeoutMs);
      const sessionId = callSession;
      const nowMs = now();
      const sessionError = await ensureSession(sessionId, callSessionTitle(nowMs, deps.config.transcripts.timeZone), headers, controller.signal);
      if (sessionError) {
        log(`wrapup session failed code=${sessionError}`);
        return true;
      }
      const tail = deps.transcripts ? await deps.transcripts.readTail(callId, deps.config.wrapup.tailChars) : "";
      const response = await fetchImpl(`${hermes.baseUrl}/api/sessions/${sessionId}/chat/stream`, {
        method: "POST",
        headers: { ...headers, accept: "text/event-stream" },
        body: JSON.stringify({ message: wrapUpMessage(tail), system_message: briefFor(callId, callSession, nowMs), ...modelFields() }),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        log(`wrapup turn failed code=${errorCode(response.status)}`);
        return true;
      }
      const { completed, text } = await collectReply(response.body);
      if (!completed || !text) {
        log("wrapup turn ended without a reply");
        return true;
      }
      const nothing = NOTHING_TO_SEND.test(text);
      if (!nothing) {
        try {
          await deps.notifyOwner?.(`${RECAP_PREFIX}${text}`);
          log("wrapup recap delivered");
        } catch (error) {
          log(`wrapup notify failed reason=${String((error as { code?: unknown })?.code ?? "unknown")}`);
        }
      }
      await deps.transcripts
        ?.append(callId, [
          { id: `wrapup-${callId}`, speaker: "hermes", text: nothing ? "[recap: nothing to send]" : `[recap sent to Telegram] ${text}`, atMs: now() },
        ])
        .catch(() => undefined);
      return true;
    } catch (error) {
      log(`wrapup failed reason=${controller.signal.aborted ? String(controller.signal.reason) : error instanceof Error ? error.name : "unknown"}`);
      return true;
    } finally {
      clearTimeout(cap);
      wrapUps.delete(controller);
    }
  }

  /** Stop the foreground turn, any background run and any wrap-up (service shutdown, api/interrupt). */
  function interrupt(): boolean {
    const turns = [active, background].filter((turn): turn is Turn => turn !== null);
    for (const turn of turns) turn.controller.abort("interrupted");
    for (const controller of wrapUps) controller.abort("interrupted");
    return turns.length > 0;
  }

  return { run, wrapUp, interrupt, get busy() { return active !== null; } };
}

export type Delegator = ReturnType<typeof createDelegator>;
