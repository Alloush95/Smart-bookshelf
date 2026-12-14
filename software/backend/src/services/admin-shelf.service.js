import { recordAdminAudit } from './admin-audit.js';
import { authorizeAdminTransaction } from './admin-sessions.js';
import { isResolutionLockBusy } from './resolution-locks.js';

const shelfFields = { shelfId: true, bookcaseId: true, shelfNumber: true };
const sectionFields = { sectionId: true, position: true, side: true };
const sectionOrder = { position: 'asc' };
const sectionLayout = [{ position: 1, side: 'left' }, { position: 2, side: 'right' }];
const createShelfPolicy = { entityType: 'shelf', operation: 'create', idField: 'shelfId', fields: {
  shelfId: { type: 'uuid' }, bookcaseId: { type: 'uuid' }, shelfNumber: { type: 'number' },
} };
const updateShelfPolicy = { ...createShelfPolicy, operation: 'update' };
const createSectionPolicy = { entityType: 'section', operation: 'create', idField: 'sectionId', fields: {
  sectionId: { type: 'uuid' }, shelfId: { type: 'uuid' }, position: { type: 'number' },
  side: { type: 'text' }, requiresReconciliation: { type: 'boolean' },
} };

function isShelfNumberConflict(error) {
  return error.code === 'P2002' &&
    error.meta?.driverAdapterError?.cause?.constraint?.index === 'shelves_bookcase_id_shelf_number_key';
}

async function authorizedWrite(context, operation) {
  const { prisma } = await import('../config/database.js');
  try {
    return await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT set_config('lock_timeout', '2s', true)`;
      const authorization = await authorizeAdminTransaction(transaction, context);
      if (!authorization) return { outcome: 'unauthorized' };
      return operation(transaction, authorization);
    }, { isolationLevel: 'ReadCommitted', maxWait: 2000, timeout: 5000 });
  } catch (error) {
    if (isShelfNumberConflict(error)) return { outcome: 'duplicate' };
    if (isResolutionLockBusy(error) || ['P2028', 'P2034'].includes(error.code)) return { outcome: 'busy' };
    throw error;
  }
}

async function lockBookcase(transaction, bookcaseId) {
  // All hierarchy writers take the parent before the child. Key-share locks
  // needed by foreign keys can coexist with these non-key write locks.
  const [bookcase] = await transaction.$queryRaw`
    SELECT bookcase_id FROM bookcases WHERE bookcase_id = ${bookcaseId}::uuid FOR NO KEY UPDATE
  `;
  return bookcase;
}

export function createShelf(context, bookcaseId, shelfNumber) {
  return authorizedWrite(context, async (transaction, authorization) => {
    if (!await lockBookcase(transaction, bookcaseId)) return { outcome: 'parentMissing' };
    const { sections, ...shelf } = await transaction.shelf.create({
      data: { bookcaseId, shelfNumber, sections: { create: sectionLayout } },
      select: { ...shelfFields, sections: {
        orderBy: sectionOrder,
        select: { ...sectionFields, shelfId: true, requiresReconciliation: true },
      } },
    });
    await recordAdminAudit(transaction, authorization, createShelfPolicy, {
      entityId: shelf.shelfId, previousData: null, newData: shelf,
    });
    for (const section of sections) {
      await recordAdminAudit(transaction, authorization, createSectionPolicy, {
        entityId: section.sectionId, previousData: null, newData: section,
      });
    }
    return { shelf: { ...shelf, sections: sections.map(({ sectionId, position, side }) => ({ sectionId, position, side })) } };
  });
}

export function renumberShelf(context, shelfId, shelfNumber) {
  return authorizedWrite(context, async (transaction, authorization) => {
    const where = { shelfId };
    const candidate = await transaction.shelf.findUnique({ where, select: { bookcaseId: true } });
    if (!candidate) return { outcome: 'missing' };
    const parent = await lockBookcase(transaction, candidate.bookcaseId);
    const [locked] = parent ? await transaction.$queryRaw`
      SELECT shelf_id FROM shelves
      WHERE shelf_id = ${shelfId}::uuid AND bookcase_id = ${candidate.bookcaseId}::uuid FOR NO KEY UPDATE
    ` : [];
    if (!locked) {
      return { outcome: await transaction.shelf.findUnique({ where, select: { shelfId: true } }) ? 'busy' : 'missing' };
    }
    const { sections, ...previousData } = await transaction.shelf.findUniqueOrThrow({
      where, select: { ...shelfFields, sections: { orderBy: sectionOrder, select: sectionFields } },
    });
    if (sections.length !== sectionLayout.length || !sectionLayout.every(({ position, side }, index) =>
      sections[index].position === position && sections[index].side === side)) return { outcome: 'invalidStructure' };
    if (previousData.shelfNumber === shelfNumber) return { shelf: { ...previousData, sections } };

    const shelf = await transaction.shelf.update({ where, data: { shelfNumber }, select: shelfFields });
    await recordAdminAudit(transaction, authorization, updateShelfPolicy, {
      entityId: shelfId, previousData, newData: shelf,
    });
    return { shelf: { ...shelf, sections } };
  });
}
