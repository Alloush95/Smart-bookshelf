import { recordAdminAudit } from './admin-audit.js';
import { authorizeAdminTransaction } from './admin-sessions.js';
import { isResolutionLockBusy, lockWeightResolution } from './resolution-locks.js';

const bookcaseFields = { bookcaseId: true, name: true, location: true };
const shelfFields = { shelfId: true, bookcaseId: true, shelfNumber: true };
const sectionFields = { sectionId: true, shelfId: true, position: true, side: true, requiresReconciliation: true };
const measurementFields = ['currentWeightGrams', 'weightMeasuredAt', 'baselineWeightGrams', 'baselineVerifiedAt', 'baselineReadingId'];
const measurementSelect = Object.fromEntries(measurementFields.map((field) => [field, true]));
const sectionDependencies = {
  copies: 'book_copies_section_id_fkey',
  devices: 'devices_section_id_fkey',
  weightReadings: 'weight_readings_section_id_fkey',
  weightEvents: 'weight_events_section_id_fkey',
  registrationSessions: 'registration_sessions_section_id_fkey',
  deviceCommands: 'device_commands_section_id_fkey',
};
const dependencyFilters = Object.keys(sectionDependencies).map((relation) => ({ [relation]: { some: {} } }));
const bookcasePolicy = { entityType: 'bookcase', operation: 'delete', idField: 'bookcaseId', fields: {
  bookcaseId: { type: 'uuid' }, name: { type: 'text' }, location: { type: 'text', nullable: true },
} };
const shelfPolicy = { entityType: 'shelf', operation: 'delete', idField: 'shelfId', fields: {
  shelfId: { type: 'uuid' }, bookcaseId: { type: 'uuid' }, shelfNumber: { type: 'number' },
} };
const sectionPolicy = { entityType: 'section', operation: 'delete', idField: 'sectionId', fields: {
  sectionId: { type: 'uuid' }, shelfId: { type: 'uuid' }, position: { type: 'number' },
  side: { type: 'text' }, requiresReconciliation: { type: 'boolean' },
} };

function isForeignKey(error, names) {
  const constraint = error.meta?.driverAdapterError?.cause?.constraint;
  return error.code === 'P2003' && names.includes(constraint?.index);
}

async function authorizedDelete(context, operation) {
  const { prisma } = await import('../config/database.js');
  try {
    return await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT set_config('lock_timeout', '2s', true)`;
      const authorization = await authorizeAdminTransaction(transaction, context);
      if (!authorization) return 'unauthorized';
      return operation(transaction, authorization);
    }, { isolationLevel: 'ReadCommitted', maxWait: 2000, timeout: 5000 });
  } catch (error) {
    if (isResolutionLockBusy(error) || ['P2028', 'P2034'].includes(error.code)) return 'busy';
    throw error;
  }
}

async function lockBookcase(transaction, bookcaseId) {
  // FOR UPDATE also conflicts with key-share locks used by FK inserts.
  const [bookcase] = await transaction.$queryRaw`
    SELECT bookcase_id FROM bookcases WHERE bookcase_id = ${bookcaseId}::uuid FOR UPDATE
  `;
  return bookcase;
}

export function deleteBookcase(context, bookcaseId) {
  return authorizedDelete(context, async (transaction, authorization) => {
    if (!await lockBookcase(transaction, bookcaseId)) return 'bookcaseMissing';
    if (await transaction.shelf.findFirst({ where: { bookcaseId }, select: { shelfId: true } })) return 'bookcaseNotEmpty';
    const where = { bookcaseId };
    const previousData = await transaction.bookcase.findUniqueOrThrow({ where, select: bookcaseFields });
    await transaction.bookcase.delete({ where, select: { bookcaseId: true } });
    await recordAdminAudit(transaction, authorization, bookcasePolicy, {
      entityId: bookcaseId, previousData, newData: null,
    });
    return 'deleted';
  }).catch((error) => {
    if (isForeignKey(error, ['shelves_bookcase_id_fkey'])) return 'bookcaseNotEmpty';
    throw error;
  });
}

export function deleteShelf(context, shelfId) {
  return authorizedDelete(context, async (transaction, authorization) => {
    await lockWeightResolution(transaction);
    const where = { shelfId };
    const candidate = await transaction.shelf.findUnique({ where, select: { bookcaseId: true } });
    if (!candidate) return 'shelfMissing';
    const parent = await lockBookcase(transaction, candidate.bookcaseId);
    const [locked] = parent ? await transaction.$queryRaw`
      SELECT shelf_id FROM shelves
      WHERE shelf_id = ${shelfId}::uuid AND bookcase_id = ${candidate.bookcaseId}::uuid FOR UPDATE
    ` : [];
    if (!locked) return await transaction.shelf.findUnique({ where, select: { shelfId: true } }) ? 'busy' : 'shelfMissing';

    await transaction.$queryRaw`
      SELECT section_id FROM sections WHERE shelf_id = ${shelfId}::uuid ORDER BY section_id FOR UPDATE
    `;
    const { sections, ...shelf } = await transaction.shelf.findUniqueOrThrow({
      where, select: { ...shelfFields, sections: {
        orderBy: { position: 'asc' }, select: { ...sectionFields, ...measurementSelect },
      } },
    });
    if (sections.length !== 2 || sections[0].position !== 1 || sections[0].side !== 'left' ||
        sections[1].position !== 2 || sections[1].side !== 'right') return 'invalidStructure';
    if (await transaction.section.findFirst({ where: { shelfId, OR: dependencyFilters }, select: { sectionId: true } })) {
      return 'shelfNotEmpty';
    }
    if (sections.some((section) => section.requiresReconciliation !== true ||
        measurementFields.some((field) => section[field] !== null))) return 'notPristine';
    const sectionIds = sections.map(({ sectionId }) => sectionId);
    const historicalUse = await transaction.auditLog.findFirst({ where: { OR: [
      { entityType: 'shelf', entityId: shelfId, action: { notIn: ['shelf.create', 'shelf.update'] } },
      { entityType: 'section', entityId: { in: sectionIds }, action: { not: 'section.create' } },
      ...sectionIds.flatMap((sectionId) => [
        { entityType: { in: ['device', 'book_copy'] }, previousData: { path: ['sectionId'], equals: sectionId } },
        { entityType: { in: ['device', 'book_copy'] }, newData: { path: ['sectionId'], equals: sectionId } },
      ]),
    ] }, select: { auditId: true } });
    if (historicalUse) return 'notPristine';

    for (const { sectionId } of sections) {
      const previousData = await transaction.section.delete({ where: { sectionId }, select: sectionFields });
      await recordAdminAudit(transaction, authorization, sectionPolicy, { entityId: sectionId, previousData, newData: null });
    }
    await transaction.shelf.delete({ where, select: { shelfId: true } });
    await recordAdminAudit(transaction, authorization, shelfPolicy, { entityId: shelfId, previousData: shelf, newData: null });
    return 'deleted';
  }).catch((error) => {
    if (isForeignKey(error, Object.values(sectionDependencies))) return 'shelfNotEmpty';
    if (isForeignKey(error, ['sections_shelf_id_fkey'])) return 'invalidStructure';
    throw error;
  });
}
