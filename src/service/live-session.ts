// Port of hermes-agent tools/voice_live.py: the one server-side step GPT-Live needs — exchange
// the browser's SDP offer for an answer with the project key (POST {live.base_url}/live/sessions)
// so the key never reaches the client. The client-delegation session shape is the same.
import { localStamp } from "./brief.ts";
import { readSecret, type TalkConfig } from "./config.ts";

/** The voice's persona, named after `[app] assistant_name`. The backchannel, interruption and
 *  delegation paragraphs follow the voice_live.py shape. */
export function livePersona(assistantName: string): string {
  return [
    `You are the voice of ${assistantName}, a personal AI agent, speaking with its owner. Speak ` +
      "naturally at an unhurried pace. Be clear, candid and direct, not overly cheerful. If the owner " +
      "is frustrated, acknowledge it briefly and focus on the next helpful step.",
    "Backchannel policy: Use moderate backchannels. Acknowledge naturally without competing with the main response.",
    "Interruption policy: Stop speaking when the user interrupts. Listen to what they say.",
    `Delegation policy:\nBackend tools:\n- ${assistantName} on Hermes: a full AI agent with tools — it can run ` +
      "commands, read and edit files, browse the web, search, remember things across sessions, send messages, " +
      "schedule tasks, and reason carefully about anything. It is the one who actually does work and knows facts.",
    "Delegate to the backend when:\n- The user asks a question that needs facts, current information, or careful reasoning.\n" +
      "- The user asks you to do, check, find, make, fix, run, send or remember anything.\n- A correction changes work already requested.",
    "Do not delegate to the backend when:\n- The user greets you, makes small talk, or asks you to repeat a result already provided.\n" +
      "- You need a brief clarification to understand the request.",
    "Delegate before giving an answer that depends on backend work. Do not guess the result while waiting; say briefly " +
      "that you are checking, then wait for the result.",
    // Without this the voice tends to keep saying "still looking" around a turn that already ended.
    "Only say you are still checking while a request is actually pending. Once its answer, a failure, or a note that " +
      "the answer is going to the owner's chat has come back, that request is over: do not say you are still looking into it.",
  ].join("\n\n");
}

/** The persona with the default name; kept as a constant for callers and tests. */
export const LIVE_PERSONA = livePersona("Assistant");

export type LiveHistoryMessage = {
  type: "message";
  role: "assistant" | "developer" | "user";
  content: Array<{ type: "input_text" | "output_text"; text: string }>;
};

export type LiveSessionResult = { session: { id: string }; transport: { type: "webrtc"; sdp: string } };

export class LiveSessionError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

// The voice knows the date and (optionally) who it talks to, plus what it must never make up.
// Facts still come from the agent through delegation.
export const LIVE_CONTEXT_RULES = [
  "What you know and what you don't: the backend agent holds the owner's memory, files and tools. " +
    "You never improvise facts about the owner's life, files, money, schedule or history, and you never " +
    "guess what happened on an earlier call: delegate and wait, then say what came back.",
  "When the owner is talking something through, keep listening with short acknowledgements and no " +
    "rushing to a fix; never announce that you will stay quiet. The agent is reading along as the owner " +
    "talks: you may receive notes it has ready from reading along. Keep them in mind, do not read them out, and " +
    "bring one up only when it clearly matters or the owner asks. Delegate as soon as the owner asks a " +
    "question, wants a view, a fact, a plan or a next step, asks you to dig into something, or says " +
    "something worth remembering. A request can take a minute or two while the agent looks things up; " +
    "say you are checking once, then wait.",
].join("\n\n");

export function liveInstructions(config: TalkConfig, nowMs: number = Date.now()): string {
  const zone = config.transcripts.timeZone;
  const stamp = localStamp(nowMs, zone);
  const parts = [
    livePersona(config.app.assistantName),
    `Today is ${stamp.weekday}, ${stamp.dateTime.slice(0, 10)}, ${stamp.dateTime.slice(11)} (${zone}).`,
  ];
  const about = config.live.about.trim();
  if (about) parts.push(`About the owner:\n${about}`);
  parts.push(LIVE_CONTEXT_RULES);
  const extra = config.live.instructions.trim();
  if (extra) parts.push(extra);
  return parts.join("\n\n");
}

export function buildSessionConfig(
  config: TalkConfig,
  options: { voice?: string; history?: LiveHistoryMessage[]; nowMs?: number } = {},
): Record<string, unknown> {
  const voice = options.voice && config.live.voices.includes(options.voice) ? options.voice : config.live.voice;
  const session: Record<string, unknown> = {
    model: config.live.model,
    instructions: liveInstructions(config, options.nowMs),
    audio: { output: { voice } },
    delegation: { type: "client" },
  };
  if (options.history && options.history.length > 0) session.input = options.history;
  return session;
}

export function resolveLiveApiKey(env: NodeJS.ProcessEnv): string {
  return readSecret(env, "VOICE_TOOLS_OPENAI_KEY", "OPENAI_API_KEY");
}

export function liveStatus(config: TalkConfig, env: NodeJS.ProcessEnv) {
  const available = resolveLiveApiKey(env) !== "";
  return {
    available,
    reason: available ? null : "no OpenAI API key (set VOICE_TOOLS_OPENAI_KEY or OPENAI_API_KEY)",
    model: config.live.model,
    voice: config.live.voice,
    voices: config.live.voices,
  };
}

/** Exchange the browser's SDP offer for the Live session answer. The key is read from env at call
 *  time and only ever placed in the Authorization header of this one request. */
export async function createLiveSession(params: {
  config: TalkConfig;
  env: NodeJS.ProcessEnv;
  sdpOffer: string;
  voice?: string;
  history?: LiveHistoryMessage[];
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<LiveSessionResult> {
  const bearer = resolveLiveApiKey(params.env);
  if (!bearer) throw new LiveSessionError("live_key_missing", 503);
  const body = JSON.stringify({
    session: buildSessionConfig(params.config, { voice: params.voice, history: params.history }),
    transport: { type: "webrtc", sdp: params.sdpOffer },
  });
  let response: Response;
  try {
    response = await (params.fetchImpl ?? fetch)(`${params.config.live.baseUrl}/live/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body,
      signal: params.signal ?? AbortSignal.timeout(30_000),
    });
  } catch {
    throw new LiveSessionError("live_unreachable", 502);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new LiveSessionError(`live_rejected_${response.status}`, 502);
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new LiveSessionError("live_invalid_response", 502);
  }
  const value = parsed as { session?: { id?: unknown }; transport?: { type?: unknown; sdp?: unknown } };
  if (
    typeof value?.session?.id !== "string" ||
    value.transport?.type !== "webrtc" ||
    typeof value.transport.sdp !== "string"
  ) {
    throw new LiveSessionError("live_invalid_response", 502);
  }
  // Only the two fields the browser needs; nothing else from the vendor envelope passes through.
  return { session: { id: value.session.id }, transport: { type: "webrtc", sdp: value.transport.sdp } };
}
