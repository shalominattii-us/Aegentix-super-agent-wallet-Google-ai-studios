import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FighterPilotOrchestrator } from "../fighter-pilot-orchestrator.mjs";

describe("FighterPilotOrchestrator (AEGENTIS-X Orbital Loop)", () => {
  it("acquires LOCKED_FULL across all healthy orbital nodes", async () => {
    const mockFetch = async () => ({ ok: true, status: 200 });
    const pilot = new FighterPilotOrchestrator({ fetchImpl: mockFetch });
    const lock = await pilot.acquireOrbitalLock();
    assert.equal(lock.lockState, "LOCKED_FULL");
    assert.equal(lock.onlineCount, lock.totalNodes);
  });

  it("denies sortie when authority is below commander", async () => {
    const pilot = new FighterPilotOrchestrator({ fetchImpl: async () => ({ ok: true, status: 200 }) });
    const res = await pilot.executeSortie({ mission: "treasury-sync", commanderRole: "cadet" });
    assert.equal(res.ok, false);
    assert.equal(res.error, "insufficient_authority");
  });

  it("executes full OODA sortie for authorized commander", async () => {
    const pilot = new FighterPilotOrchestrator({ fetchImpl: async () => ({ ok: true, status: 200 }) });
    const res = await pilot.executeSortie({ mission: "orbital-health-sweep", commanderRole: "commander", targetNode: "aegentix-edge" });
    assert.equal(res.ok, true);
    assert.equal(res.sortie.targetOnline, true);
    assert.equal(res.sortie.ooda.length, 4);
  });
});
