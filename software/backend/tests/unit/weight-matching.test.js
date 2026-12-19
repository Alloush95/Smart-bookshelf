import assert from 'node:assert/strict';
import { test } from 'node:test';
import { searchWeightCombinations } from '../../src/services/weight-matching.service.js';

const copies = (...weights) => weights.map((weightGrams, index) => ({
  copyId: `copy-${String(index + 1).padStart(2, '0')}`, weightGrams,
}));
const combinations = (result) => result.combinations.map(({ copyIds }) => copyIds);

test('individual, combined, individual-versus-combined, equal and similarly weighted copies', () => {
  const inventory = copies('350', '450', '600');
  assert.deepEqual(combinations(searchWeightCombinations(inventory, '350', '5')), [['copy-01']]);
  assert.deepEqual(combinations(searchWeightCombinations(inventory, '800', '5')), [['copy-01', 'copy-02']]);
  const ambiguous = searchWeightCombinations(copies('350', '450', '800'), '800', '5');
  assert.equal(ambiguous.outcome, 'ambiguous');
  assert.deepEqual(combinations(ambiguous), [['copy-01', 'copy-02'], ['copy-03']]);
  assert.equal(searchWeightCombinations(copies('350', '350'), '350', '0').outcome, 'ambiguous');
  const similar = searchWeightCombinations(copies('350', '354', '355', '355.001'), '350', '5');
  assert.deepEqual(similar.combinations.map(({ differenceGrams }) => differenceGrams), ['0', '4', '5']);
  assert.equal(similar.outcome, 'ambiguous');
});

test('matching uses exact stored decimals and inclusive boundaries', () => {
  const inventory = copies('175.001', '178.923', '353.925', '353.926');
  const exact = searchWeightCombinations(inventory, '353.924', '0');
  assert.deepEqual(exact, {
    outcome: 'unique', searchComplete: true,
    combinations: [{ copyIds: ['copy-01', 'copy-02'], totalWeightGrams: '353.924', differenceGrams: '0' }],
  });
  assert.deepEqual(combinations(searchWeightCombinations(inventory, '353.924', '0.001')), [
    ['copy-01', 'copy-02'], ['copy-03'],
  ]);
  const highPrecision = copies('0.000000000000000000000000000001', '350.000000000000000000000000000001');
  assert.deepEqual(combinations(searchWeightCombinations(highPrecision, '350.000000000000000000000000000002', '0')),
    [['copy-01', 'copy-02']]);
});

test('a complete no-match search and an empty inventory are unmatched', () => {
  for (const inventory of [copies('350', '450'), []]) {
    assert.deepEqual(searchWeightCombinations(inventory, '333', '5'), {
      outcome: 'unmatched', searchComplete: true, combinations: [],
    });
  }
});

test('rejects invalid tolerances, repeated physical IDs and nonfinite or nonpositive weights', () => {
  for (const tolerance of ['-1', 'NaN', '1e2', '1.0001', ' 5', 5]) {
    assert.deepEqual(searchWeightCombinations(copies('350'), '350', tolerance), {
      outcome: 'blocked', reason: 'MATCH_TOLERANCE_INVALID',
    });
  }
  for (const inventory of [copies('NaN'), copies('Infinity'), copies('0'), copies('-1'),
    [{ copyId: 'same', weightGrams: '1' }, { copyId: 'same', weightGrams: '2' }]]) {
    assert.deepEqual(searchWeightCombinations(inventory, '350', '5'), {
      outcome: 'blocked', reason: 'CANDIDATE_INVALID',
    });
  }
});

test('limits never return a false unique or unmatched outcome', () => {
  const inventory = copies('350', '350', '450');
  const limits = { candidates: 3, states: 100, combinations: 10 };
  for (const [options, reason, retained] of [
    [{ candidates: 2 }, 'CANDIDATE_LIMIT', 0],
    [{ states: 1 }, 'STATE_LIMIT', 0],
    [{ states: 2 }, 'STATE_LIMIT', 1],
    [{ combinations: 1 }, 'COMBINATION_LIMIT', 1],
  ]) {
    const result = searchWeightCombinations(inventory, '350', '0', { ...limits, ...options });
    assert.equal(result.outcome, 'search_limit_exceeded');
    assert.equal(result.searchComplete, false);
    assert.equal(result.reason, reason);
    assert.equal(result.combinations.length, retained);
  }
  assert.equal(searchWeightCombinations(copies('350'), '350', '0',
    { candidates: 1, states: 2, combinations: 1 }).outcome, 'unique');
});

test('deterministic search agrees with exhaustive enumeration on small integer datasets', () => {
  for (const weights of [[1, 1, 2, 4], [2, 3, 5, 6, 9], [1, 2, 3, 4, 5, 6, 7]]) {
    const sorted = copies(...weights);
    for (let target = 1; target <= 20; target++) {
      const expected = [];
      for (let mask = 1; mask < 2 ** weights.length; mask++) {
        const selected = sorted.filter((_, index) => mask & (1 << index));
        if (Math.abs(selected.reduce((sum, { weightGrams }) => sum + weightGrams, 0) - target) <= 1) {
          expected.push(selected.map(({ copyId }) => copyId).join(','));
        }
      }
      const result = searchWeightCombinations([...sorted].reverse(), String(target), '1');
      assert.equal(result.searchComplete, true);
      assert.deepEqual(result, searchWeightCombinations(sorted, String(target), '1'));
      assert.deepEqual(combinations(result).map((ids) => ids.join(',')).sort(), expected.sort());
      assert.ok(combinations(result).every((ids) => new Set(ids).size === ids.length));
    }
  }
});
