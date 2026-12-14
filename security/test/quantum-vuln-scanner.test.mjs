import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { scanCryptographicPosture, scanOrbitalNodeLive } from "../quantum-vuln-scanner.mjs";

describe("Quantum Vulnerability Scanner (Orca-style PQC CBOM)", () => {
  it("flags RSA-2048 + public sensitive asset as CRITICAL toxic combination", () => {
    const res = scanCryptographicPosture({
      target: "legacy-vault",
      algorithms: ["RSA-2048", "SHA-1", "AES-128"],
      publicExposed: true,
      holdsSensitiveAssets: true,
    });
    assert.equal(res.pqcReady, false);
    assert.equal(res.toxicCombinations.length, 1);
    assert.equal(res.toxicCombinations[0].id, "TOXIC-Q1");
    assert.ok(res.riskScore >= 70);
    assert.equal(res.grade, "F");
  });

  it("grades pure NIST PQC + AES-256-GCM + SHA-256 as A and pqcReady", () => {
    const res = scanCryptographicPosture({
      target: "sovereign-pqc-core",
      algorithms: ["ML-DSA-65", "X25519MLKEM768", "AES-256-GCM", "SHA-256"],
      publicExposed: true,
      holdsSensitiveAssets: true,
    });
    assert.equal(res.pqcReady, true);
    assert.equal(res.riskScore, 0);
    assert.equal(res.grade, "A");
    assert.equal(res.toxicCombinations.length, 0);
  });

  it("audits live orbital node TLS and HSTS headers", async () => {
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "strict-transport-security": "max-age=31536000; includeSubDomains" }),
    });
    const r = await scanOrbitalNodeLive(
      { id: "aegentix-edge", url: "https://edge.aegentixcybernetics.com/health" },
      { fetchImpl: mockFetch }
    );
    assert.equal(r.online, true);
    assert.equal(r.httpsOnly, true);
    assert.equal(r.hasHsts, true);
    assert.equal(r.findings.length, 0);
  });
});
