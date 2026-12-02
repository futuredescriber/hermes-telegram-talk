import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
// Shared fixtures: synthetic values only, temp dirs only, no network.
import { resolveTalkConfig, TALK_ROUTE, type TalkConfig } from "../src/service/config.ts";

// Fixture-only values: a fake bot token (no real shape) and a small owner id.
export const BOT_TOKEN = "123456:TEST_TOKEN";
export const OWNER_ID = "123456789";

export function tempDir(prefix = "telegram-talk-"): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

export function fixtureConfig(overrides: Record<string, unknown> = {}): TalkConfig {
  return resolveTalkConfig(
    {
      mini_app_url: `https://talk.example${TALK_ROUTE}`,
      state_dir: tempDir(),
      transcripts: { dir: path.join(tempDir(), "transcripts") },
      ...overrides,
    },
    { TALK_OWNER_ID: OWNER_ID, HOME: "/tmp" },
  );
}

export function signedInitData(
  fields: Array<[string, string]>,
  token = BOT_TOKEN,
): string {
  const check = [...fields]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  const hash = createHmac("sha256", secret).update(check).digest("hex");
  return new URLSearchParams([...fields, ["hash", hash]]).toString();
}

export function ownerFields(nowMs = Date.now(), ownerId = OWNER_ID): Array<[string, string]> {
  return [
    ["auth_date", String(Math.floor(nowMs / 1000))],
    ["query_id", "AAE test"],
    ["user", JSON.stringify({ id: Number(ownerId), first_name: "Owner" })],
  ];
}

/** A Response whose `.url` is set like a real fetch result. */
export function responseAt(url: string, body: BodyInit | null, init: ResponseInit = {}): Response {
  const response = new Response(body, init);
  Object.defineProperty(response, "url", { value: url });
  return response;
}

export function sseBody(frames: Array<{ event: string; data: unknown }>): string {
  return frames.map((frame) => `event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`).join("");
}
