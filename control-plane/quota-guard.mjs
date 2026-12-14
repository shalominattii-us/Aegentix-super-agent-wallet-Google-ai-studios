// Zero-dependency Swarm Quota & Stall-Monitor Guard
// Compatible with Node.js and Cloudflare Workers

export const CIRCUIT_STATE = Object.freeze({
  CLOSED: 'CLOSED',
  OPEN: 'OPEN',
  HALF_OPEN: 'HALF_OPEN',
});

/**
 * Tracks per-role / per-provider RESOURCE_EXHAUSTED (429) cooldown windows
 * with exponential backoff + jitter and circuit-breaker state transitions.
 */
export class QuotaGuard {
  #entries = new Map();
  #baseCooldownMs;
  #maxCooldownMs;
  #jitterRatio;
  #failureThreshold;
  #openDurationMs;
  #halfOpenMaxProbes;
  #now;
  #random;

  constructor({
    baseCooldownMs = 1000,
    maxCooldownMs = 60_000,
    jitterRatio = 0.2,
    failureThreshold = 3,
    openDurationMs = 30_000,
    halfOpenMaxProbes = 1,
    now = () => Date.now(),
    random = () => Math.random(),
  } = {}) {
    this.#baseCooldownMs = baseCooldownMs;
    this.#maxCooldownMs = maxCooldownMs;
    this.#jitterRatio = jitterRatio;
    this.#failureThreshold = failureThreshold;
    this.#openDurationMs = openDurationMs;
    this.#halfOpenMaxProbes = halfOpenMaxProbes;
    this.#now = now;
    this.#random = random;
  }

  static makeKey(provider, role = 'default') {
    return `${provider}:${role}`;
  }

  #getOrCreate(key) {
    let entry = this.#entries.get(key);
    if (!entry) {
      entry = {
        state: CIRCUIT_STATE.CLOSED,
        consecutiveFailures: 0,
        cooldownUntil: 0,
        openUntil: 0,
        halfOpenProbes: 0,
        lastFailureAt: 0,
        lastSuccessAt: 0,
      };
      this.#entries.set(key, entry);
    }
    return entry;
  }

  #computeBackoffMs(failures) {
    const exp = this.#baseCooldownMs * Math.pow(2, Math.max(0, failures - 1));
    const capped = Math.min(exp, this.#maxCooldownMs);
    const jitter = capped * this.#jitterRatio * this.#random();
    return Math.round(capped + jitter);
  }

  canExecute(key, now = this.#now()) {
    const entry = this.#getOrCreate(key);

    if (entry.state === CIRCUIT_STATE.OPEN) {
      if (now < entry.openUntil) {
        return {
          allowed: false,
          state: CIRCUIT_STATE.OPEN,
          reason: 'circuit_open',
          retryAfterMs: entry.openUntil - now,
        };
      }
      // Transition OPEN -> HALF_OPEN
      entry.state = CIRCUIT_STATE.HALF_OPEN;
      entry.halfOpenProbes = 0;
    }

    if (entry.state === CIRCUIT_STATE.HALF_OPEN) {
      if (entry.halfOpenProbes >= this.#halfOpenMaxProbes) {
        return {
          allowed: false,
          state: CIRCUIT_STATE.HALF_OPEN,
          reason: 'half_open_probe_limit',
          retryAfterMs: this.#baseCooldownMs,
        };
      }
      entry.halfOpenProbes += 1;
      return {
        allowed: true,
        state: CIRCUIT_STATE.HALF_OPEN,
        reason: 'half_open_probe',
        retryAfterMs: 0,
      };
    }

    // CLOSED state: check cooldown window
    if (now < entry.cooldownUntil) {
      return {
        allowed: false,
        state: CIRCUIT_STATE.CLOSED,
        reason: 'cooldown_active',
        retryAfterMs: entry.cooldownUntil - now,
      };
    }

    return {
      allowed: true,
      state: CIRCUIT_STATE.CLOSED,
      reason: 'ok',
      retryAfterMs: 0,
    };
  }

  recordQuotaExhausted(key, { retryAfterMs, now = this.#now() } = {}) {
    const entry = this.#getOrCreate(key);
    entry.consecutiveFailures += 1;
    entry.lastFailureAt = now;

    const backoffMs =
      typeof retryAfterMs === 'number' && retryAfterMs > 0
        ? Math.min(retryAfterMs, this.#maxCooldownMs)
        : this.#computeBackoffMs(entry.consecutiveFailures);

    entry.cooldownUntil = now + backoffMs;

    if (entry.state === CIRCUIT_STATE.HALF_OPEN || entry.consecutiveFailures >= this.#failureThreshold) {
      entry.state = CIRCUIT_STATE.OPEN;
      entry.openUntil = now + Math.max(this.#openDurationMs, backoffMs);
      entry.halfOpenProbes = 0;
    }

    return this.getState(key, now);
  }

  recordSuccess(key, now = this.#now()) {
    const entry = this.#getOrCreate(key);
    entry.state = CIRCUIT_STATE.CLOSED;
    entry.consecutiveFailures = 0;
    entry.cooldownUntil = 0;
    entry.openUntil = 0;
    entry.halfOpenProbes = 0;
    entry.lastSuccessAt = now;
    return this.getState(key, now);
  }

  getState(key, now = this.#now()) {
    const entry = this.#getOrCreate(key);
    return {
      key,
      state: entry.state,
      consecutiveFailures: entry.consecutiveFailures,
      cooldownRemainingMs: Math.max(0, entry.cooldownUntil - now),
      openRemainingMs: Math.max(0, entry.openUntil - now),
      halfOpenProbes: entry.halfOpenProbes,
    };
  }

  reset(key) {
    if (key === undefined) {
      this.#entries.clear();
    } else {
      this.#entries.delete(key);
    }
  }
}

/**
 * Prevents stall-monitor agents from spinning infinitely by enforcing:
 * 1. A deduplication window between nudges to the same worker.
 * 2. A maximum consecutive nudge cap per worker before tripping the loop breaker.
 */
export class StallMonitorGuard {
  #workers = new Map();
  #maxConsecutiveNudges;
  #dedupWindowMs;
  #now;

  constructor({ maxConsecutiveNudges = 3, dedupWindowMs = 30_000, now = () => Date.now() } = {}) {
    this.#maxConsecutiveNudges = maxConsecutiveNudges;
    this.#dedupWindowMs = dedupWindowMs;
    this.#now = now;
  }

  #getOrCreate(workerId) {
    let record = this.#workers.get(workerId);
    if (!record) {
      record = {
        consecutiveNudges: 0,
        lastNudgeAt: 0,
        lastFingerprint: null,
        escalated: false,
      };
      this.#workers.set(workerId, record);
    }
    return record;
  }

  shouldNudge(workerId, { fingerprint = null, now = this.#now() } = {}) {
    if (typeof workerId !== 'string' || workerId.length === 0) {
      throw new Error('workerId must be a non-empty string');
    }
    const record = this.#getOrCreate(workerId);

    if (record.consecutiveNudges >= this.#maxConsecutiveNudges) {
      record.escalated = true;
      return {
        allowed: false,
        reason: 'max_nudges_exceeded',
        consecutiveNudges: record.consecutiveNudges,
        escalate: true,
        nextAllowedAt: null,
      };
    }

    const elapsed = now - record.lastNudgeAt;
    if (record.lastNudgeAt > 0 && elapsed < this.#dedupWindowMs) {
      const sameFingerprint = fingerprint === null || fingerprint === record.lastFingerprint;
      if (sameFingerprint) {
        return {
          allowed: false,
          reason: 'dedup_window',
          consecutiveNudges: record.consecutiveNudges,
          escalate: false,
          nextAllowedAt: record.lastNudgeAt + this.#dedupWindowMs,
        };
      }
    }

    record.consecutiveNudges += 1;
    record.lastNudgeAt = now;
    record.lastFingerprint = fingerprint;

    return {
      allowed: true,
      reason: 'ok',
      consecutiveNudges: record.consecutiveNudges,
      escalate: false,
      nextAllowedAt: now + this.#dedupWindowMs,
    };
  }

  recordProgress(workerId) {
    this.#workers.delete(workerId);
  }

  getWorkerState(workerId) {
    const record = this.#workers.get(workerId);
    if (!record) {
      return { workerId, consecutiveNudges: 0, lastNudgeAt: 0, escalated: false };
    }
    return { workerId, ...record };
  }
}
