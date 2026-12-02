// One Hermes session per call. A single perpetual session would carry every earlier call's history
// (and its cached tokens) into each answer and never rebuild its system prompt; a per-call id gives
// each call a fresh system prompt and only its own history. The transcript header names the session.

/** `<base>-<callId>`; a delegation without a call id keeps the fixed base session. */
export function callSessionId(base: string, callId?: string): string {
  return callId ? `${base}-${callId}` : base;
}

/** "Talk call 2026-10-21 14:03" in the configured time zone. */
export function callSessionTitle(nowMs: number, timeZone = "UTC"): string {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const p: Record<string, string> = {};
  for (const part of formatter.formatToParts(new Date(nowMs))) p[part.type] = part.value;
  return `Talk call ${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
