import { createHash, randomUUID } from 'node:crypto';
import { EOC_CURRENCY, EOC_ISSUER, fromMicroEoc, toMicroEoc } from './ledger.mjs';

export const AUTHORITY_ROLES = Object.freeze({
  operator: 1,
  commander: 2,
  sovereign: 3,
});

export const DEFAULT_POLICY_TIERS = Object.freeze([
  Object.freeze({
    tier: 'tier1_operator',
    maxAmountEoc: 10_000,
    minRole: 'operator',
    requiredApprovals: 1,
    expiryMs: 60 * 60 * 1000,
  }),
  Object.freeze({
    tier: 'tier2_commander',
    maxAmountEoc: 250_000,
    minRole: 'commander',
    requiredApprovals: 2,
    expiryMs: 2 * 60 * 60 * 1000,
  }),
  Object.freeze({
    tier: 'tier3_sovereign',
    maxAmountEoc: Infinity,
    minRole: 'sovereign',
    requiredApprovals: 3,
    expiryMs: 4 * 60 * 60 * 1000,
  }),
]);

function assertValidRole(role, label = 'role') {
  if (!(role in AUTHORITY_ROLES)) {
    throw new Error(`Invalid ${label}: "${role}". Expected one of: ${Object.keys(AUTHORITY_ROLES).join(', ')}`);
  }
}

export function computeProposalDigest(proposal) {
  const canonical = JSON.stringify({
    proposalId: proposal.proposalId,
    proposerId: proposal.proposerId,
    proposerRole: proposal.proposerRole,
    sourceAccount: proposal.sourceAccount,
    destinationAccount: proposal.destinationAccount,
    amountEoc: proposal.amountEoc,
    currency: EOC_CURRENCY,
    issuer: EOC_ISSUER,
    memo: proposal.memo,
    createdAt: proposal.createdAt,
    expiresAt: proposal.expiresAt,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function computeApprovalDigest(proposalDigest, approvers) {
  const sortedApprovers = [...approvers]
    .sort((a, b) => a.approverId.localeCompare(b.approverId))
    .map(({ approverId, approverRole, approvedAt }) => ({
      approverId,
      approverRole,
      approvedAt,
    }));

  const canonical = JSON.stringify({
    proposalDigest,
    approvers: sortedApprovers,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Deterministic multi-tier Approval Policy Engine.
 * Enforces authority levels, amount thresholds, M-of-N distinct approver quorum,
 * expiry, and dual-control separation (proposer cannot self-approve).
 */
export class ApprovalPolicyEngine {
  #tiers;
  #proposals = new Map();

  constructor({ tiers = DEFAULT_POLICY_TIERS } = {}) {
    if (!Array.isArray(tiers) || tiers.length === 0) {
      throw new Error('tiers must be a non-empty array');
    }
    this.#tiers = [...tiers]
      .sort((a, b) => a.maxAmountEoc - b.maxAmountEoc)
      .map((t) => {
        assertValidRole(t.minRole, 'minRole');
        if (!Number.isInteger(t.requiredApprovals) || t.requiredApprovals < 1) {
          throw new Error(`Invalid requiredApprovals for tier ${t.tier}`);
        }
        return Object.freeze({ ...t });
      });
  }

  evaluateRequirement(amountEoc) {
    const normalized = fromMicroEoc(toMicroEoc(amountEoc));
    for (const tier of this.#tiers) {
      if (normalized <= tier.maxAmountEoc) {
        return tier;
      }
    }
    return this.#tiers[this.#tiers.length - 1];
  }

  createProposal({
    proposalId = `prop_${randomUUID()}`,
    proposerId,
    proposerRole,
    sourceAccount,
    destinationAccount,
    amountEoc,
    memo = '',
    now = Date.now(),
  }) {
    if (typeof proposerId !== 'string' || proposerId.trim() === '') {
      throw new Error('proposerId must be a non-empty string');
    }
    assertValidRole(proposerRole, 'proposerRole');
    if (typeof sourceAccount !== 'string' || sourceAccount.trim() === '') {
      throw new Error('sourceAccount must be a non-empty string');
    }
    if (typeof destinationAccount !== 'string' || destinationAccount.trim() === '') {
      throw new Error('destinationAccount must be a non-empty string');
    }
    if (sourceAccount === destinationAccount) {
      throw new Error('sourceAccount and destinationAccount must be distinct');
    }
    if (this.#proposals.has(proposalId)) {
      throw new Error(`Proposal "${proposalId}" already exists`);
    }

    const normalizedAmount = fromMicroEoc(toMicroEoc(amountEoc));
    const policy = this.evaluateRequirement(normalizedAmount);
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + policy.expiryMs).toISOString();

    const base = {
      proposalId,
      proposerId,
      proposerRole,
      sourceAccount,
      destinationAccount,
      amountEoc: normalizedAmount,
      currency: EOC_CURRENCY,
      issuer: EOC_ISSUER,
      memo: String(memo),
      createdAt,
      expiresAt,
      policy,
    };

    const proposalDigest = computeProposalDigest(base);
    const proposal = {
      ...base,
      proposalDigest,
      status: 'PENDING',
      approvals: [],
      receipt: null,
    };

    this.#proposals.set(proposalId, proposal);
    return { ...proposal, approvals: [...proposal.approvals] };
  }

  approveProposal({ proposalId, approverId, approverRole, now = Date.now() }) {
    const proposal = this.#proposals.get(proposalId);
    if (!proposal) {
      throw new Error(`Proposal "${proposalId}" not found`);
    }
    if (proposal.status === 'APPROVED') {
      throw new Error(`Proposal "${proposalId}" is already approved`);
    }
    if (proposal.status === 'EXPIRED' || now > Date.parse(proposal.expiresAt)) {
      proposal.status = 'EXPIRED';
      throw new Error(`Proposal "${proposalId}" has expired`);
    }
    if (typeof approverId !== 'string' || approverId.trim() === '') {
      throw new Error('approverId must be a non-empty string');
    }
    assertValidRole(approverRole, 'approverRole');

    // Dual-control separation: proposer cannot self-approve
    if (approverId === proposal.proposerId) {
      throw new Error(`Dual-control violation: proposer "${proposerIdOr(proposal.proposerId)}" cannot self-approve`);
    }

    // Distinct approver quorum
    if (proposal.approvals.some((a) => a.approverId === approverId)) {
      throw new Error(`Duplicate approval: "${approverId}" has already approved proposal "${proposalId}"`);
    }

    // Authority level check
    if (AUTHORITY_ROLES[approverRole] < AUTHORITY_ROLES[proposal.policy.minRole]) {
      throw new Error(
        `Insufficient authority: role "${approverRole}" cannot approve ${proposal.policy.tier} (requires "${proposal.policy.minRole}" or higher)`
      );
    }

    const approvedAt = new Date(now).toISOString();
    proposal.approvals.push(Object.freeze({ approverId, approverRole, approvedAt }));

    if (proposal.approvals.length >= proposal.policy.requiredApprovals) {
      proposal.status = 'APPROVED';
      const approvalDigest = computeApprovalDigest(proposal.proposalDigest, proposal.approvals);
      proposal.receipt = Object.freeze({
        approvalId: `appr_${approvalDigest.slice(0, 16)}`,
        proposalId: proposal.proposalId,
        proposerId: proposal.proposerId,
        proposerRole: proposal.proposerRole,
        sourceAccount: proposal.sourceAccount,
        destinationAccount: proposal.destinationAccount,
        amountEoc: proposal.amountEoc,
        currency: EOC_CURRENCY,
        issuer: EOC_ISSUER,
        memo: proposal.memo,
        createdAt: proposal.createdAt,
        expiresAt: proposal.expiresAt,
        approvedAt,
        policy: proposal.policy,
        approvers: Object.freeze([...proposal.approvals]),
        proposalDigest: proposal.proposalDigest,
        approvalDigest,
      });
    }

    return {
      status: proposal.status,
      approvalsCount: proposal.approvals.length,
      requiredApprovals: proposal.policy.requiredApprovals,
      receipt: proposal.receipt,
    };
  }

  getProposal(proposalId) {
    const proposal = this.#proposals.get(proposalId);
    if (!proposal) return null;
    return { ...proposal, approvals: [...proposal.approvals] };
  }

  verifyReceipt(receipt, { now = Date.now() } = {}) {
    const errors = [];
    if (!receipt || typeof receipt !== 'object') {
      return { valid: false, errors: ['Receipt must be an object'] };
    }

    if (receipt.currency !== EOC_CURRENCY || receipt.issuer !== EOC_ISSUER) {
      errors.push('Receipt has invalid EOC asset metadata');
    }

    let policy;
    try {
      policy = this.evaluateRequirement(receipt.amountEoc);
    } catch (err) {
      errors.push(`Invalid amountEoc: ${err.message}`);
      return { valid: false, errors };
    }

    if (now > Date.parse(receipt.expiresAt)) {
      errors.push('Approval receipt has expired');
    }

    const expectedProposalDigest = computeProposalDigest(receipt);
    if (receipt.proposalDigest !== expectedProposalDigest) {
      errors.push('proposalDigest mismatch');
    }

    const approvers = Array.isArray(receipt.approvers) ? receipt.approvers : [];
    const seen = new Set();
    for (const a of approvers) {
      if (a.approverId === receipt.proposerId) {
        errors.push(`Dual-control violation in receipt: proposer "${a.approverId}" self-approved`);
      }
      if (seen.has(a.approverId)) {
        errors.push(`Duplicate approver "${a.approverId}" in receipt`);
      }
      seen.add(a.approverId);
      if (!(a.approverRole in AUTHORITY_ROLES) || AUTHORITY_ROLES[a.approverRole] < AUTHORITY_ROLES[policy.minRole]) {
        errors.push(`Approver "${a.approverId}" role "${a.approverRole}" below required "${policy.minRole}"`);
      }
    }

    if (seen.size < policy.requiredApprovals) {
      errors.push(`Quorum not met: ${seen.size} of ${policy.requiredApprovals} required approvals`);
    }

    const expectedApprovalDigest = computeApprovalDigest(expectedProposalDigest, approvers);
    if (receipt.approvalDigest !== expectedApprovalDigest) {
      errors.push('approvalDigest mismatch');
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }
}

function proposerIdOr(id) {
  return id || 'unknown';
}
