// Zero-dependency Unified Identity & RBAC verifier
// Compatible with Node.js (v18+) and Cloudflare Workers (Web Crypto API)

export const ROLES = Object.freeze(['cadet', 'operator', 'commander', 'sovereign']);

export const ROLE_RANK = Object.freeze({
  cadet: 1,
  operator: 2,
  commander: 3,
  sovereign: 4,
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]+$/.test(str)) {
    throw new Error('Invalid base64url string');
  }
  const padded = str + '='.repeat((4 - (str.length % 4)) % 4);
  const binary = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Constant-time equality comparison for strings or Uint8Arrays.
 * Always iterates over the maximum length to avoid length-timing leaks.
 */
export function constantTimeEqual(a, b) {
  const bytesA = typeof a === 'string' ? encoder.encode(a) : a;
  const bytesB = typeof b === 'string' ? encoder.encode(b) : b;
  if (!(bytesA instanceof Uint8Array) || !(bytesB instanceof Uint8Array)) {
    return false;
  }
  const len = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < len; i++) {
    diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
  }
  return diff === 0;
}

async function importHmacKey(secret, usages) {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new Error('HMAC secret must be a non-empty string');
  }
  return globalThis.crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    usages
  );
}

async function signHmacSha256(secret, data) {
  const key = await importHmacKey(secret, ['sign']);
  const sig = await globalThis.crypto.subtle.sign('HMAC', key, encoder.encode(data));
  return new Uint8Array(sig);
}

export function isValidRole(role) {
  return typeof role === 'string' && Object.prototype.hasOwnProperty.call(ROLE_RANK, role);
}

export function hasMinRole(role, minRole) {
  if (!isValidRole(role) || !isValidRole(minRole)) {
    return false;
  }
  return ROLE_RANK[role] >= ROLE_RANK[minRole];
}

export function hasScope(scopes, requiredScope) {
  if (!requiredScope) return true;
  if (!Array.isArray(scopes)) return false;
  for (const scope of scopes) {
    if (scope === '*' || scope === requiredScope) {
      return true;
    }
    if (typeof scope === 'string' && scope.endsWith(':*')) {
      const prefix = scope.slice(0, -1); // keep trailing ':'
      if (requiredScope.startsWith(prefix)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Issue an HMAC-SHA256 signed capability token.
 * @param {string} secret
 * @param {{ sub: string, role: string, scopes?: string[], ttlSeconds?: number, now?: number }} opts
 */
export async function issueCapabilityToken(
  secret,
  { sub, role, scopes = [], ttlSeconds = 3600, now = Math.floor(Date.now() / 1000) } = {}
) {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new Error('Cannot issue token: secret is required');
  }
  if (typeof sub !== 'string' || sub.trim().length === 0) {
    throw new Error('Cannot issue token: sub is required');
  }
  if (!isValidRole(role)) {
    throw new Error(`Cannot issue token: invalid role "${role}"`);
  }
  if (!Array.isArray(scopes) || !scopes.every((s) => typeof s === 'string')) {
    throw new Error('Cannot issue token: scopes must be an array of strings');
  }
  if (typeof ttlSeconds !== 'number' || !Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    throw new Error('Cannot issue token: ttlSeconds must be a positive number');
  }

  const iat = Math.floor(now);
  const exp = iat + Math.floor(ttlSeconds);

  const header = { alg: 'HS256', typ: 'AGX' };
  const payload = { sub, role, scopes: [...scopes], iat, exp };

  const headerB64 = bytesToBase64Url(encoder.encode(JSON.stringify(header)));
  const payloadB64 = bytesToBase64Url(encoder.encode(JSON.stringify(payload)));
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigBytes = await signHmacSha256(secret, signingInput);
  const sigB64 = bytesToBase64Url(sigBytes);

  return `${signingInput}.${sigB64}`;
}

/**
 * Verify an HMAC-SHA256 signed capability token.
 * @param {string} secret
 * @param {string} token
 * @param {{ now?: number, clockSkewSeconds?: number }} opts
 */
export async function verifyCapabilityToken(
  secret,
  token,
  { now = Math.floor(Date.now() / 1000), clockSkewSeconds = 0 } = {}
) {
  if (typeof secret !== 'string' || secret.length === 0) {
    return { ok: false, error: 'missing_secret' };
  }
  if (typeof token !== 'string' || token.length === 0) {
    return { ok: false, error: 'missing_token' };
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    return { ok: false, error: 'malformed_token' };
  }

  const [headerB64, payloadB64, sigB64] = parts;
  let header;
  let payload;
  let providedSig;
  try {
    header = JSON.parse(decoder.decode(base64UrlToBytes(headerB64)));
    payload = JSON.parse(decoder.decode(base64UrlToBytes(payloadB64)));
    providedSig = base64UrlToBytes(sigB64);
  } catch {
    return { ok: false, error: 'malformed_token' };
  }

  if (!header || header.alg !== 'HS256' || header.typ !== 'AGX') {
    return { ok: false, error: 'invalid_header' };
  }

  const expectedSig = await signHmacSha256(secret, `${headerB64}.${payloadB64}`);
  if (!constantTimeEqual(providedSig, expectedSig)) {
    return { ok: false, error: 'invalid_signature' };
  }

  if (
    !payload ||
    typeof payload.sub !== 'string' ||
    payload.sub.length === 0 ||
    !isValidRole(payload.role) ||
    !Array.isArray(payload.scopes) ||
    !payload.scopes.every((s) => typeof s === 'string') ||
    typeof payload.iat !== 'number' ||
    typeof payload.exp !== 'number'
  ) {
    return { ok: false, error: 'invalid_claims' };
  }

  const currentSec = Math.floor(now);
  if (payload.exp + clockSkewSeconds <= currentSec) {
    return { ok: false, error: 'token_expired' };
  }
  if (payload.iat - clockSkewSeconds > currentSec) {
    return { ok: false, error: 'token_not_yet_valid' };
  }

  return {
    ok: true,
    claims: {
      sub: payload.sub,
      role: payload.role,
      scopes: payload.scopes,
      iat: payload.iat,
      exp: payload.exp,
    },
  };
}

export function extractBearerToken(request) {
  if (!request) return null;
  let authHeader = null;
  if (request.headers && typeof request.headers.get === 'function') {
    authHeader = request.headers.get('authorization') ?? request.headers.get('Authorization');
  } else if (request.headers && typeof request.headers === 'object') {
    authHeader = request.headers.authorization ?? request.headers.Authorization ?? null;
  }
  if (typeof authHeader !== 'string') return null;
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

function makeErrorResult(status, error) {
  const body = JSON.stringify({ ok: false, error });
  const response =
    typeof Response === 'function'
      ? new Response(body, {
          status,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        })
      : { status, body };
  return { ok: false, status, error, response };
}

/**
 * Fail-closed authentication & RBAC middleware helper.
 * @param {Request|{headers: any}} request
 * @param {Record<string, any>} env
 * @param {{ minRole?: string, requiredScope?: string, secretKey?: string, staticTokenKey?: string, now?: number }} opts
 */
export async function requireAuth(
  request,
  env,
  {
    minRole,
    requiredScope,
    secretKey = 'AEGENTIX_AUTH_SECRET',
    staticTokenKey = 'AEGENTIX_BEARER_TOKEN',
    now = Math.floor(Date.now() / 1000),
  } = {}
) {
  const secret = env && typeof env[secretKey] === 'string' ? env[secretKey] : '';
  const staticToken = env && typeof env[staticTokenKey] === 'string' ? env[staticTokenKey] : '';

  // Fail closed if no auth material is configured
  if (!secret && !staticToken) {
    return makeErrorResult(503, 'auth_not_configured');
  }

  const token = extractBearerToken(request);
  if (!token) {
    return makeErrorResult(401, 'missing_bearer_token');
  }

  let principal = null;

  // Constant-time static bearer token check (if configured)
  if (staticToken && constantTimeEqual(token, staticToken)) {
    principal = {
      sub: 'static-bearer',
      role: 'sovereign',
      scopes: ['*'],
      authType: 'bearer',
    };
  } else if (secret) {
    const verified = await verifyCapabilityToken(secret, token, { now });
    if (!verified.ok) {
      return makeErrorResult(401, verified.error);
    }
    principal = {
      ...verified.claims,
      authType: 'capability',
    };
  } else {
    return makeErrorResult(401, 'invalid_bearer_token');
  }

  if (minRole && !hasMinRole(principal.role, minRole)) {
    return makeErrorResult(403, 'insufficient_role');
  }

  if (requiredScope && !hasScope(principal.scopes, requiredScope)) {
    return makeErrorResult(403, 'insufficient_scope');
  }

  return { ok: true, principal };
}
