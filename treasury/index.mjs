import { TreasuryLedger } from './ledger.mjs';
import { ApprovalPolicyEngine } from './approval_policy.mjs';
import { CustodyRegistry } from './custody.mjs';

export * from './ledger.mjs';
export * from './approval_policy.mjs';
export * from './custody.mjs';

/**
 * Facade wiring together the EOC TreasuryLedger, ApprovalPolicyEngine,
 * and CustodyRegistry for end-to-end propose -> approve -> emit unsigned intent -> commit.
 */
export class TreasuryService {
  constructor({ ledger, policyEngine, custody } = {}) {
    this.ledger = ledger ?? new TreasuryLedger();
    this.policyEngine = policyEngine ?? new ApprovalPolicyEngine();
    this.custody = custody ?? new CustodyRegistry();
  }

  registerAccount(accountConfig) {
    return this.custody.registerAccount(accountConfig);
  }

  addAllowlistAddress(accountId, xrplAddress) {
    return this.custody.addAllowlistAddress(accountId, xrplAddress);
  }

  proposeTransfer(proposalParams) {
    return this.policyEngine.createProposal(proposalParams);
  }

  approveTransfer(approvalParams) {
    return this.policyEngine.approveProposal(approvalParams);
  }

  executeApprovedTransfer({ receipt, now = Date.now() }) {
    return this.custody.createUnsignedTransferIntent({
      receipt,
      policyEngine: this.policyEngine,
      ledger: this.ledger,
      now,
    });
  }

  getBalance(accountId) {
    return this.ledger.getBalance(accountId);
  }

  getBalances() {
    return this.ledger.getBalances();
  }

  verifyLedger() {
    return this.ledger.verifyChain();
  }

  getEntries() {
    return this.ledger.getEntries();
  }
}
