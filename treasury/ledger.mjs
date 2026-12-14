import { createHash } from 'node:crypto';

export const EOC_CURRENCY = 'EOC';
export const EOC_ISSUER = 'rB2fKokBsnHCoFWLqZ89dqp2VCbVkKoY2k';
export const GENESIS_HASH = '0'.repeat(64);

const MICRO_SCALE = 1_000_000n;

/**
 * Convert a positive EOC amount (number or numeric string, max 6 decimal places)
 * into exact BigInt micro-EOC units.
 */
export function toMicroEoc(amountEoc) {
  if (typeof amountEoc === 'number') {
    if (!Number.isFinite(amountEoc) || amountEoc <= 0) {
      throw new Error('amountEoc must be a positive finite number');
    }
    amountEoc = amountEoc.toFixed(6);
  } else if (typeof amountEoc === 'string') {
    if (!/^\d+(\.\d{1,6})?$/.test(amountEoc.trim())) {
      throw new Error('amountEoc string must be a positive decimal with up to 6 decimal places');
    }
    amountEoc = amountEoc.trim();
  } else {
    throw new Error('amountEoc must be a positive number or decimal string');
  }

  const [wholePart, fracPart = ''] = amountEoc.split('.');
  const paddedFrac = fracPart.padEnd(6, '0').slice(0, 6);
  const micro = BigInt(wholePart) * MICRO_SCALE + BigInt(paddedFrac);
  if (micro <= 0n) {
    throw new Error('amountEoc must be greater than zero');
  }
  return micro;
}

/**
 * Convert BigInt micro-EOC units back to a canonical number.
 */
export function fromMicroEoc(micro) {
  const negative = micro < 0n;
  const abs = negative ? -micro : micro;
  const whole = abs / MICRO_SCALE;
  const frac = (abs % MICRO_SCALE).toString().padStart(6, '0').replace(/0+$/, '');
  const str = `${negative ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
  return Number(str);
}

/**
 * Compute deterministic SHA-256 hash over a ledger entry's canonical fields.
 */
export function computeEntryHash(entry) {
  const canonical = JSON.stringify({
    seq: entry.seq,
    timestamp: entry.timestamp,
    debitAccount: entry.debitAccount,
    creditAccount: entry.creditAccount,
    amountEoc: entry.amountEoc,
    currency: entry.currency,
    issuer: entry.issuer,
    memo: entry.memo,
    approvalId: entry.approvalId,
    prevHash: entry.prevHash,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Append-only, double-entry EOC Treasury Ledger with SHA-256 hash chaining.
 *
 * Accounting convention:
 * - debitAccount sends EOC  (-amountEoc)
 * - creditAccount receives EOC (+amountEoc)
 * - Sum of all account balances across the ledger is always 0.
 */
export class TreasuryLedger {
  #entries = [];

  recordEntry({
    debitAccount,
    creditAccount,
    amountEoc,
    memo = '',
    approvalId,
    timestamp = new Date().toISOString(),
  }) {
    if (typeof debitAccount !== 'string' || debitAccount.trim() === '') {
      throw new Error('debitAccount must be a non-empty string');
    }
    if (typeof creditAccount !== 'string' || creditAccount.trim() === '') {
      throw new Error('creditAccount must be a non-empty string');
    }
    if (debitAccount === creditAccount) {
      throw new Error('debitAccount and creditAccount must be distinct');
    }
    if (typeof approvalId !== 'string' || approvalId.trim() === '') {
      throw new Error('approvalId must be a non-empty string');
    }

    const micro = toMicroEoc(amountEoc);
    const normalizedAmount = fromMicroEoc(micro);
    const seq = this.#entries.length + 1;
    const prevHash = this.#entries.length === 0
      ? GENESIS_HASH
      : this.#entries[this.#entries.length - 1].entryHash;

    const payload = {
      seq,
      timestamp,
      debitAccount,
      creditAccount,
      amountEoc: normalizedAmount,
      currency: EOC_CURRENCY,
      issuer: EOC_ISSUER,
      memo: String(memo),
      approvalId,
      prevHash,
    };

    const entryHash = computeEntryHash(payload);
    const entry = Object.freeze({ ...payload, entryHash });
    this.#entries.push(entry);
    return entry;
  }

  getEntries() {
    return [...this.#entries];
  }

  getHeadHash() {
    return this.#entries.length === 0
      ? GENESIS_HASH
      : this.#entries[this.#entries.length - 1].entryHash;
  }

  getBalances() {
    const microBalances = new Map();
    for (const entry of this.#entries) {
      const micro = toMicroEoc(entry.amountEoc);
      microBalances.set(entry.debitAccount, (microBalances.get(entry.debitAccount) ?? 0n) - micro);
      microBalances.set(entry.creditAccount, (microBalances.get(entry.creditAccount) ?? 0n) + micro);
    }

    const result = {};
    for (const [account, micro] of microBalances.entries()) {
      result[account] = fromMicroEoc(micro);
    }
    return result;
  }

  getBalance(account) {
    const balances = this.getBalances();
    return balances[account] ?? 0;
  }

  verifyChain(entries = this.#entries) {
    const errors = [];
    let expectedPrevHash = GENESIS_HASH;
    const microBalances = new Map();

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const expectedSeq = i + 1;

      if (entry.seq !== expectedSeq) {
        errors.push(`Entry at index ${i} has seq ${entry.seq}, expected ${expectedSeq}`);
      }
      if (entry.prevHash !== expectedPrevHash) {
        errors.push(`Entry seq ${entry.seq} prevHash mismatch`);
      }
      if (entry.currency !== EOC_CURRENCY || entry.issuer !== EOC_ISSUER) {
        errors.push(`Entry seq ${entry.seq} has invalid asset metadata`);
      }

      const recomputedHash = computeEntryHash(entry);
      if (entry.entryHash !== recomputedHash) {
        errors.push(`Entry seq ${entry.seq} entryHash mismatch (tampering detected)`);
      }

      try {
        const micro = toMicroEoc(entry.amountEoc);
        microBalances.set(entry.debitAccount, (microBalances.get(entry.debitAccount) ?? 0n) - micro);
        microBalances.set(entry.creditAccount, (microBalances.get(entry.creditAccount) ?? 0n) + micro);
      } catch (err) {
        errors.push(`Entry seq ${entry.seq} has invalid amountEoc: ${err.message}`);
      }

      expectedPrevHash = entry.entryHash;
    }

    let netMicro = 0n;
    for (const micro of microBalances.values()) {
      netMicro += micro;
    }
    if (netMicro !== 0n) {
      errors.push(`Double-entry invariant violated: net balance is ${fromMicroEoc(netMicro)} EOC`);
    }

    return {
      valid: errors.length === 0,
      entriesChecked: entries.length,
      headHash: entries.length === 0 ? GENESIS_HASH : entries[entries.length - 1].entryHash,
      errors,
    };
  }
}
