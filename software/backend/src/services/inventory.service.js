import { createHash } from 'node:crypto';

const searchableFields = ['title', 'author', 'isbn'];
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const bookIdPattern = new RegExp(`^${uuid}$`, 'i');
const cursorPayload = new RegExp(`^1:(${uuid}):([a-f0-9]{64})$`);
const bookFields = { title: true, author: true, isbn: true };
const bookMetadata = { bookId: true, ...bookFields };
const activeCopyStatus = { not: 'archived' };

export function isBookId(value) {
  return value.length === 36 && bookIdPattern.test(value);
}

function cursorFingerprint(scope) {
  return createHash('sha256').update(scope).digest('hex');
}

function encodeCursor(id, scope) {
  return Buffer.from(`1:${id}:${cursorFingerprint(scope)}`).toString('base64url');
}

export function decodeCursor(cursor, scope) {
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(cursor)) return null;
  const decoded = Buffer.from(cursor, 'base64url');
  if (decoded.toString('base64url') !== cursor) return null;
  const match = cursorPayload.exec(decoded.toString('utf8'));
  return match && match[2] === cursorFingerprint(scope) ? match[1] : null;
}

export function bookCopiesCursorScope(bookId) {
  // The null separator cannot occur in a valid catalog search.
  return `\0book-copies:${bookId}`;
}

export async function listBooks({ search, limit, afterBookId }) {
  const { prisma } = await import('../config/database.js');
  // Prisma's PostgreSQL contains filter uses LIKE patterns.
  const literalSearch = search.replace(/[\\%_]/g, '\\$&');
  const books = await prisma.book.findMany({
    where: {
      bookId: afterBookId ? { gt: afterBookId } : undefined,
      OR: search
        ? searchableFields.map((field) => ({ [field]: { contains: literalSearch, mode: 'insensitive' } }))
        : undefined,
    },
    orderBy: { bookId: 'asc' },
    take: limit + 1,
    select: {
      ...bookMetadata,
      copies: {
        where: { status: activeCopyStatus },
        orderBy: { copyId: 'asc' },
        select: { copyId: true, sectionId: true, status: true },
      },
    },
  });
  const page = books.slice(0, limit);
  return {
    items: page.map(({ copies, ...book }) => ({
      ...book,
      availability: {
        availableCopies: copies.filter(({ status }) => status === 'available').length,
        activeCopies: copies.length,
      },
      copies,
    })),
    nextCursor: books.length > limit ? encodeCursor(page.at(-1).bookId, search) : null,
  };
}

export async function findBook(bookId) {
  const { prisma } = await import('../config/database.js');
  return prisma.book.findUnique({ where: { bookId }, select: bookMetadata });
}

export async function listBookCopies({ bookId, limit, afterCopyId }) {
  const { prisma } = await import('../config/database.js');
  const book = await prisma.book.findUnique({
    where: { bookId },
    select: {
      ...bookFields,
      copies: {
        where: {
          status: activeCopyStatus,
          copyId: afterCopyId ? { gt: afterCopyId } : undefined,
        },
        orderBy: { copyId: 'asc' },
        take: limit + 1,
        select: {
          copyId: true,
          sectionId: true,
          registeredWeight: true,
          status: true,
          section: {
            select: {
              side: true,
              currentWeightGrams: true,
              weightMeasuredAt: true,
              shelf: {
                select: {
                  shelfNumber: true,
                  bookcase: { select: { bookcaseId: true, name: true } },
                },
              },
            },
          },
        },
      },
    },
  });
  if (!book) return null;

  const { copies, ...metadata } = book;
  const page = copies.slice(0, limit);
  return {
    items: page.map(({ section, registeredWeight, ...copy }) => ({
      ...copy,
      bookId,
      book: metadata,
      registeredWeight: Number(registeredWeight),
      archive: { archivedAt: null, archivedByAdminId: null, reason: null },
      section: {
        bookcaseId: section.shelf.bookcase.bookcaseId,
        bookcaseName: section.shelf.bookcase.name,
        shelfNumber: section.shelf.shelfNumber,
        side: section.side,
        currentWeightGrams: section.currentWeightGrams === null ? null : Number(section.currentWeightGrams),
        weightMeasuredAt: section.weightMeasuredAt,
      },
    })),
    nextCursor: copies.length > limit ? encodeCursor(page.at(-1).copyId, bookCopiesCursorScope(bookId)) : null,
  };
}
