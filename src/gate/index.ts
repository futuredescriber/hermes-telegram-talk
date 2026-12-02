// The owner gate as a standalone library: verify a Telegram Mini App launch for exactly one user,
// accept each launch once, rate-limit failures, and hand out a single short-lived bearer.
// No dependency on the rest of the service; `node:` stdlib only.
export { InitDataError, validateTelegramInitData, type ValidatedInitData } from "./init-data.ts";
export { createTelegramInitDataReplayGuard, type ReplayGuard } from "./replay-guard.ts";
export { createLaunchTokenStore, type LaunchTokenStore } from "./launch-token.ts";
export { FailedAuthLimiter } from "./failed-auth-limiter.ts";
