import { recordAdminAudit } from './admin-audit.js';
import { lockAdminSection, setSectionReconciliation } from './admin-section.service.js';
import { authorizeAdminTransaction } from './admin-sessions.js';
import { effectiveDeviceStatus } from './device.service.js';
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

export async function registerAdminDevice(context, data) {
  const { prisma } = await import('../config/database.js');
  try {
    return await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT set_config('lock_timeout', '2s', true)`;
      const authorization = await authorizeAdminTransaction(transaction, context);
      if (!authorization) return { outcome: 'unauthorized' };
      await lockWeightResolution(transaction);

      const { sectionId, type } = data;
      const locked = await lockAdminSection(transaction, sectionId);
      if (locked.outcome) return locked;
      const sections = await transaction.section.findMany({
        where: { shelfId: locked.section.shelfId },
        orderBy: { position: 'asc' },
        select: { position: true, side: true },
      });
      if (sections.length !== 2 || sections[0].position !== 1 || sections[0].side !== 'left' ||
          sections[1].position !== 2 || sections[1].side !== 'right') return { outcome: 'invalidStructure' };
      const activeRegistration = await transaction.registrationSession.findFirst({
        where: { sectionId, state: { in: activeRegistrationStates } }, select: { registrationId: true },
      });
      if (activeRegistration) return { outcome: 'registrationActive' };

      // The named partial unique index arbitrates active assignments.
      const device = await transaction.device.create({ data, select });
      await recordAdminAudit(transaction, authorization, createPolicy, {
        entityId: device.deviceId, previousData: null, newData: device,
      });
      if (type === 'weight_sensor') {
        await setSectionReconciliation(transaction, authorization, locked.section, 'weight_sensor_registered');
      }
      return { device: projectDevice(device, new Date()) };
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
