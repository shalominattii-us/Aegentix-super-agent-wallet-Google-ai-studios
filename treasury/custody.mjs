import { randomUUID } from 'node:crypto';
import { EOC_CURRENCY, EOC_ISSUER, fromMicroEoc, toMicroEoc } from './ledger.mjs';

export const CUSTODY_TIERS = Object.freeze(['hot', 'warm', 'cold', 'escrow']);

export const DEFAULT_TIER_DAILY_CAPS_EOC = Object.freeze({
  hot: 50_000,
  warm: 500_000,
  cold: 5_000_000,
  escrow: 2_000_000,
});

const XRPL_CLASSIC_ADDRESS_RE = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;

export function isValidXrplAddress(address) {
  return typeof address === 'string' && XRPL_CLASSIC_ADDRESS_RE.test(address);
}

function utcDayKey(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Segregated Custody Registry.
 * Enforces custody tiers (hot/warm/cold/escrow), XRPL address validation,
 * per-tier daily transfer caps, allowlist enforcement, and unsigned XRPL
 * transfer intent generation gated by a valid ApprovalReceipt.
 *
 * No private keys or live signing exist in this module.
 */
export class CustodyRegistry {
  #accounts = new Map();
  #dailyUsageMicro = new Map(); // key: `${accountId}:${YYYY-MM-DD}` -> BigInt
  #executedApprovals = new Set();
  #tierCaps;

  constructor({ tierDailyCapsEoc = DEFAULT_TIER_DAILY_CAPS_EOC } = {}) {
    this.#tierCaps = { ...DEFAULT_TIER_DAILY_CAPS_EOC, ...tierDailyCapsEoc };
  }

  registerAccount({ accountId, tier, xrplAddress, allowlist = [], dailyCapEoc }) {
    if (typeof accountId !== 'string' || accountId.trim() === '') {
      throw new Error('accountId must be a non-empty string');
    }
    if (this.#accounts.has(accountId)) {
      throw new Error(`Custody account "${accountId}" is already registered`);
    }
    if (!CUSTODY_TIERS.includes(tier)) {
      throw new Error(`Invalid custody tier "${tier}". Expected one of: ${CUSTODY_TIERS.join(', ')}`);
    }
    if (!isValidXrplAddress(xrplAddress)) {
      throw new Error(`Invalid XRPL address: "${xrplAddress}"`);
    }

    const allowlistSet = new Set();
    for (const addr of allowlist) {
      if (!isValidXrplAddress(addr)) {
        throw new Error(`Invalid allowlist XRPL address: "${addr}"`);
      }
      allowlistSet.add(addr);
    }

    const cap = dailyCapEoc ?? this.#tierCaps[tier];
    const capMicro = toMicroEoc(cap);

    const record = {
      accountId,
      tier,
      xrplAddress,
      allowlist: allowlistSet,
      dailyCapEoc: fromMicroEoc(capMicro),
      dailyCapMicro: capMicro,
    };

    this.#accounts.set(accountId, record);
    return this.getAccount(accountId);
  }

  addAllowlistAddress(accountId, xrplAddress) {
    const account = this.#accounts.get(accountId);
    if (!account) {
      throw new Error(`Custody account "${accountId}" not found`);
    }
    if (!isValidXrplAddress(xrplAddress)) {
      throw new Error(`Invalid allowlist XRPL address: "${xrplAddress}"`);
    }
    account.allowlist.add(xrplAddress);
    return this.getAccount(accountId);
  }

  getAccount(accountId) {
    const account = this.#accounts.get(accountId);
    if (!account) return null;
    return Object.freeze({
      accountId: account.accountId,
      tier: account.tier,
      xrplAddress: account.xrplAddress,
      allowlist: Object.freeze([...account.allowlist]),
      dailyCapEoc: account.dailyCapEoc,
    });
  }

  getDailyUsage(accountId, now = Date.now()) {
    const key = `${accountId}:${utcDayKey(now)}`;
    return fromMicroEoc(this.#dailyUsageMicro.get(key) ?? 0n);
  }

  createUnsignedTransferIntent({ receipt, policyEngine, ledger, now = Date.now() }) {
    if (!policyEngine || typeof policyEngine.verifyReceipt !== 'function') {
      throw new Error('A valid ApprovalPolicyEngine instance is required');
    }
    if (!ledger || typeof ledger.recordEntry !== 'function') {
      throw new Error('A valid TreasuryLedger instance is required');
    }

    const verification = policyEngine.verifyReceipt(receipt, { now });
    if (!verification.valid) {
      throw new Error(`Invalid approval receipt: ${verification.errors.join('; ')}`);
    }

    if (this.#executedApprovals.has(receipt.approvalId)) {
      throw new Error(`Approval receipt "${receipt.approvalId}" has already been executed`);
    }

    const source = this.#accounts.get(receipt.sourceAccount);
    if (!source) {
      throw new Error(`Source custody account "${receipt.sourceAccount}" is not registered`);
    }
    const destination = this.#accounts.get(receipt.destinationAccount);
    if (!destination) {
      throw new Error(`Destination custody account "${receipt.destinationAccount}" is not registered`);
    }

    if (!source.allowlist.has(destination.xrplAddress)) {
      throw new Error(
        `Allowlist violation: destination "${destination.xrplAddress}" is not allowlisted for source "${source.accountId}"`
      );
    }

    const amountMicro = toMicroEoc(receipt.amountEoc);
    const dayKey = `${source.accountId}:${utcDayKey(now)}`;
    const usedMicro = this.#dailyUsageMicro.get(dayKey) ?? 0n;
    if (usedMicro + amountMicro > source.dailyCapMicro) {
      throw new Error(
        `Daily cap exceeded for ${source.tier} account "${source.accountId}": ` +
        `used ${fromMicroEoc(usedMicro)} + requested ${receipt.amountEoc} > cap ${source.dailyCapEoc} EOC`
      );
    }

    const createdAt = new Date(now).toISOString();
    const intent = Object.freeze({
      intentId: `intent_${randomUUID()}`,
      approvalId: receipt.approvalId,
      approvalDigest: receipt.approvalDigest,
      unsigned: true,
      network: 'XRPL',
      sourceAccount: source.accountId,
      destinationAccount: destination.accountId,
      sourceTier: source.tier,
      destinationTier: destination.tier,
      createdAt,
      tx: Object.freeze({
        TransactionType: 'Payment',
        Account: source.xrplAddress,
        Destination: destination.xrplAddress,
        Amount: Object.freeze({
          currency: EOC_CURRENCY,
          issuer: EOC_ISSUER,
          value: String(receipt.amountEoc),
        }),
      }),
    });

    const ledgerEntry = ledger.recordEntry({
      debitAccount: source.accountId,
      creditAccount: destination.accountId,
      amountEoc: receipt.amountEoc,
      memo: receipt.memo,
      approvalId: receipt.approvalId,
      timestamp: createdAt,
    });

    this.#dailyUsageMicro.set(dayKey, usedMicro + amountMicro);
    this.#executedApprovals.add(receipt.approvalId);

    return { intent, ledgerEntry };
  }
}
