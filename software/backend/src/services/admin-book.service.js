import { recordAdminAudit } from './admin-audit.js';
import { authorizeAdminTransaction } from './admin-sessions.js';
import { isResolutionLockBusy } from './resolution-locks.js';

const fields = {
  bookId: { type: 'uuid' },
  title: { type: 'text' },
  author: { type: 'text' },
  isbn: { type: 'text', nullable: true },
};
const select = { bookId: true, title: true, author: true, isbn: true };
const createPolicy = { entityType: 'book', operation: 'create', idField: 'bookId', fields };
const updatePolicy = { ...createPolicy, operation: 'update' };

export async function createAuditedBook(transaction, authorization, data) {
  const book = await transaction.book.create({ data, select });
  await recordAdminAudit(transaction, authorization, createPolicy, {
    entityId: book.bookId, previousData: null, newData: book,
  });
  return book;
}

export async function saveBookMetadata(context, data, bookId) {
  const { prisma } = await import('../config/database.js');
  try {
    return await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT set_config('lock_timeout', '2s', true)`;
      const authorization = await authorizeAdminTransaction(transaction, context);
      if (!authorization) return { outcome: 'unauthorized' };

      let previousData = null;
      let book;
      if (bookId) {
        // This lock serializes metadata writers while remaining compatible with FK key-share locks.
        const [locked] = await transaction.$queryRaw`
          SELECT book_id FROM books WHERE book_id = ${bookId}::uuid FOR NO KEY UPDATE
        `;
        if (!locked) return { outcome: 'missing' };
        const where = { bookId };
        previousData = await transaction.book.findUniqueOrThrow({ where, select });
        if (Object.entries(data).every(([key, value]) => previousData[key] === value)) return { book: previousData };
        book = await transaction.book.update({ where, data, select });
      } else return { book: await createAuditedBook(transaction, authorization, data) };

      await recordAdminAudit(transaction, authorization, bookId ? updatePolicy : createPolicy, {
        entityId: book.bookId, previousData, newData: book,
      });
      return { book };
    }, { isolationLevel: 'ReadCommitted', maxWait: 2000, timeout: 5000 });
  } catch (error) {
    if (isResolutionLockBusy(error) || ['P2028', 'P2034'].includes(error.code)) return { outcome: 'busy' };
    throw error;
  }
}
