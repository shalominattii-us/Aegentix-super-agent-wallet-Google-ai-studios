/**
 * AEGENTIX Quantum Vulnerability & PQC Posture Scanner (Orca-style agentless CBOM + attack-path engine)
 * Zero-dependency ESM (Node.js + Cloudflare Workers compatible).
 * Evaluates Harvest-Now-Decrypt-Later (Shor) and Grover risks against NIST FIPS 203/204/205.
 */

export const QUANTUM_RULES = Object.freeze([
  { id: "PQC-001", pattern: /\b(RSA-?1024|RSA-?2048|RS256|RS384|RS512)\b/i, severity: "CRITICAL", threat: "Shor's Algorithm (HNDL)", weight: 30, remediation: "Migrate signatures to ML-DSA-65 (FIPS 204) and key exchange to X25519MLKEM768 (FIPS 203)." },
  { id: "PQC-002", pattern: /\b(ECDSA|ES256|secp256k1|P-256|Ed25519)\b/i, severity: "HIGH", threat: "Shor's Algorithm (Discrete Log)", weight: 20, remediation: "Wrap with hybrid ML-DSA-65 / Ed25519 dual-signature verification." },
  { id: "PQC-003", pattern: /\b(MD5|SHA-?1|HMAC-?SHA1)\b/i, severity: "HIGH", threat: "Collision + Grover Speedup", weight: 20, remediation: "Upgrade immediately to SHA-256 or SHA-384/SHA-512." },
  { id: "PQC-004", pattern: /\b(AES-?128|DES|3DES|RC4)\b/i, severity: "MEDIUM", threat: "Grover's Algorithm (Halved Key Strength)", weight: 12, remediation: "Upgrade symmetric encryption to AES-256-GCM or ChaCha20-Poly1305." },
]);

export const PQC_SAFE_MARKERS = /\b(ML-DSA-65|ML-DSA-87|ML-KEM-768|ML-KEM-1024|X25519MLKEM768|SLH-DSA|FIPS-?203|FIPS-?204|FIPS-?205)\b/i;

export function scanCryptographicPosture({ target = "orbital-estate", algorithms = [], publicExposed = true, holdsSensitiveAssets = true } = {}) {
  const findings = [];
  let riskScore = 0;
  const joined = algorithms.join(" ");
  const hasPqc = PQC_SAFE_MARKERS.test(joined);

  for (const rule of QUANTUM_RULES) {
    const matched = algorithms.filter((a) => rule.pattern.test(a));
    if (matched.length > 0) {
      findings.push({
        ruleId: rule.id,
        severity: rule.severity,
        threat: rule.threat,
        matched,
        remediation: rule.remediation,
      });
      riskScore += rule.weight;
    }
  }

  // Orca-style Toxic Combination detection
  const toxicCombinations = [];
  const hasCriticalOrHigh = findings.some((f) => f.severity === "CRITICAL" || f.severity === "HIGH");
  if (publicExposed && holdsSensitiveAssets && hasCriticalOrHigh && !hasPqc) {
    toxicCombinations.push({
      id: "TOXIC-Q1",
      severity: "CRITICAL",
      title: "Publicly Exposed Sensitive Asset Without Post-Quantum Cryptography",
      attackPath: "Internet -> Public Edge Endpoint -> Quantum-Vulnerable Primitive -> Sensitive Treasury/Identity Data (HNDL)",
    });
    riskScore += 25;
  }

  riskScore = Math.min(100, riskScore);
  const grade = riskScore >= 70 ? "F" : riskScore >= 45 ? "D" : riskScore >= 25 ? "C" : riskScore >= 10 ? "B" : "A";

  return {
    target,
    timestamp: new Date().toISOString(),
    pqcReady: hasPqc && !hasCriticalOrHigh,
    hasPqcPrimitives: hasPqc,
    riskScore,
    grade,
    findings,
    toxicCombinations,
  };
}

export async function scanOrbitalNodeLive(node, { fetchImpl = (...a) => globalThis.fetch(...a), timeoutMs = 6000 } = {}) {
  const t0 = Date.now();
  try {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    const res = await fetchImpl(node.url, { method: "GET", signal: ctrl?.signal });
    if (timer) clearTimeout(timer);

    const hsts = res.headers?.get?.("strict-transport-security") || "";
    const hasHsts = /max-age=\d+/i.test(hsts);
    const httpsOnly = node.url.startsWith("https://");
    const findings = [];
    if (!httpsOnly) findings.push({ ruleId: "TLS-001", severity: "CRITICAL", detail: "Plaintext HTTP endpoint" });
    if (!hasHsts) findings.push({ ruleId: "TLS-002", severity: "MEDIUM", detail: "Missing Strict-Transport-Security header" });

    return {
      id: node.id,
      url: node.url,
      online: res.ok,
      status: res.status,
      latencyMs: Date.now() - t0,
      httpsOnly,
      hasHsts,
      pqcEdgeTransport: httpsOnly ? "Cloudflare X25519MLKEM768-capable" : "NONE",
      findings,
    };
  } catch (err) {
    return {
      id: node.id,
      url: node.url,
      online: false,
      status: 0,
      latencyMs: Date.now() - t0,
      error: String(err?.message || err),
      findings: [{ ruleId: "NET-001", severity: "HIGH", detail: "Node unreachable during quantum posture scan" }],
    };
  }
}
