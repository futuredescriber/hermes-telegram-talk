// Sliding-window limiter for failed launch exchanges. Holds: a client key with `maximum` failures
// inside `windowMs` is refused before any verification work; memory stays bounded (oldest keys are
// evicted past `maxKeys`). Keys are opaque (the HTTP layer passes a hash, never a raw address).

export class FailedAuthLimiter {
  readonly #entries = new Map<string, number[]>();
  readonly windowMs: number;
  readonly maximum: number;
  readonly maxKeys: number;
  constructor(windowMs: number, maximum: number, maxKeys = 4096) {
    this.windowMs = windowMs;
    this.maximum = maximum;
    this.maxKeys = maxKeys;
  }
  isLimited(key: string, nowMs: number): boolean {
    const recent = (this.#entries.get(key) ?? []).filter((at) => nowMs - at < this.windowMs);
    if (recent.length) this.#entries.set(key, recent);
    else this.#entries.delete(key);
    return recent.length >= this.maximum;
  }
  recordFailure(key: string, nowMs: number): void {
    const recent = (this.#entries.get(key) ?? []).filter((at) => nowMs - at < this.windowMs);
    recent.push(nowMs);
    // Re-insert so Map order is least-recently-failed first; eviction drops the stalest key.
    this.#entries.delete(key);
    this.#entries.set(key, recent);
    while (this.#entries.size > this.maxKeys)
      this.#entries.delete(this.#entries.keys().next().value as string);
  }
}
