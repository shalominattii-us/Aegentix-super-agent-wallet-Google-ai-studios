import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TreasuryService, EOC_ISSUER } from "../treasury/index.mjs";
import { validateEnvelope, listSchemas } from "../control-plane/schema-registry.mjs";
import { QuotaGuard, StallMonitorGuard } from "../control-plane/quota-guard.mjs";

const PORT = Number(process.env.PORT || 4173);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATE_FILE = process.env.DEMO_STATE_FILE
  ? path.resolve(process.env.DEMO_STATE_FILE)
  : path.join(__dirname, "state.json");

// Boot real EOC Treasury + Control Plane state for live presentation
const treasury = new TreasuryService();
treasury.registerAccount({
  accountId: "treasury:hot",
  tier: "hot",
  xrplAddress: "rLHzPsX6oXkzU2qL12kHCH8G8cnZv1rBJh",
  allowlist: ["rN7n7otQDd6FczFgLdSqtcsAUxDkw6fzRH"],
});
treasury.registerAccount({
  accountId: "treasury:warm",
  tier: "warm",
  xrplAddress: "rN7n7otQDd6FczFgLdSqtcsAUxDkw6fzRH",
  allowlist: ["rLHzPsX6oXkzU2qL12kHCH8G8cnZv1rBJh"],
});

let demoSeq = 0;

function saveState() {
  const payload = {
    version: 1,
    demoSeq,
    entries: treasury.getEntries(),
    updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  const tmpFile = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(payload, null, 2) + "\n", "utf8");
  fs.renameSync(tmpFile, STATE_FILE);
}

function loadOrSeedState() {
  if (fs.existsSync(STATE_FILE)) {
    const raw = fs.readFileSync(STATE_FILE, "utf8");
    const saved = JSON.parse(raw);
    if (Array.isArray(saved.entries) && saved.entries.length > 0) {
      for (const entry of saved.entries) {
        const replayed = treasury.ledger.recordEntry({
          debitAccount: entry.debitAccount,
          creditAccount: entry.creditAccount,
          amountEoc: entry.amountEoc,
          memo: entry.memo ?? "",
          approvalId: entry.approvalId,
          timestamp: entry.timestamp,
        });
        if (entry.entryHash && replayed.entryHash !== entry.entryHash) {
          throw new Error(`Persisted ledger hash mismatch at seq ${entry.seq}`);
        }
      }
      const check = treasury.verifyLedger();
      if (!check.valid) {
        throw new Error(`Persisted ledger failed verification: ${check.errors.join("; ")}`);
      }
      demoSeq = Number.isInteger(saved.demoSeq) ? saved.demoSeq : Math.max(0, saved.entries.length - 1);
      return;
    }
  }
  treasury.ledger.recordEntry({
    debitAccount: "treasury:cold",
    creditAccount: "treasury:hot",
    amountEoc: 10000,
    memo: "Initial EOC treasury allocation",
    approvalId: "genesis-001",
  });
  saveState();
}

loadOrSeedState();

const quota = new QuotaGuard({ failureThreshold: 3, baseCooldownMs: 5000 });
const stall = new StallMonitorGuard({ maxConsecutiveNudges: 3, dedupWindowMs: 60000 });

const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>AEGENTIX Sovereign Control Plane &amp; EOC Treasury</title>
<style>
  :root { --bg:#0b0f17; --card:#121826; --border:#1f2a40; --fg:#e6edf7; --muted:#8b9bb4; --accent:#38bdf8; --ok:#22c55e; --warn:#f59e0b; --err:#ef4444; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif; background:var(--bg); color:var(--fg); padding:24px; }
  h1 { margin:0 0 6px; font-size:22px; letter-spacing:.3px; }
  .sub { color:var(--muted); font-size:13px; margin-bottom:20px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(340px,1fr)); gap:16px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:16px; }
  .card h2 { margin:0 0 10px; font-size:15px; color:var(--accent); text-transform:uppercase; letter-spacing:.6px; }
  .badge { display:inline-block; padding:3px 8px; border-radius:999px; font-size:11px; font-weight:600; margin:0 6px 6px 0; }
  .ok { background:rgba(34,197,94,.15); color:var(--ok); border:1px solid rgba(34,197,94,.35); }
  .warn { background:rgba(245,158,11,.15); color:var(--warn); border:1px solid rgba(245,158,11,.35); }
  button { background:#1d4ed8; color:#fff; border:none; border-radius:8px; padding:8px 12px; font-size:13px; cursor:pointer; margin:4px 6px 8px 0; }
  button:hover { background:#2563eb; }
  button.sec { background:#1e293b; border:1px solid var(--border); }
  pre { background:#070a10; border:1px solid var(--border); border-radius:8px; padding:10px; font-size:12px; overflow:auto; max-height:260px; margin:8px 0 0; color:#cbd5e1; }
  .kv { font-size:13px; color:var(--muted); margin-bottom:8px; }
  .kv b { color:var(--fg); }
</style>
</head>
<body>
  <h1>AEGENTIX Sovereign Control Plane &amp; EOC Treasury</h1>
  <div class="sub">Live Operational Demo &mdash; Real XRPL EOC (${EOC_ISSUER}) &bull; Zero-Key Unsigned Custody &bull; Hash-Chained Ledger</div>
  <div style="margin-bottom:16px;">
    <span class="badge ok">EOC Treasury Ledger: ACTIVE</span>
    <span class="badge ok">Vault Isolation: SOLE OWNER (treasury-labs-mcp)</span>
    <span class="badge ok">Quant Worker: PAPER MODE (Secrets Cleared)</span>
    <span class="badge ok">Citadel /api/vault-audit: 404 LOCKED</span>
    <span class="badge warn">WMON: SIMULATED ONLY ($1.482)</span>
  </div>
  <div class="grid">
    <div class="card">
      <h2>1. EOC Segregated Custody &amp; Ledger</h2>
      <div class="kv" id="treasury-stats">Loading...</div>
      <button onclick="runEocTransfer()">Propose + Approve + Emit 250 EOC Intent</button>
      <button class="sec" onclick="refreshState()">Verify Hash Chain</button>
      <pre id="treasury-out">Click to execute a dual-control EOC transfer intent...</pre>
    </div>
    <div class="card">
      <h2>2. Versioned Schema Registry</h2>
      <div class="kv">Registered: <b id="schemas-list">...</b></div>
      <button onclick="validateSample(true)">Validate Valid Payout</button>
      <button class="sec" onclick="validateSample(false)">Test Invalid Payload</button>
      <pre id="schema-out">Click to validate an envelope against aegentix.payout@1...</pre>
    </div>
    <div class="card">
      <h2>3. Swarm Quota &amp; Stall-Monitor Guard</h2>
      <div class="kv">Protects swarm roles against 429 <code>RESOURCE_EXHAUSTED</code> &amp; infinite stall-nudge loops.</div>
      <button onclick="sim429()">Simulate 429 Burst</button>
      <button class="sec" onclick="simStall()">Simulate Stall Nudge</button>
      <pre id="quota-out">Click to test circuit breaker &amp; loop guard...</pre>
    </div>
  </div>
<script>
async function refreshState() {
  const r = await fetch('/api/demo/state').then(x => x.json());
  document.getElementById('treasury-stats').innerHTML =
    'Hot Wallet Balance: <b>' + r.hotBalance + ' EOC</b> &bull; Ledger Entries: <b>' + r.entries + '</b> &bull; Chain Valid: <b>' + r.chainValid + '</b>';
  document.getElementById('schemas-list').textContent = r.schemas.join(', ');
}
async function runEocTransfer() {
  const r = await fetch('/api/demo/eoc-transfer', { method: 'POST' }).then(x => x.json());
  document.getElementById('treasury-out').textContent = JSON.stringify(r, null, 2);
  refreshState();
}
async function validateSample(valid) {
  const payload = valid
    ? { payoutId: 'pay-' + Date.now(), asset: 'EOC', amount: 250, destination: 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe', approvalDigest: 'sha256:verified' }
    : { payoutId: 'bad', asset: 'WMON', amount: -5 };
  const r = await fetch('/api/demo/validate', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({ schemaId: 'aegentix.payout@1', payload }) }).then(x => x.json());
  document.getElementById('schema-out').textContent = JSON.stringify(r, null, 2);
}
async function sim429() {
  const r = await fetch('/api/demo/quota-429', { method: 'POST' }).then(x => x.json());
  document.getElementById('quota-out').textContent = JSON.stringify(r, null, 2);
}
async function simStall() {
  const r = await fetch('/api/demo/stall-nudge', { method: 'POST' }).then(x => x.json());
  document.getElementById('quota-out').textContent = JSON.stringify(r, null, 2);
}
refreshState();
</script>
</body>
</html>`;

const sendJson = (res, status, data) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (url.pathname === "/" && req.method === "GET") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(HTML);
  }
  if (url.pathname === "/health") {
    return sendJson(res, 200, { ok: true, service: "aegentix-presentation-demo" });
  }
  if (url.pathname === "/api/demo/state") {
    const check = treasury.verifyLedger();
    return sendJson(res, 200, {
      hotBalance: treasury.getBalance("treasury:hot"),
      entries: treasury.getEntries().length,
      chainValid: check.valid,
      schemas: listSchemas(),
    });
  }
  if (url.pathname === "/api/demo/eoc-transfer" && req.method === "POST") {
    try {
      const now = Date.now();
      const prop = treasury.proposeTransfer({
        proposalId: `prop_demo_${++demoSeq}_${now}`,
        proposerId: "operator-1",
        proposerRole: "operator",
        sourceAccount: "treasury:hot",
        destinationAccount: "treasury:warm",
        amountEoc: 250,
        memo: "Live presentation transfer",
        now,
      });
      const step = treasury.approveTransfer({
        proposalId: prop.proposalId,
        approverId: "commander-1",
        approverRole: "commander",
        now: now + 1000,
      });
      const out = treasury.executeApprovedTransfer({ receipt: step.receipt, now: now + 2000 });
      saveState();
      return sendJson(res, 200, { ok: true, unsignedIntent: out.intent, ledgerEntry: out.ledgerEntry, chainValid: treasury.verifyLedger().valid });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }
  if (url.pathname === "/api/demo/validate" && req.method === "POST") {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { schemaId, payload } = JSON.parse(body || "{}");
    const result = validateEnvelope(schemaId, payload);
    return sendJson(res, result.valid ? 200 : 422, result);
  }
  if (url.pathname === "/api/demo/quota-429" && req.method === "POST") {
    quota.recordFailure("gemini-flash", { status: 429 });
    return sendJson(res, 200, { key: "gemini-flash", state: quota.getState("gemini-flash"), canProceed: quota.canProceed("gemini-flash") });
  }
  if (url.pathname === "/api/demo/stall-nudge" && req.method === "POST") {
    const decision = stall.evaluateNudge("worker-alpha", { reason: "idle > 5m" });
    return sendJson(res, 200, { worker: "worker-alpha", decision });
  }
  sendJson(res, 404, { ok: false, error: "not_found" });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`AEGENTIX Presentation Demo running at http://127.0.0.1:${PORT}`);
});
