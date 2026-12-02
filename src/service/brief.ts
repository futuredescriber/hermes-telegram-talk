// The per-call brief: the `system_message` every turn of one call carries (Hermes appends it after
// its cached system prompt and never stores it). Built once per call so the bytes stay identical
// across turns. Always: a short header, the voice-turn note and the call guidance. With
// `[brief] enabled`: an operator-supplied Markdown file and the end of the last few other calls.
// Nothing here is ever logged.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { TalkConfig } from "./config.ts";

// Verbatim from hermes-agent tools/voice_live.py VOICE_LIVE_TURN_NOTE (sent once per call here).
export const VOICE_LIVE_TURN_NOTE =
  "[Note: this message is a delegation from a live spoken conversation. The text is a voice " +
  "transcript (it may contain mis-hearings, hesitations and later corrections; use the latest " +
  "intent). Your reply will be spoken aloud by a voice model that paraphrases it: answer in plain " +
  "conversational sentences, keep it short (a few sentences unless the user asked for detail), no " +
  "markdown, no lists, no code blocks, no URLs read out character by character. Do the work with " +
  "your tools as usual; only the final facts need to be spoken. Do not claim an action succeeded " +
  "before it actually did.]";

/** How to work a call turn; generic on purpose (operator specifics belong in `[brief] file`). */
export const CALL_GUIDANCE_NOTE = [
  "How to work a call turn:",
  "- The owner is on the line. You have up to about 3 minutes per request; answer sooner when you " +
    "can, and say when an answer is partial. If something truly needs longer, say so and keep going: " +
    "when the call cannot wait, your final reply is posted to the owner's chat.",
  "- Go straight to the best source and keep every step short; avoid anything that can run for more " +
    "than about 30 seconds.",
  "- Background turns: while the owner is laying a situation out, you receive read-along turns marked " +
    "as such. They are not questions: use them to look things up and get ready; the reply is handed " +
    "to the voice as silent notes, and your next spoken turn already has the research in this session.",
  "- Promises: do not say you will send, look up or do something later unless you do it in this turn " +
    "or schedule it with your tools and say so. When the call ends you get one wrap-up turn (not " +
    "spoken) to finish anything outstanding and write the recap for the owner's chat; do not lean on " +
    "it for anything the owner needs during the call.",
].join("\n");

export type BriefFs = {
  readText(file: string): string | null;
  mtimeMs(file: string): number | null;
  listDir(dir: string): string[];
};

export const realBriefFs: BriefFs = {
  readText(file) {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return null;
    }
  },
  mtimeMs(file) {
    try {
      return statSync(file).mtimeMs;
    } catch {
      return null;
    }
  },
  listDir(dir) {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  },
};

/** "2026-10-21", "2026-10-21 14:03" and "Wednesday" in the given IANA zone. */
export function localStamp(atMs: number, timeZone = "UTC"): { date: string; dateTime: string; weekday: string } {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    weekday: "long",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const p: Record<string, string> = {};
  for (const part of formatter.formatToParts(new Date(atMs))) p[part.type] = part.value;
  const date = `${p.year}-${p.month}-${p.day}`;
  return { date, dateTime: `${date} ${p.hour}:${p.minute}`, weekday: p.weekday! };
}

function head(text: string, max: number): string {
  const clean = text.trim();
  return clean.length <= max ? clean : `${clean.slice(0, max)}\n[... cut at ${max} chars]`;
}

function tail(text: string, max: number): string {
  const clean = text.trim();
  return clean.length <= max ? clean : `[... earlier ${clean.length - max} chars omitted]\n${clean.slice(-max)}`;
}

/** The first line of a transcript file (`# Talk call — … (zone)`), or a fallback. */
export function transcriptDateLine(text: string, fallback = "# Talk call"): string {
  const first = text.split("\n", 1)[0]?.trim() ?? "";
  return first.startsWith("#") ? first : fallback;
}

type RecentCall = { headerLine: string; tail: string };

function recentCalls(fs: BriefFs, dir: string, currentCallId: string | undefined, count: number, chars: number): RecentCall[] {
  if (count <= 0) return [];
  // File names sort by call start (transcript-store.ts transcriptFileName).
  const names = fs
    .listDir(dir)
    .filter((name) => /^\d{4}-\d{2}-\d{2}-\d{6}(-[A-Za-z0-9-]+)?-talk\.md$/u.test(name))
    .sort()
    .reverse();
  const picked: RecentCall[] = [];
  for (const name of names) {
    if (picked.length >= count) break;
    const text = fs.readText(path.join(dir, name));
    if (text === null) continue;
    if (currentCallId && text.includes(`call: ${currentCallId}\n`)) continue;
    // Drop the header block; keep only spoken lines.
    const body = text.replace(/^[\s\S]*?\n\n(?:call:[^\n]*\n)(?:[a-z_]+:[^\n]*\n)*\n?/u, "");
    if (body.trim() === "") continue;
    picked.push({ headerLine: transcriptDateLine(text), tail: tail(body, chars) });
  }
  return picked.reverse(); // oldest first, newest last
}

export function buildCallBrief(params: {
  config: TalkConfig;
  callId?: string;
  sessionId: string;
  nowMs: number;
  fs?: BriefFs;
  /** Where other calls' transcripts live; defaults to `[transcripts] dir`. */
  transcripts?: string;
}): string {
  const { config, sessionId, nowMs } = params;
  const fs = params.fs ?? realBriefFs;
  const brief = config.brief;
  const zone = config.transcripts.timeZone;
  const stamp = localStamp(nowMs, zone);
  const sections: string[] = [
    `# Talk call — ${stamp.dateTime} (${stamp.weekday}, ${zone})\n\n` +
      "This is a live voice call with the owner through the Telegram Talk Mini App. A voice model " +
      "speaks with the owner and hands each real request to you as one message; the call's recent " +
      "lines ride along as context. This brief is built once when the call starts.\n" +
      `Hermes session: ${sessionId}`,
    VOICE_LIVE_TURN_NOTE,
    CALL_GUIDANCE_NOTE,
  ];
  if (brief.enabled) {
    if (brief.file) {
      const content = fs.readText(brief.file);
      if (content === null || content.trim() === "") {
        sections.push("## Operator brief\n(not available: the brief file is missing or empty)");
      } else {
        const mtime = fs.mtimeMs(brief.file);
        const ageMs = mtime === null ? null : nowMs - mtime;
        const stale =
          ageMs !== null && ageMs > brief.staleAfterMs
            ? `\n(note: this file is about ${Math.round(ageMs / 3_600_000)} hours old; treat its facts as possibly out of date)`
            : "";
        sections.push(`## Operator brief${stale}\n${head(content, brief.fileMaxChars)}`);
      }
    }
    const calls = recentCalls(fs, params.transcripts ?? config.transcripts.dir, params.callId, brief.recentCalls, brief.recentCallChars);
    if (calls.length > 0) {
      sections.push(
        "## Recent calls (the end of each, oldest first)\n" +
          calls.map((call) => `### ${call.headerLine}\n${call.tail}`).join("\n\n"),
      );
    }
  }
  let out = sections.join("\n\n");
  if (out.length > brief.maxChars) out = `${out.slice(0, brief.maxChars - 40)}\n[brief cut at ${brief.maxChars} chars]`;
  return out;
}
