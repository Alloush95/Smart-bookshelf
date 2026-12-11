const unsafeText = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u;

export function validatedMetadata(request, limits, required, nullable) {
  const { body, query } = request;
  if (Object.keys(query).length || !request.is('application/json') ||
      !body || Object.getPrototypeOf(body) !== Object.prototype) return null;

  const entries = Object.entries(body);
  if (!entries.length || required.some((field) => !Object.hasOwn(body, field))) return null;
  const data = {};
  for (const [field, value] of entries) {
    if (!limits.has(field)) return null;
    if (field === nullable && value === null) {
      data[field] = null;
      continue;
    }
    if (typeof value !== 'string' || !value.isWellFormed() || unsafeText.test(value)) return null;
    const text = value.trim();
    if (!text || [...text].length > limits.get(field)) return null;
    data[field] = text;
  }
  return data;
}
