import { isInventoryId } from './inventory.service.js';
import { processNextQueuedWeightReading } from './weight-resolution.service.js';

const maxReadingsPerCall = 100;
const maxSectionsPerCall = 100;
const successfulOutcomes = new Set(['no_change', 'resolved', 'recorded']);

// Each attempt owns its transaction. A section is visited in UUID order and
// stops for this invocation once it cannot safely make further progress.
export async function processWeightQueue({
  sectionIds, limit = 20, noiseToleranceGrams, matchingToleranceGrams,
} = {}) {
  if (!Array.isArray(sectionIds) || sectionIds.length === 0 || sectionIds.length > maxSectionsPerCall ||
      !Array.from(sectionIds).every((id) => typeof id === 'string' && isInventoryId(id))) {
    throw new TypeError('Supply between 1 and 100 section UUIDs.');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > maxReadingsPerCall) {
    throw new RangeError('The processing limit must be an integer between 1 and 100.');
  }

  const processed = [];
  const stops = [];
  const sections = [...new Set(sectionIds.map((id) => id.toLowerCase()))].sort();
  for (const sectionId of sections) {
    while (processed.length < limit) {
      let result;
      try {
        result = await processNextQueuedWeightReading({ sectionId, noiseToleranceGrams, matchingToleranceGrams });
      } catch {
        stops.push({ sectionId, outcome: 'failed', reason: 'PROCESSING_FAILED' });
        break;
      }
      if (result.outcome === 'idle') break;
      if (!successfulOutcomes.has(result.outcome)) {
        stops.push(result);
        break;
      }
      processed.push(result);
      if (result.outcome === 'recorded') {
        stops.push({ sectionId, readingId: result.readingId, outcome: 'blocked', reason: 'WEIGHT_EVENT_UNRESOLVED' });
        break;
      }
    }
    if (processed.length === limit) return { outcome: 'budget_exhausted', processed, stops };
  }
  return { outcome: stops.length ? 'stalled' : 'drained', processed, stops };
}
