// Single-use Telegram launches. Holds: a verified initData digest is accepted once within its
// lifetime, also across a restart (seen digests live in a 0600 JSON file, written by atomic
// rename). Only a genuinely absent state file (ENOENT) starts empty; any read, parse, schema, or
// write failure fails closed (consume → false) without overwriting the existing file.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export type ReplayGuard = { consume(digest: string, nowMs?: number): Promise<boolean> };

type Store = Record<string, number>; // digest → expiresAtMs

const MAX_ENTRIES = 10_000;

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: unknown }).code === "ENOENT");
}

function load(file: string): Store {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if (isEnoent(error)) return Object.create(null) as Store;
    throw error;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("invalid_replay_state");
  }
  const store = Object.create(null) as Store;
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^[0-9a-f]{64}$/u.test(key) || typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error("invalid_replay_state");
    }
    store[key] = value;
  }
  return store;
}

function persist(file: string, store: Store): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(store), { mode: 0o600 });
  renameSync(temp, file);
}

export function createTelegramInitDataReplayGuard(ttlMs: number, stateDir: string): ReplayGuard {
  const file = path.join(stateDir, "init-data-replay.json");
  return {
    consume: async (digest, nowMs = Date.now()) => {
      if (!/^[0-9a-f]{64}$/u.test(digest)) return false;
      let store: Store;
      try {
        store = load(file);
      } catch {
        return false;
      }
      for (const [key, expiresAt] of Object.entries(store)) if (expiresAt <= nowMs) delete store[key];
      if (Object.hasOwn(store, digest)) return false;
      store[digest] = nowMs + ttlMs;
      const keys = Object.keys(store);
      if (keys.length > MAX_ENTRIES) {
        for (const key of keys.sort((a, b) => store[a]! - store[b]!).slice(0, keys.length - MAX_ENTRIES)) {
          delete store[key];
        }
      }
      try {
        persist(file, store);
      } catch {
        return false;
      }
      return true;
    },
  };
}
