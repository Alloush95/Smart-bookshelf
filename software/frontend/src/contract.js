export function registrationSeconds(registration, now = Date.now()) {
  if (!registration || ['completed', 'failed'].includes(registration.state)) return null;
  const start = Date.parse(registration.createdAt);
  return Number.isFinite(start) ? Math.max(0, Math.ceil((start + 900000 - now) / 1000)) : null;
}

const limits = {
  title: 300,
  author: 200,
  isbn: 32,
  name: 120,
  location: 240,
  hardwareAddress: 128,
  sensorId: 128,
  reason: 240,
};
export function validateMetadata(body) {
  for (const [field, value] of Object.entries(body)) {
    if (!Object.hasOwn(limits, field) || value === undefined) continue;
    if (value === null && ['location', 'isbn', 'sensorId'].includes(field)) continue;
    if (
      typeof value !== 'string' ||
      !value.trim() ||
      [...value.trim()].length > limits[field] ||
      /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value.trim())
    )
      throw new Error(`Check ${field}. Use 1–${limits[field]} printable characters.`);
    if (field === 'sensorId' && !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value))
      throw new Error(
        'Sensor ID must start with a letter or digit and use only letters, digits, dot, colon, hyphen or underscore.',
      );
  }
}

export function issueText(details) {
  if (Array.isArray(details))
    return details
      .filter((d) => typeof d?.field === 'string' && typeof d.issue === 'string')
      .map((d) => ` ${d.field}: ${d.issue}.`)
      .join('');
  const labels = {
    proposedMaxWeightGrams: 'Proposed',
    maxWeightGrams: 'Maximum',
    reservedGrams: 'Reserved',
    reservedWeightGrams: 'Reserved',
    attemptedAdditionalGrams: 'Additional',
    projectedReservedGrams: 'Projected',
    currentMeasuredWeightGrams: 'Measured',
    measuredGrams: 'Measured',
    measuredWeightGrams: 'Measured',
  };
  return Object.entries(labels)
    .filter(([key]) => /^\d+(\.\d+)?$/.test(details?.[key]))
    .map(([key, label]) => ` ${label}: ${details[key]} g.`)
    .join('');
}

export function registrationContext(state, id) {
  const section = state.sections.find((item) => item.id === id && !item.review);
  const sensor = state.devices.find((item) => item.type === 'weight_sensor' && item.section_id === id);
  const copies = state.books.filter((item) => item.location?.section_id === id);
  const valid = Boolean(
    section &&
      sensor?.status === 'online' &&
      !state.adminError &&
      !['copies', 'bookcases', 'pending'].some((key) => state.failures?.[key]),
  );
  const key = JSON.stringify([
    id,
    valid,
    sensor?.device_id,
    sensor?.sensorId,
    section?.bookcase_id,
    section?.shelf,
    section?.side,
    copies.map((copy) => [copy.copy_id, copy.book_id, copy.status, copy.weight_g]),
  ]);
  return { section, sensor, copies, valid, key };
}

export function evidenceKey(p) {
  return JSON.stringify([
    p.sectionId,
    p.snapshotToken,
    p.inventorySnapshotToken,
    p.requiresReconciliation,
    p.sensor,
    p.baseline,
    p.reading,
    p.readingsToReview,
    p.weightEvents,
    p.historicalReview,
    p.capacity,
    p.blockingReasons,
  ]);
}
