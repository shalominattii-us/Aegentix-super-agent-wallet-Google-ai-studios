import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  EOC_CURRENCY,
  EOC_ISSUER,
  GENESIS_HASH,
  TreasuryLedger,
  ApprovalPolicyEngine,
  CustodyRegistry,
  TreasuryService,
  isValidXrplAddress,
} from '../index.mjs';

const ADDR_COLD = 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe';
const ADDR_WARM = 'rN7n7otQDd6FczFgLdSqtcsAUxDkw6fzRH';
const ADDR_HOT = 'rLHzPsX6oXkzU2qL12kHCH8G8cnZv1rBJh';
const ADDR_ESCROW = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';

describe('TreasuryLedger', () => {
  it('maintains double-entry balance invariants and hash-chain linkage', () => {
    const ledger = new TreasuryLedger();
    const e1 = ledger.recordEntry({
      debitAccount: 'treasury:cold',
      creditAccount: 'treasury:warm',
      amountEoc: 1000.125,
      memo: 'Initial warm funding',
      approvalId: 'appr_001',
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    const e2 = ledger.recordEntry({
      debitAccount: 'treasury:warm',
      creditAccount: 'treasury:hot',
      amountEoc: 250.025,
      memo: 'Hot wallet float',
      approvalId: 'appr_002',
      timestamp: '2026-01-01T00:05:00.000Z',
    });

    assert.equal(e1.seq, 1);
    assert.equal(e1.prevHash, GENESIS_HASH);
    assert.equal(e1.currency, EOC_CURRENCY);
    assert.equal(e1.issuer, EOC_ISSUER);
    assert.equal(e2.seq, 2);
    assert.equal(e2.prevHash, e1.entryHash);

    const balances = ledger.getBalances();
    assert.equal(balances['treasury:cold'], -1000.125);
    assert.equal(balances['treasury:warm'], 750.1);
    assert.equal(balances['treasury:hot'], 250.025);

    const sum = Object.values(balances).reduce((acc, v) => acc + v, 0);
    assert.equal(Number(sum.toFixed(6)), 0);

    const check = ledger.verifyChain();
    assert.equal(check.valid, true);
    assert.equal(check.entriesChecked, 2);
    assert.equal(check.headHash, e2.entryHash);
    assert.deepEqual(check.errors, []);
  });

  it('detects tampering in hash-chained entries', () => {
    const ledger = new TreasuryLedger();
    ledger.recordEntry({
      debitAccount: 'treasury:cold',
      creditAccount: 'treasury:warm',
      amountEoc: 500,
      memo: 'Funding',
      approvalId: 'appr_101',
    });
    ledger.recordEntry({
      debitAccount: 'treasury:warm',
      creditAccount: 'treasury:hot',
      amountEoc: 100,
      memo: 'Float',
      approvalId: 'appr_102',
    });

    const entries = ledger.getEntries();
    const tampered = [
      { ...entries[0], amountEoc: 999 },
      entries[1],
    ];

    const check = ledger.verifyChain(tampered);
    assert.equal(check.valid, false);
    assert.ok(check.errors.some((e) => e.includes('entryHash mismatch')));
  });

  it('rejects self-transfers and non-positive amounts', () => {
    const ledger = new TreasuryLedger();
    assert.throws(
      () =>
        ledger.recordEntry({
          debitAccount: 'treasury:hot',
          creditAccount: 'treasury:hot',
          amountEoc: 10,
          approvalId: 'appr_self',
        }),
      /distinct/
    );
    assert.throws(
      () =>
        ledger.recordEntry({
          debitAccount: 'treasury:cold',
          creditAccount: 'treasury:hot',
          amountEoc: 0,
          approvalId: 'appr_zero',
        }),
      /positive/
    );
  });
});

describe('ApprovalPolicyEngine', () => {
  it('rejects self-approval (dual-control separation)', () => {
    const policy = new ApprovalPolicyEngine();
    const now = Date.parse('2026-02-01T12:00:00.000Z');
    const prop = policy.createProposal({
      proposalId: 'prop_self',
      proposerId: 'alice',
      proposerRole: 'operator',
      sourceAccount: 'treasury:warm',
      destinationAccount: 'treasury:hot',
      amountEoc: 1_000,
      memo: 'Small float',
      now,
    });

    assert.throws(
      () =>
        policy.approveProposal({
          proposalId: prop.proposalId,
          approverId: 'alice',
          approverRole: 'sovereign',
          now: now + 1000,
        }),
      /Dual-control violation/
    );
  });

  it('enforces M-of-N distinct approver quorum, role rank, and expiry', () => {
    const policy = new ApprovalPolicyEngine();
    const now = Date.parse('2026-02-01T12:00:00.000Z');

    // 50,000 EOC -> tier2_commander (minRole: commander, requiredApprovals: 2)
    const prop = policy.createProposal({
      proposalId: 'prop_tier2',
      proposerId: 'op_1',
      proposerRole: 'operator',
      sourceAccount: 'treasury:cold',
      destinationAccount: 'treasury:warm',
      amountEoc: 50_000,
      memo: 'Warm replenishment',
      now,
    });

    // Operator cannot approve commander-tier proposal
    assert.throws(
      () =>
        policy.approveProposal({
          proposalId: prop.proposalId,
          approverId: 'op_2',
          approverRole: 'operator',
          now: now + 1000,
        }),
      /Insufficient authority/
    );

    // First valid commander approval (1 of 2)
    const r1 = policy.approveProposal({
      proposalId: prop.proposalId,
      approverId: 'cmd_1',
      approverRole: 'commander',
      now: now + 2000,
    });
    assert.equal(r1.status, 'PENDING');
    assert.equal(r1.receipt, null);

    // Duplicate approver rejected
    assert.throws(
      () =>
        policy.approveProposal({
          proposalId: prop.proposalId,
          approverId: 'cmd_1',
          approverRole: 'commander',
          now: now + 3000,
        }),
      /Duplicate approval/
    );

    // Second distinct commander/sovereign approval completes quorum (2 of 2)
    const r2 = policy.approveProposal({
      proposalId: prop.proposalId,
      approverId: 'sov_1',
      approverRole: 'sovereign',
      now: now + 4000,
    });
    assert.equal(r2.status, 'APPROVED');
    assert.ok(r2.receipt);
    assert.match(r2.receipt.approvalDigest, /^[0-9a-f]{64}$/);

    // Verify receipt valid before expiry and invalid after expiry
    assert.equal(policy.verifyReceipt(r2.receipt, { now: now + 5000 }).valid, true);
    const expiredCheck = policy.verifyReceipt(r2.receipt, { now: now + 3 * 60 * 60 * 1000 });
    assert.equal(expiredCheck.valid, false);
    assert.ok(expiredCheck.errors.some((e) => e.includes('expired')));
  });
});

describe('CustodyRegistry & TreasuryService end-to-end', () => {
  it('validates XRPL addresses and enforces allowlist and per-tier daily caps', () => {
    assert.equal(isValidXrplAddress(ADDR_COLD), true);
    assert.equal(isValidXrplAddress('0x1234567890abcdef'), false);

    const svc = new TreasuryService();
    svc.registerAccount({
      accountId: 'treasury:hot',
      tier: 'hot',
      xrplAddress: ADDR_HOT,
      allowlist: [ADDR_WARM],
      dailyCapEoc: 5_000,
    });
    svc.registerAccount({
      accountId: 'treasury:warm',
      tier: 'warm',
      xrplAddress: ADDR_WARM,
      allowlist: [ADDR_HOT],
    });
    svc.registerAccount({
      accountId: 'treasury:escrow',
      tier: 'escrow',
      xrplAddress: ADDR_ESCROW,
      allowlist: [],
    });

    const now = Date.parse('2026-03-01T10:00:00.000Z');

    // Allowlist violation: hot -> escrow (not allowlisted)
    const pBadDest = svc.proposeTransfer({
      proposerId: 'op_1',
      proposerRole: 'operator',
      sourceAccount: 'treasury:hot',
      destinationAccount: 'treasury:escrow',
      amountEoc: 1_000,
      now,
    });
    const { receipt: badDestReceipt } = svc.approveTransfer({
      proposalId: pBadDest.proposalId,
      approverId: 'op_2',
      approverRole: 'operator',
      now: now + 1000,
    });
    assert.throws(
      () => svc.executeApprovedTransfer({ receipt: badDestReceipt, now: now + 2000 }),
      /Allowlist violation/
    );

    // Daily cap violation: hot cap is 5,000 EOC; request 6,000 EOC
    const pOverCap = svc.proposeTransfer({
      proposerId: 'op_1',
      proposerRole: 'operator',
      sourceAccount: 'treasury:hot',
      destinationAccount: 'treasury:warm',
      amountEoc: 6_000,
      now,
    });
    const { receipt: overCapReceipt } = svc.approveTransfer({
      proposalId: pOverCap.proposalId,
      approverId: 'op_2',
      approverRole: 'operator',
      now: now + 1000,
    });
    assert.throws(
      () => svc.executeApprovedTransfer({ receipt: overCapReceipt, now: now + 2000 }),
      /Daily cap exceeded/
    );
  });

  it('executes full propose -> approve -> emit unsigned intent -> ledger commit flow', () => {
    const svc = new TreasuryService();
    svc.registerAccount({
      accountId: 'treasury:cold',
      tier: 'cold',
      xrplAddress: ADDR_COLD,
      allowlist: [ADDR_WARM],
    });
    svc.registerAccount({
      accountId: 'treasury:warm',
      tier: 'warm',
      xrplAddress: ADDR_WARM,
      allowlist: [ADDR_HOT],
    });

    const now = Date.parse('2026-04-01T08:00:00.000Z');

    // 1. Propose 100,000 EOC transfer (tier2_commander: 2 approvals required)
    const proposal = svc.proposeTransfer({
      proposalId: 'prop_e2e_1',
      proposerId: 'ops_lead',
      proposerRole: 'operator',
      sourceAccount: 'treasury:cold',
      destinationAccount: 'treasury:warm',
      amountEoc: 100_000,
      memo: 'Q2 liquidity replenishment',
      now,
    });

    // 2. Approve with 2 distinct commanders
    const step1 = svc.approveTransfer({
      proposalId: proposal.proposalId,
      approverId: 'commander_a',
      approverRole: 'commander',
      now: now + 10_000,
    });
    assert.equal(step1.status, 'PENDING');

    const step2 = svc.approveTransfer({
      proposalId: proposal.proposalId,
      approverId: 'commander_b',
      approverRole: 'commander',
      now: now + 20_000,
    });
    assert.equal(step2.status, 'APPROVED');
    assert.ok(step2.receipt);

    // 3. Emit unsigned XRPL Payment intent and commit to ledger
    const { intent, ledgerEntry } = svc.executeApprovedTransfer({
      receipt: step2.receipt,
      now: now + 30_000,
    });

    assert.equal(intent.unsigned, true);
    assert.equal(intent.tx.TransactionType, 'Payment');
    assert.equal(intent.tx.Account, ADDR_COLD);
    assert.equal(intent.tx.Destination, ADDR_WARM);
    assert.deepEqual(intent.tx.Amount, {
      currency: EOC_CURRENCY,
      issuer: EOC_ISSUER,
      value: '100000',
    });
    assert.equal('TxnSignature' in intent.tx, false);
    assert.equal('SigningPubKey' in intent.tx, false);

    assert.equal(ledgerEntry.seq, 1);
    assert.equal(ledgerEntry.approvalId, step2.receipt.approvalId);
    assert.equal(svc.getBalance('treasury:cold'), -100_000);
    assert.equal(svc.getBalance('treasury:warm'), 100_000);
    assert.equal(svc.verifyLedger().valid, true);

    // 4. Replay of the same approval receipt is rejected
    assert.throws(
      () => svc.executeApprovedTransfer({ receipt: step2.receipt, now: now + 40_000 }),
      /already been executed/
    );
  });
});
