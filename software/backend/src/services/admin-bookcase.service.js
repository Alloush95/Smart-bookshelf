import { recordAdminAudit } from './admin-audit.js';
import { authorizeAdminTransaction } from './admin-sessions.js';
import { isResolutionLockBusy } from './resolution-locks.js';

const fields = {
  bookcaseId: { type: 'uuid' },
  name: { type: 'text' },
  location: { type: 'text', nullable: true },
};
const select = { bookcaseId: true, name: true, location: true };
const createPolicy = { entityType: 'bookcase', operation: 'create', idField: 'bookcaseId', fields };
const updatePolicy = { ...createPolicy, operation: 'update' };

export async function saveBookcaseMetadata(context, data, bookcaseId) {
  const { prisma } = await import('../config/database.js');
  try {
    return await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT set_config('lock_timeout', '2s', true)`;
      const authorization = await authorizeAdminTransaction(transaction, context);
      if (!authorization) return { outcome: 'unauthorized' };

      let previousData = null;
      let bookcase;
      if (bookcaseId) {
        // Keep metadata writers ordered without conflicting with child FK key-share locks.
        const [locked] = await transaction.$queryRaw`
          SELECT bookcase_id FROM bookcases WHERE bookcase_id = ${bookcaseId}::uuid FOR NO KEY UPDATE
        `;
        if (!locked) return { outcome: 'missing' };
        const where = { bookcaseId };
        previousData = await transaction.bookcase.findUniqueOrThrow({ where, select });
        if (Object.entries(data).every(([key, value]) => previousData[key] === value)) return { bookcase: previousData };
        bookcase = await transaction.bookcase.update({ where, data, select });
      } else {
        bookcase = await transaction.bookcase.create({ data, select });
      }

      await recordAdminAudit(transaction, authorization, bookcaseId ? updatePolicy : createPolicy, {
        entityId: bookcase.bookcaseId, previousData, newData: bookcase,
      });
      return { bookcase };
    }, { isolationLevel: 'ReadCommitted', maxWait: 2000, timeout: 5000 });
  } catch (error) {
    if (isResolutionLockBusy(error) || ['P2028', 'P2034'].includes(error.code)) return { outcome: 'busy' };
    throw error;
  }
}
