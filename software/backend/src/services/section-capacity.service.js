import { Prisma } from '../generated/prisma/client.ts';
import { weightCapacityMilligrams } from './weight-reading.service.js';

const Decimal = Prisma.Decimal.clone({ precision: 70 });

export function afterWeightBoundary(section, reading) {
  const cutoff = section.weightEvidenceAfter;
  return !cutoff || (reading.measuredAt > cutoff && reading.receivedAt > cutoff);
}

export async function sectionCapacity(transaction, section) {
  const { _sum } = await transaction.bookCopy.aggregate({
    where: { sectionId: section.sectionId, status: { in: ['available', 'awaiting_borrower_name', 'borrowed'] } },
    _sum: { registeredWeight: true },
  });
  const reserved = new Decimal(_sum.registeredWeight?.toFixed() ?? '0');
  const limit = weightCapacityMilligrams(section);
  const maximum = limit === null ? null : new Decimal(limit.toString()).div(1000);
  return { reserved, maximum, view: {
    maxWeightGrams: section.maxWeightGrams?.toFixed() ?? null,
    effectiveMaxWeightGrams: maximum?.toFixed() ?? null,
    source: section.maxWeightGrams ? 'configured' : maximum ? 'legacy_fallback' : 'unconfigured',
    reservedWeightGrams: reserved.toFixed(),
    remainingWeightGrams: maximum ? Decimal.max(0, maximum.minus(reserved)).toFixed() : null,
    currentMeasuredWeightGrams: section.currentWeightGrams?.toFixed() ?? null,
    weightMeasuredAt: section.weightMeasuredAt ?? null,
  } };
}

export function capacityConflict(sectionId, capacity, added = null) {
  const projected = added === null ? null : capacity.reserved.plus(added);
  if (capacity.maximum === null) return { outcome: 'busy' };
  if (projected ? projected.lte(capacity.maximum) : capacity.reserved.lt(capacity.maximum)) return null;
  return { outcome: 'capacity', details: {
    sectionId, maxWeightGrams: capacity.maximum.toFixed(), reservedGrams: capacity.reserved.toFixed(),
    attemptedAdditionalGrams: added === null ? null : new Decimal(added).toFixed(),
    projectedReservedGrams: projected?.toFixed() ?? null,
  } };
}
