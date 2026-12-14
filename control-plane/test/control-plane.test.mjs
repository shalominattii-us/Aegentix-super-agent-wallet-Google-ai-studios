import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  ROLES,
  constantTimeEqual,
  hasMinRole,
  hasScope,
  issueCapabilityToken,
  verifyCapabilityToken,
  requireAuth,
} from '../identity.mjs';

import {
  SchemaRegistry,
  validateEnvelope,
  listSchemas,
} from '../schema-registry.mjs';

import {
  CIRCUIT_STATE,
  QuotaGuard,
  StallMonitorGuard,
} from '../quota-guard.mjs';

describe('identity.mjs — Unified Identity & RBAC', () => {
  const SECRET = 'super-secret-signing-key-2026';

  it('constantTimeEqual compares strings and buffers accurately', () => {
    assert.equal(constantTimeEqual('abc123', 'abc123'), true);
    assert.equal(constantTimeEqual('abc123', 'abc124'), false);
    assert.equal(constantTimeEqual('short', 'much-longer-string'), false);
    assert.equal(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])), true);
    assert.equal(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4])), false);
  });

  it('issues and verifies a valid HMAC-SHA256 capability token', async () => {
    const now = 1_700_000_000;
    const token = await issueCapabilityToken(SECRET, {
      sub: 'agent-alpha',
      role: 'commander',
      scopes: ['swarm:dispatch', 'payout:read'],
      ttlSeconds: 600,
      now,
    });

    const result = await verifyCapabilityToken(SECRET, token, { now: now + 100 });
    assert.equal(result.ok, true);
    assert.equal(result.claims.sub, 'agent-alpha');
    assert.equal(result.claims.role, 'commander');
    assert.deepEqual(result.claims.scopes, ['swarm:dispatch', 'payout:read']);
    assert.equal(result.claims.iat, now);
    assert.equal(result.claims.exp, now + 600);
  });

  it('rejects expired tokens', async () => {
    const now = 1_700_000_000;
    const token = await issueCapabilityToken(SECRET, {
      sub: 'agent-beta',
      role: 'operator',
      scopes: ['events:write'],
      ttlSeconds: 60,
      now,
    });

    const expired = await verifyCapabilityToken(SECRET, token, { now: now + 60 });
    assert.equal(expired.ok, false);
    assert.equal(expired.error, 'token_expired');
  });

  it('rejects tampered payload or wrong secret', async () => {
    const now = 1_700_000_000;
    const token = await issueCapabilityToken(SECRET, {
      sub: 'agent-cadet',
      role: 'cadet',
      scopes: ['read'],
      ttlSeconds: 300,
      now,
    });

    const [h, p, s] = token.split('.');
    const tamperedPayload = Buffer.from(
      JSON.stringify({ sub: 'agent-cadet', role: 'sovereign', scopes: ['*'], iat: now, exp: now + 300 })
    ).toString('base64url');
    const tamperedToken = `${h}.${tamperedPayload}.${s}`;

    const res1 = await verifyCapabilityToken(SECRET, tamperedToken, { now: now + 10 });
    assert.equal(res1.ok, false);
    assert.equal(res1.error, 'invalid_signature');

    const res2 = await verifyCapabilityToken('wrong-secret', token, { now: now + 10 });
    assert.equal(res2.ok, false);
    assert.equal(res2.error, 'invalid_signature');
  });

  it('enforces role hierarchy and scope matching', () => {
    assert.deepEqual(ROLES, ['cadet', 'operator', 'commander', 'sovereign']);
    assert.equal(hasMinRole('sovereign', 'commander'), true);
    assert.equal(hasMinRole('commander', 'commander'), true);
    assert.equal(hasMinRole('operator', 'commander'), false);
    assert.equal(hasMinRole('cadet', 'operator'), false);

    assert.equal(hasScope(['*'], 'anything:write'), true);
    assert.equal(hasScope(['swarm:*'], 'swarm:dispatch'), true);
    assert.equal(hasScope(['swarm:*'], 'payout:write'), false);
    assert.equal(hasScope(['payout:read'], 'payout:read'), true);
  });

  it('requireAuth fails closed when env or secret is missing', async () => {
    const req = new Request('https://api.aegentix.local/v1/tasks', {
      headers: { Authorization: 'Bearer some-token' },
    });

    const resEmpty = await requireAuth(req, {});
    assert.equal(resEmpty.ok, false);
    assert.equal(resEmpty.status, 503);
    assert.equal(resEmpty.error, 'auth_not_configured');

    const resNull = await requireAuth(req, null);
    assert.equal(resNull.ok, false);
    assert.equal(resNull.status, 503);
  });

  it('requireAuth enforces Bearer token, minRole, and requiredScope', async () => {
    const now = 1_700_000_000;
    const env = { AEGENTIX_AUTH_SECRET: SECRET, AEGENTIX_BEARER_TOKEN: 'static-sovereign-key' };

    const opToken = await issueCapabilityToken(SECRET, {
      sub: 'op-1',
      role: 'operator',
      scopes: ['swarm:read'],
      ttlSeconds: 300,
      now,
    });

    // Missing header -> 401
    const noAuth = await requireAuth(new Request('https://api.aegentix.local/'), env, { now });
    assert.equal(noAuth.ok, false);
    assert.equal(noAuth.status, 401);

    // Valid operator token with matching role & scope -> ok
    const okRes = await requireAuth(
      new Request('https://api.aegentix.local/', { headers: { Authorization: `Bearer ${opToken}` } }),
      env,
      { minRole: 'operator', requiredScope: 'swarm:read', now: now + 10 }
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.principal.sub, 'op-1');

    // Insufficient role -> 403
    const lowRole = await requireAuth(
      new Request('https://api.aegentix.local/', { headers: { Authorization: `Bearer ${opToken}` } }),
      env,
      { minRole: 'commander', now: now + 10 }
    );
    assert.equal(lowRole.ok, false);
    assert.equal(lowRole.status, 403);
    assert.equal(lowRole.error, 'insufficient_role');

    // Insufficient scope -> 403
    const lowScope = await requireAuth(
      new Request('https://api.aegentix.local/', { headers: { Authorization: `Bearer ${opToken}` } }),
      env,
      { requiredScope: 'payout:approve', now: now + 10 }
    );
    assert.equal(lowScope.ok, false);
    assert.equal(lowScope.status, 403);
    assert.equal(lowScope.error, 'insufficient_scope');

    // Constant-time static bearer token -> sovereign
    const staticRes = await requireAuth(
      new Request('https://api.aegentix.local/', { headers: { Authorization: 'Bearer static-sovereign-key' } }),
      env,
      { minRole: 'sovereign', requiredScope: 'payout:approve', now }
    );
    assert.equal(staticRes.ok, true);
    assert.equal(staticRes.principal.role, 'sovereign');
    assert.equal(staticRes.principal.authType, 'bearer');
  });
});

describe('schema-registry.mjs — Versioned Schema Registry', () => {
  it('pre-registers core schemas', () => {
    const schemas = listSchemas();
    assert.ok(schemas.includes('aegentix.event@1'));
    assert.ok(schemas.includes('aegentix.payout@1'));
    assert.ok(schemas.includes('aegentix.swarm_task@1'));
  });

  it('validates aegentix.event@1 pass and fail cases', () => {
    const valid = validateEnvelope('aegentix.event@1', {
      eventId: 'evt_001',
      type: 'worker.started',
      source: 'control-plane',
      timestamp: '2026-12-14T03:00:00Z',
      severity: 'info',
      payload: { region: 'us-east' },
    });
    assert.equal(valid.ok, true);

    const invalid = validateEnvelope('aegentix.event@1', {
      eventId: 'evt_002',
      type: 'worker.started',
      source: 'control-plane',
      timestamp: '2026-12-14T03:00:00Z',
      severity: 'fatal', // invalid enum
      extraField: true, // additionalProperties: false
    });
    assert.equal(invalid.ok, false);
    assert.ok(invalid.errors.some((e) => e.code === 'enum_mismatch' && e.path === '$.severity'));
    assert.ok(invalid.errors.some((e) => e.code === 'additional_property' && e.path === '$.extraField'));
  });

  it('validates aegentix.payout@1 min/max, integer type, and required fields', () => {
    const valid = validateEnvelope('aegentix.payout@1', {
      payoutId: 'pay_123',
      recipient: 'acct_xyz',
      amountCents: 2500,
      currency: 'USD',
      status: 'pending',
    });
    assert.equal(valid.ok, true);

    const invalid = validateEnvelope('aegentix.payout@1', {
      payoutId: 'pay_124',
      recipient: 'acct_xyz',
      amountCents: 0, // min: 1
      currency: 'BTC', // enum mismatch
    });
    assert.equal(invalid.ok, false);
    assert.ok(invalid.errors.some((e) => e.code === 'required_missing' && e.path === '$.status'));
    assert.ok(invalid.errors.some((e) => e.code === 'min_violation' && e.path === '$.amountCents'));
    assert.ok(invalid.errors.some((e) => e.code === 'enum_mismatch' && e.path === '$.currency'));
  });

  it('validates aegentix.swarm_task@1 and custom nested schemas', () => {
    const validTask = validateEnvelope('aegentix.swarm_task@1', {
      taskId: 'tsk_9',
      role: 'commander',
      action: 'reconcile_ledger',
      priority: 5,
    });
    assert.equal(validTask.ok, true);

    const registry = new SchemaRegistry();
    registry.register('custom.nested@2', {
      type: 'object',
      additionalProperties: false,
      required: ['meta', 'items'],
      properties: {
        meta: {
          type: 'object',
          additionalProperties: false,
          required: ['id'],
          properties: { id: { type: 'string', minLength: 2 } },
        },
        items: {
          type: 'array',
          minItems: 1,
          items: { type: 'integer', min: 1, max: 100 },
        },
      },
    });

    const pass = registry.validateEnvelope('custom.nested@2', { meta: { id: 'ok' }, items: [10, 20] });
    assert.equal(pass.ok, true);

    const fail = registry.validateEnvelope('custom.nested@2', { meta: { id: 'x', rogue: 1 }, items: [105] });
    assert.equal(fail.ok, false);
    assert.ok(fail.errors.some((e) => e.path === '$.meta.id' && e.code === 'min_length_violation'));
    assert.ok(fail.errors.some((e) => e.path === '$.meta.rogue' && e.code === 'additional_property'));
    assert.ok(fail.errors.some((e) => e.path === '$.items[0]' && e.code === 'max_violation'));

    const unknown = registry.validateEnvelope('does.not.exist@1', {});
    assert.equal(unknown.ok, false);
    assert.equal(unknown.errors[0].code, 'unknown_schema');
  });
});

describe('quota-guard.mjs — Quota Cooldown, Circuit Breaker & Stall-Monitor Guard', () => {
  it('applies exponential backoff + jitter on 429 and transitions CLOSED -> OPEN -> HALF_OPEN -> CLOSED', () => {
    let clock = 10_000;
    const guard = new QuotaGuard({
      baseCooldownMs: 1000,
      maxCooldownMs: 16_000,
      jitterRatio: 0.2,
      failureThreshold: 3,
      openDurationMs: 10_000,
      halfOpenMaxProbes: 1,
      now: () => clock,
      random: () => 0.5, // deterministic +10% jitter
    });

    const key = QuotaGuard.makeKey('gemini', 'operator');

    // Initially allowed
    assert.equal(guard.canExecute(key).allowed, true);

    // 1st 429: backoff = 1000 * 1.1 = 1100ms, still CLOSED
    const s1 = guard.recordQuotaExhausted(key);
    assert.equal(s1.state, CIRCUIT_STATE.CLOSED);
    assert.equal(s1.cooldownRemainingMs, 1100);
    assert.equal(guard.canExecute(key).allowed, false);
    assert.equal(guard.canExecute(key).reason, 'cooldown_active');

    // Advance past 1st cooldown
    clock += 1100;
    assert.equal(guard.canExecute(key).allowed, true);

    // 2nd 429: backoff = 2000 * 1.1 = 2200ms, still CLOSED
    const s2 = guard.recordQuotaExhausted(key);
    assert.equal(s2.state, CIRCUIT_STATE.CLOSED);
    assert.equal(s2.cooldownRemainingMs, 2200);

    // 3rd 429: hits failureThreshold (3) -> OPEN for 10_000ms
    clock += 2200;
    const s3 = guard.recordQuotaExhausted(key);
    assert.equal(s3.state, CIRCUIT_STATE.OPEN);
    assert.equal(s3.openRemainingMs, 10_000);

    const blockedOpen = guard.canExecute(key);
    assert.equal(blockedOpen.allowed, false);
    assert.equal(blockedOpen.reason, 'circuit_open');

    // Advance past openDurationMs -> transitions to HALF_OPEN, allows 1 probe
    clock += 10_000;
    const probe1 = guard.canExecute(key);
    assert.equal(probe1.allowed, true);
    assert.equal(probe1.state, CIRCUIT_STATE.HALF_OPEN);

    // Second concurrent probe blocked
    const probe2 = guard.canExecute(key);
    assert.equal(probe2.allowed, false);
    assert.equal(probe2.reason, 'half_open_probe_limit');

    // Probe succeeds -> CLOSED
    const recovered = guard.recordSuccess(key);
    assert.equal(recovered.state, CIRCUIT_STATE.CLOSED);
    assert.equal(recovered.consecutiveFailures, 0);
    assert.equal(guard.canExecute(key).allowed, true);
  });

  it('re-opens circuit if HALF_OPEN probe fails', () => {
    let clock = 50_000;
    const guard = new QuotaGuard({
      baseCooldownMs: 500,
      failureThreshold: 1,
      openDurationMs: 5000,
      now: () => clock,
      random: () => 0,
    });
    const key = QuotaGuard.makeKey('openai', 'commander');

    guard.recordQuotaExhausted(key);
    assert.equal(guard.getState(key).state, CIRCUIT_STATE.OPEN);

    clock += 5000;
    assert.equal(guard.canExecute(key).state, CIRCUIT_STATE.HALF_OPEN);

    // Probe fails -> back to OPEN
    guard.recordQuotaExhausted(key);
    assert.equal(guard.getState(key).state, CIRCUIT_STATE.OPEN);
  });

  it('StallMonitorGuard enforces dedup window, max consecutive nudges, and progress reset', () => {
    let clock = 100_000;
    const monitor = new StallMonitorGuard({
      maxConsecutiveNudges: 3,
      dedupWindowMs: 30_000,
      now: () => clock,
    });

    // Nudge 1 allowed
    const n1 = monitor.shouldNudge('worker-a', { fingerprint: 'idle-step-1' });
    assert.equal(n1.allowed, true);
    assert.equal(n1.consecutiveNudges, 1);

    // Duplicate within dedupWindowMs -> blocked
    clock += 10_000;
    const dup = monitor.shouldNudge('worker-a', { fingerprint: 'idle-step-1' });
    assert.equal(dup.allowed, false);
    assert.equal(dup.reason, 'dedup_window');
    assert.equal(dup.escalate, false);

    // After dedup window -> Nudge 2 allowed
    clock += 20_000;
    const n2 = monitor.shouldNudge('worker-a', { fingerprint: 'idle-step-1' });
    assert.equal(n2.allowed, true);
    assert.equal(n2.consecutiveNudges, 2);

    // After dedup window -> Nudge 3 allowed
    clock += 30_000;
    const n3 = monitor.shouldNudge('worker-a', { fingerprint: 'idle-step-1' });
    assert.equal(n3.allowed, true);
    assert.equal(n3.consecutiveNudges, 3);

    // Nudge 4 -> loop breaker trips!
    clock += 30_000;
    const n4 = monitor.shouldNudge('worker-a', { fingerprint: 'idle-step-1' });
    assert.equal(n4.allowed, false);
    assert.equal(n4.reason, 'max_nudges_exceeded');
    assert.equal(n4.escalate, true);

    // Worker makes progress -> resets counter
    monitor.recordProgress('worker-a');
    const afterProgress = monitor.shouldNudge('worker-a', { fingerprint: 'idle-step-2' });
    assert.equal(afterProgress.allowed, true);
    assert.equal(afterProgress.consecutiveNudges, 1);
  });
});
