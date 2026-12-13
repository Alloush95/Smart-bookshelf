import { recordAdminAudit } from './admin-audit.js';
import { lockAdminSection, lockAdminSections, setSectionReconciliation } from './admin-section.service.js';
import { authorizeAdminTransaction } from './admin-sessions.js';
import { effectiveDeviceStatus } from './device.service.js';
import { queueSectionLed } from './device-command.service.js';
import { hasPotentiallyActiveLease } from './locate-lease.service.js';
import { encodeCursor } from './inventory.service.js';
import { isResolutionLockBusy, lockWeightResolution } from './resolution-locks.js';
import { activeRegistrationStates } from './weight-detection.service.js';

const select = { deviceId: true, sectionId: true, type: true, hardwareAddress: true,
  sensorId: true, status: true, lastSeenAt: true, retiredAt: true };
const createPolicy = { entityType: 'device', operation: 'create', idField: 'deviceId', fields: {
  deviceId: { type: 'uuid' }, sectionId: { type: 'uuid' }, type: { type: 'text' },
  hardwareAddress: { type: 'text' }, sensorId: { type: 'text', nullable: true },
  status: { type: 'text' }, lastSeenAt: { type: 'timestamp', nullable: true },
  retiredAt: { type: 'timestamp', nullable: true },
} };
const updatePolicy = { ...createPolicy, operation: 'update' };
const retirePolicy = { ...updatePolicy, reasons: ['device_retired'] };
const pulsePolicy = { entityType: 'device_command', operation: 'create', idField: 'commandId', fields: {
  commandId: { type: 'uuid' }, deviceId: { type: 'uuid' }, sectionId: { type: 'uuid' },
  status: { type: 'text' }, issuedAt: { type: 'timestamp' }, expiresAt: { type: 'timestamp' },
  state: { type: 'text' }, durationMs: { type: 'number' },
} };

export function adminDeviceCursorScope({ sectionId, type, lifecycle }) {
  return `\0admin-devices:${JSON.stringify([sectionId, type, lifecycle])}`;
}

function projectDevice(device, observedAt) {
  return { ...device, effectiveStatus: device.retiredAt === null ? effectiveDeviceStatus(device, observedAt) : 'offline' };
}

export async function listAdminDevices({ filters, limit, afterDeviceId }) {
  const { prisma } = await import('../config/database.js');
  const { sectionId, type, lifecycle } = filters;
  const retiredAt = { active: null, retired: { not: null }, all: undefined }[lifecycle];
  const devices = await prisma.device.findMany({
    where: { sectionId, type, retiredAt, deviceId: afterDeviceId ? { gt: afterDeviceId } : undefined },
    select, orderBy: { deviceId: 'asc' }, take: limit + 1,
  });
  const observedAt = new Date();
  const page = devices.slice(0, limit);
  return {
    items: page.map((device) => projectDevice(device, observedAt)),
    nextCursor: devices.length > limit ? encodeCursor(page.at(-1).deviceId, adminDeviceCursorScope(filters)) : null,
  };
}

async function writeDevice(context, operation) {
  const { prisma } = await import('../config/database.js');
  try {
    return await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT set_config('lock_timeout', '2s', true)`;
      const authorization = await authorizeAdminTransaction(transaction, context);
      if (!authorization) return { outcome: 'unauthorized' };
      await lockWeightResolution(transaction);

      return operation(transaction, authorization);
    }, { isolationLevel: 'ReadCommitted', maxWait: 2000, timeout: 5000 });
  } catch (error) {
    if (error.code === 'P2002' &&
        error.meta?.driverAdapterError?.cause?.constraint?.index === 'devices_one_active_type_per_section_idx') {
      return { outcome: 'assignmentConflict' };
    }
    if (isResolutionLockBusy(error) || ['P2028', 'P2034'].includes(error.code)) return { outcome: 'busy' };
    throw error;
  }
}

async function assignmentEligibility(transaction, affected) {
  const shelfIds = [...new Set(affected.map(({ shelfId }) => shelfId))];
  const sections = await transaction.section.findMany({
    where: { shelfId: { in: shelfIds } },
    orderBy: { position: 'asc' },
    select: { shelfId: true, position: true, side: true },
  });
  for (const shelfId of shelfIds) {
    const layout = sections.filter((section) => section.shelfId === shelfId);
    if (layout.length !== 2 || layout[0].position !== 1 || layout[0].side !== 'left' ||
        layout[1].position !== 2 || layout[1].side !== 'right') return { outcome: 'invalidStructure' };
  }
  const active = await transaction.registrationSession.findFirst({
    where: { sectionId: { in: affected.map(({ sectionId }) => sectionId) }, state: { in: activeRegistrationStates } },
    select: { registrationId: true },
  });
  return active ? { outcome: 'registrationActive' } : null;
}

export function registerAdminDevice(context, data) {
  return writeDevice(context, async (transaction, authorization) => {
    const locked = await lockAdminSection(transaction, data.sectionId);
    if (locked.outcome) return locked;
    const ineligible = await assignmentEligibility(transaction, [locked.section]);
    if (ineligible) return ineligible;
    if (data.type === 'weight_sensor' && !(await transaction.section.findUniqueOrThrow({
      where: { sectionId: data.sectionId }, select: { maxWeightGrams: true },
    })).maxWeightGrams) return { outcome: 'capacityRequired' };

    // The named partial unique index arbitrates active assignments.
    const device = await transaction.device.create({ data, select });
    await recordAdminAudit(transaction, authorization, createPolicy, {
      entityId: device.deviceId, previousData: null, newData: device,
    });
    if (data.type === 'weight_sensor') {
      await setSectionReconciliation(transaction, authorization, locked.section, 'weight_sensor_registered');
    }
    return { device: projectDevice(device, new Date()) };
  });
}

async function hasDeviceUse(transaction, device) {
  if (device.status !== 'offline' || device.lastSeenAt !== null) return true;
  const { deviceId } = device;
  const [evidence] = await transaction.$queryRaw`
    SELECT (
      EXISTS (SELECT 1 FROM weight_readings WHERE device_id = ${deviceId}::uuid)
      OR EXISTS (SELECT 1 FROM device_commands WHERE device_id = ${deviceId}::uuid)
      OR EXISTS (
        SELECT 1 FROM audit_logs WHERE entity_type = 'device' AND entity_id = ${deviceId}::uuid
        AND (action NOT IN ('device.create', 'device.update')
          OR previous_data->>'status' <> 'offline' OR new_data->>'status' <> 'offline'
          OR previous_data->>'lastSeenAt' IS NOT NULL OR new_data->>'lastSeenAt' IS NOT NULL
          OR previous_data->>'retiredAt' IS NOT NULL OR new_data->>'retiredAt' IS NOT NULL)
      )
    ) AS used
  `;
  return evidence.used;
}

export function updateAdminDevice(context, deviceId, data, isDeviceProvisioned) {
  return writeDevice(context, async (transaction, authorization) => {
    const where = { deviceId };
    const candidate = await transaction.device.findUnique({ where, select: { sectionId: true } });
    if (!candidate) return { outcome: 'deviceMissing' };
    const sectionIds = [...new Set([candidate.sectionId, data.sectionId ?? candidate.sectionId])];
    const locked = await lockAdminSections(transaction, sectionIds);
    if (locked.outcome) return locked;
    // Locate may hold the Device lock while waiting for a Section FK reference.
    // Do not wait on the Device while holding the Section locks.
    const [row] = await transaction.$queryRaw`
      SELECT device_id FROM devices WHERE device_id = ${deviceId}::uuid FOR UPDATE NOWAIT
    `;
    if (!row) return { outcome: 'deviceMissing' };
    const previousData = await transaction.device.findUniqueOrThrow({ where, select });
    if (previousData.sectionId !== candidate.sectionId) return { outcome: 'busy' };
    if (data.sensorId !== undefined &&
        (previousData.type === 'weight_sensor' ? data.sensorId === null : data.sensorId !== null)) return { outcome: 'invalid' };
    if (previousData.retiredAt !== null) return { outcome: 'retired' };
    if (Object.entries(data).every(([field, value]) => previousData[field] === value)) {
      return { device: projectDevice(previousData, new Date()) };
    }

    if (await hasDeviceUse(transaction, previousData)) return { outcome: 'notPristine' };
    const provisioned = isDeviceProvisioned?.(deviceId);
    if (provisioned === true) return { outcome: 'provisioned' };
    if (provisioned !== false) return { outcome: 'provisioningUnknown' };
    if (locked.sections.length !== sectionIds.length) return { outcome: 'missing' };
    const ineligible = await assignmentEligibility(transaction, locked.sections);
    if (ineligible) return ineligible;
    if (previousData.type === 'weight_sensor' && !(await transaction.section.findUniqueOrThrow({
      where: { sectionId: data.sectionId ?? previousData.sectionId }, select: { maxWeightGrams: true },
    })).maxWeightGrams) return { outcome: 'capacityRequired' };

    const device = await transaction.device.update({ where, data, select });
    await recordAdminAudit(transaction, authorization, updatePolicy, { entityId: deviceId, previousData, newData: device });
    if (device.type === 'weight_sensor') {
      for (const section of locked.sections) {
        await setSectionReconciliation(transaction, authorization, section, 'weight_sensor_corrected');
      }
    }
    return { device: projectDevice(device, new Date()) };
  });
}

export function retireAdminDevice(context, deviceId) {
  return writeDevice(context, async (transaction, authorization) => {
    const where = { deviceId };
    const candidate = await transaction.device.findUnique({ where, select: { sectionId: true, retiredAt: true } });
    if (!candidate) return { outcome: 'deviceMissing' };
    if (candidate.retiredAt !== null) return { outcome: 'done' };
    const locked = await lockAdminSection(transaction, candidate.sectionId);
    if (locked.outcome) return { outcome: 'busy' };
    const [row] = await transaction.$queryRaw`
      SELECT device_id FROM devices WHERE device_id = ${deviceId}::uuid FOR UPDATE NOWAIT
    `;
    if (!row) return { outcome: 'deviceMissing' };
    const previousData = await transaction.device.findUniqueOrThrow({ where, select });
    if (previousData.sectionId !== candidate.sectionId) return { outcome: 'busy' };
    if (previousData.retiredAt !== null) return { outcome: 'done' };
    if (await transaction.registrationSession.findFirst({
      where: { sectionId: candidate.sectionId, state: { in: activeRegistrationStates } },
      select: { registrationId: true },
    })) return { outcome: 'registrationActive' };
    const [{ now }] = await transaction.$queryRaw`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`;
    if (previousData.type === 'led' && (await transaction.deviceCommand.findFirst({
      where: { deviceId, status: { in: ['queued', 'accepted'] }, expiresAt: { gt: now } },
      select: { commandId: true },
    }) || await hasPotentiallyActiveLease(transaction, deviceId, now))) return { outcome: 'commandInProgress' };
    const newData = await transaction.device.update({ where, data: { retiredAt: now }, select });
    await recordAdminAudit(transaction, authorization, retirePolicy, { entityId: deviceId, previousData, newData, reason: 'device_retired' });
    if (previousData.type === 'weight_sensor') {
      await setSectionReconciliation(transaction, authorization, locked.section, 'weight_sensor_retired');
    }
    return { outcome: 'done' };
  });
}

export function queueMaintenancePulse(context, sectionId) {
  return writeDevice(context, async (transaction, authorization) => {
    const locked = await lockAdminSection(transaction, sectionId);
    if (locked.outcome) return locked;
    const result = await queueSectionLed(transaction, sectionId, true);
    if (result.error) return { outcome: result.error };
    if (result.created) {
      await recordAdminAudit(transaction, authorization, pulsePolicy, {
        entityId: result.commandId, previousData: null, newData: result.created,
      });
    }
    return { commandId: result.commandId };
  });
}
