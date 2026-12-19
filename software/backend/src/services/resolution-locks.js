export async function lockWeightResolution(transaction) {
  await transaction.$queryRaw`SELECT set_config('lock_timeout', '2s', true)`;
  await transaction.$queryRaw`SELECT pg_advisory_xact_lock(170024, 5)::text`;
}

export async function lockResolutionSection(transaction, sectionId) {
  const [section] = await transaction.$queryRaw`
    SELECT baseline_weight_g AS "baselineWeightGrams"
    FROM sections WHERE section_id = ${sectionId}::uuid FOR UPDATE
  `;
  return section;
}

export async function lockSectionWeightSensor(transaction, sectionId) {
  const [sensor] = await transaction.$queryRaw`
    SELECT device_id AS "deviceId", sensor_id AS "sensorId" FROM devices
    WHERE section_id = ${sectionId}::uuid AND retired_at IS NULL AND type = 'weight_sensor'
    FOR UPDATE
  `;
  return sensor;
}

export async function lockSectionInventory(transaction, sectionId) {
  // Locate can hold a copy lock while waiting for a section FK lock.
  await transaction.$queryRaw`
    SELECT copy_id FROM book_copies WHERE section_id = ${sectionId}::uuid
    ORDER BY copy_id FOR UPDATE NOWAIT
  `;
  await transaction.$queryRaw`
    SELECT loan.borrowing_id FROM borrowings AS loan
    JOIN book_copies AS copy ON copy.copy_id = loan.copy_id
    WHERE copy.section_id = ${sectionId}::uuid
    ORDER BY loan.borrowing_id FOR UPDATE OF loan NOWAIT
  `;
}

export function isResolutionLockBusy(error) {
  return error.code === 'P2010' && error.meta?.driverAdapterError?.cause?.originalCode === '55P03';
}
