// The bearer the browser holds after a successful Telegram exchange. Holds: one owner, one active
// token; a newer exchange (or refresh) supersedes the previous one. 256 random bits, compared in
// constant time, kept in memory only and never persisted or logged.
import { randomBytes, timingSafeEqual } from "node:crypto";

export type LaunchTokenStore = {
  issue(nowMs: number): { token: string; expiresAtMs: number };
  verify(authorization: string | undefined, nowMs: number): boolean;
  revoke(): void;
};

const BEARER_TOKEN = /^[A-Za-z0-9_-]{43}$/u;

export function createLaunchTokenStore(ttlMs: number): LaunchTokenStore {
  let current: { token: Buffer; expiresAtMs: number } | null = null;
  return {
    issue(nowMs) {
      const token = randomBytes(32);
      current = { token, expiresAtMs: nowMs + ttlMs };
      return { token: token.toString("base64url"), expiresAtMs: current.expiresAtMs };
    },
    verify(authorization, nowMs) {
      if (!current || current.expiresAtMs <= nowMs) return false;
      if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) return false;
      const raw = authorization.slice(7);
      if (!BEARER_TOKEN.test(raw)) return false;
      const supplied = Buffer.from(raw, "base64url");
      return supplied.length === current.token.length && timingSafeEqual(supplied, current.token);
    },
    revoke() {
      current = null;
    },
  };
}
