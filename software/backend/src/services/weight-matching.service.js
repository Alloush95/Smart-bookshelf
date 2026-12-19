import { Prisma } from '../generated/prisma/client.ts';
import { classifyAmbiguousRemovalReading, classifyAmbiguousReturnReading, classifyQueuedWeightReading } from './weight-detection.service.js';

// Each DECIMAL(65,30) input has up to 65 significant digits; sums need extra headroom.
const ExactDecimal = Prisma.Decimal.clone({ precision: 70 });
const toleranceLiteral = /^(0|[1-9]\d{0,8})(\.\d{1,3})?$/;
export const matchingLimits = Object.freeze({ candidates: 24, states: 100_000, combinations: 64 });

function toleranceValue(literal) {
  return typeof literal === 'string' && toleranceLiteral.test(literal) ? new ExactDecimal(literal) : null;
}

function incomplete(reason, combinations = []) {
  return { outcome: 'search_limit_exceeded', searchComplete: false, reason, combinations };
}

export function searchWeightCombinations(candidates, targetWeightGrams, matchingToleranceGrams, limits = matchingLimits) {
  const tolerance = toleranceValue(matchingToleranceGrams);
  if (!tolerance) return { outcome: 'blocked', reason: 'MATCH_TOLERANCE_INVALID' };
  if (candidates.length > limits.candidates) return incomplete('CANDIDATE_LIMIT');

  const target = new ExactDecimal(targetWeightGrams);
  const lower = target.minus(tolerance);
  const upper = target.plus(tolerance);
  const ordered = candidates.map(({ copyId, weightGrams }) => ({
    copyId, weight: new ExactDecimal(weightGrams.toString()),
  })).sort((a, b) => a.copyId < b.copyId ? -1 : a.copyId > b.copyId ? 1 : 0);
  if (ordered.some(({ weight }, index) => !weight.isFinite() || !weight.gt(0) ||
      ordered[index - 1]?.copyId === ordered[index].copyId)) {
    return { outcome: 'blocked', reason: 'CANDIDATE_INVALID' };
  }

  const zero = new ExactDecimal(0);
  const suffix = Array(ordered.length + 1);
  suffix[ordered.length] = zero;
  for (let index = ordered.length - 1; index >= 0; index--) {
    suffix[index] = ordered[index].weight.plus(suffix[index + 1]);
  }

  const combinations = [];
  const selected = [];
  let explored = 0;
  function visit(start, total) {
    if (explored >= limits.states) return 'STATE_LIMIT';
    explored++;
    if (selected.length > 0 && total.gte(lower)) {
      if (combinations.length >= limits.combinations) return 'COMBINATION_LIMIT';
      combinations.push({
        copyIds: [...selected],
        totalWeightGrams: total.toFixed(),
        differenceGrams: total.minus(target).abs().toFixed(),
      });
    }
    if (total.plus(suffix[start]).lt(lower)) return null;

    for (let index = start; index < ordered.length; index++) {
      const { copyId, weight } = ordered[index];
      const next = total.plus(weight);
      if (next.gt(upper)) continue;
      selected.push(copyId);
      const limit = visit(index + 1, next);
      selected.pop();
      if (limit) return limit;
    }
    return null;
  }

  const limit = visit(0, zero);
  if (limit) return incomplete(limit, combinations);
  const outcome = combinations.length === 0 ? 'unmatched'
    : combinations.length === 1 ? 'unique' : 'ambiguous';
  return { outcome, searchComplete: true, combinations };
}

async function loadCandidates(transaction, sectionId, direction, upperWeight) {
  // The open-loan partial unique index makes this at most one row per copy.
  return transaction.$queryRaw`
    WITH candidates AS (
      SELECT copy.copy_id AS "copyId", copy.section_id AS "sectionId",
             copy.weight_g AS "weightGrams", copy.status,
             CASE WHEN copy.status IN ('available', 'archived') THEN loan.borrowing_id IS NULL
                  ELSE loan.borrowing_id IS NOT NULL
                    AND loan.lifecycle_status::text = copy.status::text
                    AND removal.section_id = copy.section_id
                    AND removal.direction = 'removal' AND removal.resolution_status = 'resolved'
                    AND (${direction} <> 'return' OR EXISTS (
                      SELECT 1 FROM weight_event_copies
                      WHERE weight_event_id = removal.weight_event_id AND copy_id = copy.copy_id
                    ))
             END AS consistent
      FROM book_copies AS copy
      LEFT JOIN borrowings AS loan ON loan.copy_id = copy.copy_id AND loan.returned_at IS NULL
        AND loan.lifecycle_status IN ('borrowed', 'awaiting_borrower_name')
      LEFT JOIN weight_events AS removal ON removal.weight_event_id = loan.removal_event_id
      WHERE (${direction} = 'removal' AND copy.section_id = ${sectionId}::uuid
             AND (copy.status <> 'archived' OR loan.borrowing_id IS NOT NULL))
         OR (${direction} = 'return'
             AND (copy.status IN ('borrowed', 'awaiting_borrower_name') OR loan.borrowing_id IS NOT NULL))
    )
    SELECT "copyId", "sectionId", "weightGrams", consistent
    FROM candidates
    WHERE NOT consistent OR ("weightGrams" <= ${upperWeight}::numeric AND (
      (${direction} = 'removal' AND status = 'available') OR
      (${direction} = 'return' AND status IN ('borrowed', 'awaiting_borrower_name'))))
    ORDER BY consistent, "copyId"
    LIMIT ${matchingLimits.candidates + 1}
  `;
}

// The caller must pass the same transaction through classification and any future resolution.
export async function matchQueuedWeightReading(transaction, { sectionId, readingId, noiseToleranceGrams, matchingToleranceGrams }) {
  const change = await classifyQueuedWeightReading(transaction, { sectionId, readingId, noiseToleranceGrams });
  return matchClassifiedReading(transaction, { sectionId, readingId }, change, matchingToleranceGrams);
}

export async function matchAmbiguousRemoval(transaction, event, noiseToleranceGrams) {
  const change = await classifyAmbiguousRemovalReading(transaction, event, noiseToleranceGrams);
  return matchClassifiedReading(transaction, { sectionId: event.sectionId, readingId: event.readingId }, change);
}

export async function matchAmbiguousReturn(transaction, event, noiseToleranceGrams) {
  const change = await classifyAmbiguousReturnReading(transaction, event, noiseToleranceGrams);
  return matchClassifiedReading(transaction, { sectionId: event.sectionId, readingId: event.readingId }, change);
}

async function matchClassifiedReading(
  transaction, context, change,
  matchingToleranceGrams = process.env.SMART_BOOKSHELF_WEIGHT_MATCH_GRAMS ?? '5',
) {
  if (change.classification === 'blocked' || change.classification === 'no_change') {
    return { ...context, outcome: 'blocked', reason: change.reason ?? 'NO_MEANINGFUL_CHANGE' };
  }
  const tolerance = toleranceValue(matchingToleranceGrams);
  if (!tolerance) return { ...context, outcome: 'blocked', reason: 'MATCH_TOLERANCE_INVALID' };

  const { deltaWeightGrams } = change;
  const direction = change.classification === 'possible_removal' ? 'removal' : 'return';
  const targetWeightGrams = new ExactDecimal(deltaWeightGrams).abs().toFixed();
  const evidence = { ...context, direction, deltaWeightGrams, targetWeightGrams, matchingToleranceGrams: tolerance.toFixed() };
  const candidates = await loadCandidates(transaction, context.sectionId, direction,
    new ExactDecimal(targetWeightGrams).plus(tolerance).toFixed());
  if (candidates.some(({ consistent }) => !consistent)) {
    return { ...evidence, outcome: 'blocked', reason: 'INVENTORY_INCONSISTENT' };
  }

  const result = searchWeightCombinations(candidates, targetWeightGrams, matchingToleranceGrams);
  if (direction === 'removal' || !result.combinations) return { ...evidence, ...result };

  const sections = new Map(candidates.map(({ copyId, sectionId: assigned }) => [copyId, assigned]));
  const combinations = result.combinations.map((combination) => {
    const assigned = new Set(combination.copyIds.map((copyId) => sections.get(copyId)));
    const location = assigned.size > 1 ? 'mixed' : assigned.has(context.sectionId) ? 'local' : 'foreign';
    return { ...combination, location };
  });
  const disposition = result.outcome === 'unique'
    ? combinations[0].location === 'local' ? 'possible_correct_section_return' : 'suspected_wrong_section_return'
    : { ambiguous: 'ambiguous_return', unmatched: 'unmatched_return', search_limit_exceeded: 'return_review_required' }[result.outcome];
  return { ...evidence, ...result, combinations, disposition };
}
