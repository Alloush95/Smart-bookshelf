export function queryIssue(query, parameters) {
  for (const [field, value] of Object.entries(query)) {
    if (!parameters.has(field)) return [field, 'is not a supported query parameter'];
    if (typeof value !== 'string') return [field, 'must be supplied as a single string'];
  }
  if (query.limit !== undefined && (!/^[1-9]\d{0,2}$/.test(query.limit) || Number(query.limit) > 100)) {
    return ['limit', 'must be an integer from 1 to 100'];
  }
  return null;
}
