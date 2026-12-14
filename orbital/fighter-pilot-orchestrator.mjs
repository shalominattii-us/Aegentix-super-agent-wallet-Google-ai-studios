/**
 * AEGENTIS-X AI Fighter Pilot — Orbital Architecture Orchestrator
 * Zero-dependency ESM (Node.js + Cloudflare Workers compatible).
 * Implements the OODA flight loop (Observe -> Orient -> Decide -> Act)
 * with authority-level gating (CADET < OPERATOR < COMMANDER < SOVEREIGN).
 */

export const AUTHORITY_RANK = Object.freeze({
  cadet: 1,
  operator: 2,
  commander: 3,
  sovereign: 4,
});

export const ORBITAL_MESH_NODES = Object.freeze([
  { id: "aegentix-edge", role: "front-door", url: "https://aegentix-edge.aegentix.workers.dev/health" },
  { id: "aegentix-treasury-labs-mcp", role: "treasury-vault", url: "https://aegentix-treasury-labs-mcp.aegentix.workers.dev/health" },
  { id: "sovereign-quant-paper", role: "quant-paper", url: "https://sovereign-quant-paper.aegentix.workers.dev/health" },
  { id: "aegentix-cyber-citadel", role: "citadel-assets", url: "https://citadel.aegentixcybernetics.com/health" },
]);

export class FighterPilotOrchestrator {
  constructor({ callsign = "AEGENTIS-X", fetchImpl = (...args) => globalThis.fetch(...args), nodes = ORBITAL_MESH_NODES } = {}) {
    this.callsign = callsign;
    this.fetchImpl = fetchImpl;
    this.nodes = nodes;
    this.lockState = "STANDBY";
    this.lastTelemetry = [];
    this.sortieLog = [];
  }

  hasAuthority(role, minRole) {
    return (AUTHORITY_RANK[String(role || "").toLowerCase()] || 0) >= (AUTHORITY_RANK[String(minRole || "").toLowerCase()] || 99);
  }

  /**
   * OBSERVE: Live-probe every orbital mesh node and acquire telemetry lock.
   */
  async acquireOrbitalLock({ timeoutMs = 6000 } = {}) {
    const startedAt = new Date().toISOString();
    const results = await Promise.all(
      this.nodes.map(async (node) => {
        const t0 = Date.now();
        try {
          const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
          const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
          const res = await this.fetchImpl(node.url, { method: "GET", signal: ctrl?.signal });
          if (timer) clearTimeout(timer);
          return {
            id: node.id,
            role: node.role,
            online: res.ok,
            status: res.status,
            latencyMs: Date.now() - t0,
          };
        } catch (err) {
          return {
            id: node.id,
            role: node.role,
            online: false,
            status: 0,
            latencyMs: Date.now() - t0,
            error: String(err?.message || err),
          };
        }
      })
    );

    const onlineCount = results.filter((r) => r.online).length;
    this.lastTelemetry = results;
    this.lockState = onlineCount === results.length ? "LOCKED_FULL" : onlineCount > 0 ? "LOCKED_DEGRADED" : "NO_LOCK";

    return {
      callsign: this.callsign,
      timestamp: startedAt,
      lockState: this.lockState,
      onlineCount,
      totalNodes: results.length,
      nodes: results,
    };
  }

  /**
   * OODA SORTIE: Observe -> Orient -> Decide (authority gate) -> Act.
   */
  async executeSortie({ mission, commanderRole = "commander", targetNode = "aegentix-edge", minRole = "commander" } = {}) {
    if (!mission) {
      return { ok: false, phase: "ORIENT", error: "missing_mission" };
    }
    if (!this.hasAuthority(commanderRole, minRole)) {
      return {
        ok: false,
        phase: "DECIDE",
        error: "insufficient_authority",
        required: minRole,
        provided: commanderRole,
      };
    }

    const telemetry = this.lastTelemetry.length ? { lockState: this.lockState, nodes: this.lastTelemetry } : await this.acquireOrbitalLock();
    const target = telemetry.nodes.find((n) => n.id === targetNode) || null;
    const entry = {
      sortieId: `sortie_${Date.now()}_${this.sortieLog.length + 1}`,
      callsign: this.callsign,
      mission,
      commanderRole,
      targetNode,
      targetOnline: Boolean(target?.online),
      lockState: telemetry.lockState,
      ooda: ["OBSERVE:OK", "ORIENT:OK", `DECIDE:AUTHORIZED(${commanderRole})`, target?.online ? "ACT:DISPATCHED" : "ACT:HELD_TARGET_OFFLINE"],
      timestamp: new Date().toISOString(),
    };
    this.sortieLog.push(entry);
    return { ok: true, sortie: entry };
  }
}
