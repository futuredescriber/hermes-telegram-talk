// Full call transcript on disk: one Markdown file per call in `[transcripts] dir`, named from the
// call start in the configured time zone, 0600 inside a 0700 dir. The browser posts finalized lines
// as the call goes (both speakers, batched, idempotent by item id) so a closed webview loses nothing
// it already flushed. Text is never logged.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const MAX_TRACKED_CALLS = 64;
const MAX_IDS_PER_CALL = 20_000;

export type TranscriptSpeaker = "user" | "assistant" | "hermes";
export type TranscriptItem = { id: string; speaker: TranscriptSpeaker; text: string; atMs: number };

export type TranscriptFormat = {
  timeZone?: string;
  ownerName?: string;
  assistantName?: string;
};

function speakerLabel(speaker: TranscriptSpeaker, format: TranscriptFormat): string {
  const assistant = format.assistantName ?? "Assistant";
  if (speaker === "user") return format.ownerName ?? "Owner";
  return speaker === "assistant" ? assistant : `${assistant} (agent)`;
}

function parts(atMs: number, timeZone: string): Record<string, string> {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const out: Record<string, string> = {};
  for (const part of formatter.formatToParts(new Date(atMs))) out[part.type] = part.value;
  return out;
}

export function transcriptFileName(startMs: number, timeZone = "UTC"): string {
  const p = parts(startMs, timeZone);
  return `${p.year}-${p.month}-${p.day}-${p.hour}${p.minute}${p.second}-talk.md`;
}

function localDateTime(atMs: number, timeZone: string): string {
  const p = parts(atMs, timeZone);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

function localTime(atMs: number, timeZone: string): string {
  const p = parts(atMs, timeZone);
  return `${p.hour}:${p.minute}:${p.second}`;
}

export function formatTranscriptLine(item: Omit<TranscriptItem, "id">, format: TranscriptFormat = {}): string {
  const text = item.text.replace(/\s+/gu, " ").trim();
  return `${localTime(item.atMs, format.timeZone ?? "UTC")} ${speakerLabel(item.speaker, format)}: ${text}`;
}

export type TranscriptStore = {
  /** Append the items not seen before for this call; returns how many were written. */
  append(callId: string, items: TranscriptItem[]): Promise<number>;
  /** The last `maxChars` of this call's lines (header left out); "" for a call never written. */
  readTail(callId: string, maxChars: number): Promise<string>;
};

type CallFile = { file: string; seen: Set<string> };

export function createTranscriptStore(options: TranscriptFormat & {
  dir: string;
  now?: () => number;
  /** The Hermes session this call's delegations land in (session-id.ts), named in the header. */
  sessionIdFor?: (callId: string) => string;
}): TranscriptStore {
  const now = options.now ?? (() => Date.now());
  const timeZone = options.timeZone ?? "UTC";
  const calls = new Map<string, CallFile>();

  function ensureDir(): void {
    mkdirSync(options.dir, { recursive: true, mode: 0o700 });
    chmodSync(options.dir, 0o700);
  }

  function open(callId: string, startMs: number): CallFile {
    const existing = calls.get(callId);
    if (existing) return existing;
    ensureDir();
    const base = transcriptFileName(startMs, timeZone);
    let file = path.join(options.dir, base);
    if (existsSync(file)) file = path.join(options.dir, base.replace(/-talk\.md$/u, `-${callId.slice(0, 8)}-talk.md`));
    const session = options.sessionIdFor ? `hermes_session: ${options.sessionIdFor(callId)}\n` : "";
    const header =
      `# Talk call — ${localDateTime(startMs, timeZone)} (${timeZone})\n\n` +
      `call: ${callId}\nsource: telegram-talk\n${session}\n`;
    writeFileSync(file, header, { mode: 0o600, flag: "wx" });
    chmodSync(file, 0o600);
    const entry = { file, seen: new Set<string>() };
    calls.set(callId, entry);
    while (calls.size > MAX_TRACKED_CALLS) calls.delete(calls.keys().next().value as string);
    return entry;
  }

  return {
    async append(callId, items) {
      const fresh = items.filter((item) => item.text.trim() !== "");
      if (fresh.length === 0) return 0;
      const entry = open(callId, now());
      const lines: string[] = [];
      for (const item of [...fresh].sort((a, b) => a.atMs - b.atMs)) {
        if (entry.seen.has(item.id)) continue;
        entry.seen.add(item.id);
        if (entry.seen.size > MAX_IDS_PER_CALL) entry.seen.delete(entry.seen.values().next().value as string);
        lines.push(formatTranscriptLine(item, options));
      }
      if (lines.length === 0) return 0;
      appendFileSync(entry.file, `${lines.join("\n")}\n`, { mode: 0o600 });
      return lines.length;
    },
    async readTail(callId, maxChars) {
      const entry = calls.get(callId);
      if (!entry) return "";
      let text: string;
      try {
        text = readFileSync(entry.file, "utf8");
      } catch {
        return "";
      }
      // The header ends at the blank line after the `source:` block.
      const meta = text.indexOf("\nsource: ");
      const end = meta === -1 ? -1 : text.indexOf("\n\n", meta);
      const body = end === -1 ? text : text.slice(end + 2);
      return body.slice(-maxChars);
    },
  };
}

/** A store wired to the config's dir, zone and display names. */
export function transcriptOptions(config: {
  transcripts: { dir: string; timeZone: string };
  app: { assistantName: string; ownerName: string };
}): TranscriptFormat & { dir: string } {
  return {
    dir: config.transcripts.dir,
    timeZone: config.transcripts.timeZone,
    ownerName: config.app.ownerName,
    assistantName: config.app.assistantName,
  };
}
