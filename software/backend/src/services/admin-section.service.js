import { recordAdminAudit } from './admin-audit.js';
import { authorizeAdminTransaction } from './admin-sessions.js';
import { isResolutionLockBusy, lockWeightResolution } from './resolution-locks.js';
import { activeRegistrationStates } from './weight-detection.service.js';

const select = { sectionId: true, shelfId: true, position: true, side: true, requiresReconciliation: true };
const policy = { entityType: 'section', operation: 'update', idField: 'sectionId',
  reasons: ['manual_reconciliation_required', 'weight_sensor_registered'], fields: {
  sectionId: { type: 'uuid' }, shelfId: { type: 'uuid' }, position: { type: 'number' },
  side: { type: 'text' }, requiresReconciliation: { type: 'boolean' },
} };

async function lockSectionHierarchy(transaction, sectionId, candidate) {
  const { shelfId, shelf: { bookcaseId } } = candidate;
  const [bookcase] = await transaction.$queryRaw`
    SELECT bookcase_id FROM bookcases WHERE bookcase_id = ${bookcaseId}::uuid FOR KEY SHARE
  `;
  if (!bookcase) return false;
  const [shelf] = await transaction.$queryRaw`
    SELECT shelf_id FROM shelves WHERE shelf_id = ${shelfId}::uuid AND bookcase_id = ${bookcaseId}::uuid FOR SHARE
  `;
  if (!shelf) return false;
  // The target lock also blocks new registration FK references until commit.
  const [section] = await transaction.$queryRaw`
    SELECT section_id FROM sections WHERE section_id = ${sectionId}::uuid AND shelf_id = ${shelfId}::uuid FOR UPDATE
  `;
  return Boolean(section);
}

export async function lockAdminSection(transaction, sectionId) {
  const where = { sectionId };
  const candidate = await transaction.section.findUnique({
    where, select: { shelfId: true, shelf: { select: { bookcaseId: true } } },
  });
  if (!candidate) return { outcome: 'missing' };
  if (!await lockSectionHierarchy(transaction, sectionId, candidate)) {
    return { outcome: await transaction.section.findUnique({ where, select: { sectionId: true } }) ? 'busy' : 'missing' };
  }
  return { section: await transaction.section.findUniqueOrThrow({ where, select }) };
}

export async function setSectionReconciliation(transaction, authorization, previousData, reason) {
  if (previousData.requiresReconciliation) return previousData;
  const { sectionId } = previousData;
  const section = await transaction.section.update({ where: { sectionId }, data: { requiresReconciliation: true }, select });
  await recordAdminAudit(transaction, authorization, policy, { entityId: sectionId, previousData, newData: section, reason });
  return section;
}

export async function holdSection(context, sectionId) {
  const { prisma } = await import('../config/database.js');
  try {
    return await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT set_config('lock_timeout', '2s', true)`;
      const authorization = await authorizeAdminTransaction(transaction, context);
      if (!authorization) return { outcome: 'unauthorized' };
      await lockWeightResolution(transaction);

      const locked = await lockAdminSection(transaction, sectionId);
      if (locked.outcome) return locked;

      const registration = await transaction.registrationSession.findFirst({
        where: { sectionId, state: { in: activeRegistrationStates } }, select: { registrationId: true },
      });
      if (registration) return { outcome: 'registrationActive' };
      return { section: await setSectionReconciliation(transaction, authorization, locked.section, 'manual_reconciliation_required') };
    }, { isolationLevel: 'ReadCommitted', maxWait: 2000, timeout: 5000 });
  } catch (error) {
    if (isResolutionLockBusy(error) || ['P2028', 'P2034'].includes(error.code)) return { outcome: 'busy' };
    throw error;
  }
}
