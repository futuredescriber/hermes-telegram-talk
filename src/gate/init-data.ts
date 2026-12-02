// Telegram Mini App launch verification (initData). Holds: only a launch signed with this bot's
// token (two-step HMAC, constant-time compare), fresh within max_age, and for exactly the owner's
// user id passes; everything else is a closed error code. The replay digest is order-independent.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export class InitDataError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export type ValidatedInitData = {
  ownerId: string;
  authDate: number;
  replayDigest: string;
  expiresAtMs: number;
};

export function validateTelegramInitData(params: {
  raw: string;
  botToken: string;
  ownerId: string;
  nowMs?: number;
  maxAgeSeconds: number;
  futureSkewSeconds: number;
}): ValidatedInitData {
  const nowMs = params.nowMs ?? Date.now();
  if (!params.raw || Buffer.byteLength(params.raw, "utf8") > 8192)
    throw new InitDataError("invalid_payload");
  const fields = new URLSearchParams(params.raw);
  const seen = new Set<string>();
  for (const [key] of fields) {
    if (seen.has(key)) throw new InitDataError("duplicate_field");
    seen.add(key);
  }
  const suppliedHash = fields.get("hash");
  if (!suppliedHash || !/^[0-9a-f]{64}$/iu.test(suppliedHash))
    throw new InitDataError("invalid_hash");
  const check = [...fields.entries()]
    .filter(([key]) => key !== "hash")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(params.botToken).digest();
  const expected = createHmac("sha256", secret).update(check).digest();
  const supplied = Buffer.from(suppliedHash, "hex");
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
    throw new InitDataError("invalid_hash");

  const authDateRaw = fields.get("auth_date");
  if (!authDateRaw || !/^[0-9]{1,12}$/u.test(authDateRaw))
    throw new InitDataError("invalid_auth_date");
  const authDate = Number(authDateRaw);
  const nowSeconds = Math.floor(nowMs / 1000);
  if (!Number.isSafeInteger(authDate) || authDate > nowSeconds + params.futureSkewSeconds)
    throw new InitDataError("future_auth_date");
  if (authDate < nowSeconds - params.maxAgeSeconds) throw new InitDataError("stale_auth_date");

  const userRaw = fields.get("user");
  if (!userRaw) throw new InitDataError("missing_user");
  let user: unknown;
  try {
    user = JSON.parse(userRaw);
  } catch {
    throw new InitDataError("invalid_user");
  }
  if (!user || typeof user !== "object" || !("id" in user)) throw new InitDataError("invalid_user");
  const id = (user as { id: unknown }).id;
  if (
    typeof id !== "number" ||
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    String(id) !== params.ownerId
  ) {
    throw new InitDataError("owner_mismatch");
  }
  return {
    ownerId: params.ownerId,
    authDate,
    replayDigest: createHash("sha256").update(suppliedHash.toLowerCase()).digest("hex"),
    expiresAtMs: (authDate + params.maxAgeSeconds + params.futureSkewSeconds) * 1000,
  };
}
