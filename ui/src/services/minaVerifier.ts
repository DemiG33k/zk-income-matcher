import type { OnChainVerificationEvent } from '../../../src/proofWorkerTypes.js';

export interface VerificationReceipt {
  listingId: string;
  tenantPublicKey: string;
  zkAppAddress: string;
  rentThresholdPence: string;
  minTimestampMs: string;
  oracleVersion: string;
  transactionHash: string;
  blockHeight: string;
}

const POUNDS_RE = /^(\d+)(?:\.(\d{1,2}))?$/;
const UNSIGNED_INT_RE = /^\d+$/;
const MS_PER_DAY = 86_400_000n;
const MAX_FUTURE_SKEW_MS = 5n * 60n * 1000n;

export function poundsToPenceString(raw: string): string {
  const trimmed = raw.trim();
  const match = POUNDS_RE.exec(trimmed);
  if (!match) {
    throw new Error(
      'Monthly rent must be a positive GBP amount with up to 2 decimal places.'
    );
  }
  const pounds = BigInt(match[1]);
  const pence = (match[2] ?? '').padEnd(2, '0');
  const total = pounds * 100n + BigInt(pence);
  if (total <= 0n) {
    throw new Error('Monthly rent must be greater than zero.');
  }
  return total.toString();
}

export function formatPenceAsPounds(raw: string): string {
  if (!UNSIGNED_INT_RE.test(raw)) return raw;
  const total = BigInt(raw);
  const pounds = total / 100n;
  const pence = (total % 100n).toString().padStart(2, '0');
  return `£${pounds.toLocaleString('en-GB')}.${pence}`;
}

export function filterVerifiedEvents(
  events: OnChainVerificationEvent[],
  criteria: {
    listingId: string;
    expectedRentPence: string;
    maxAgeDays: number;
    minOracleVersion: string;
    zkAppAddress: string;
    tenantPublicKey?: string;
    nowMs?: bigint;
  }
): VerificationReceipt | null {
  const listingId = criteria.listingId.trim();
  if (!UNSIGNED_INT_RE.test(listingId)) return null;
  if (!UNSIGNED_INT_RE.test(criteria.expectedRentPence)) return null;
  if (!UNSIGNED_INT_RE.test(criteria.minOracleVersion)) return null;

  const expectedRent = BigInt(criteria.expectedRentPence);
  const minOracleVersion = BigInt(criteria.minOracleVersion);
  const nowMs = criteria.nowMs ?? BigInt(Date.now());
  const cutoffMs =
    nowMs - BigInt(Math.max(1, Math.floor(criteria.maxAgeDays))) * MS_PER_DAY;
  const tenantFilter = criteria.tenantPublicKey?.trim() || '';

  const matching = events
    .filter((ev) => {
      if (ev.listingId !== listingId) return false;
      if (tenantFilter && ev.tenantPublicKey !== tenantFilter) return false;
      if (
        !UNSIGNED_INT_RE.test(ev.rentThreshold) ||
        !UNSIGNED_INT_RE.test(ev.minTimestamp) ||
        !UNSIGNED_INT_RE.test(ev.oracleVersion)
      ) {
        return false;
      }
      if (BigInt(ev.rentThreshold) < expectedRent) return false;
      if (BigInt(ev.oracleVersion) < minOracleVersion) return false;
      const minTs = BigInt(ev.minTimestamp);
      if (minTs < cutoffMs || minTs > nowMs + MAX_FUTURE_SKEW_MS) return false;
      return true;
    })
    .sort((a, b) => {
      const tsDiff = BigInt(b.minTimestamp) - BigInt(a.minTimestamp);
      if (tsDiff !== 0n) return tsDiff > 0n ? 1 : -1;
      const blkA = UNSIGNED_INT_RE.test(a.blockHeight)
        ? BigInt(a.blockHeight)
        : 0n;
      const blkB = UNSIGNED_INT_RE.test(b.blockHeight)
        ? BigInt(b.blockHeight)
        : 0n;
      return blkB > blkA ? 1 : blkB < blkA ? -1 : 0;
    });

  const best = matching[0];
  if (!best) return null;

  return {
    listingId: best.listingId,
    tenantPublicKey: best.tenantPublicKey,
    zkAppAddress: criteria.zkAppAddress,
    rentThresholdPence: best.rentThreshold,
    minTimestampMs: best.minTimestamp,
    oracleVersion: best.oracleVersion,
    transactionHash: best.transactionHash,
    blockHeight: best.blockHeight,
  };
}
