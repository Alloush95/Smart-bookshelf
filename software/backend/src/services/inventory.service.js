import { createHash } from 'node:crypto';
import { effectiveDeviceStatus } from './device.service.js';

const searchableFields = ['title', 'author', 'isbn'];
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const idPattern = new RegExp(`^${uuid}$`, 'i');
const cursorPayload = new RegExp(`^1:(${uuid}):([a-f0-9]{64})$`);
const bookFields = { title: true, author: true, isbn: true };
const bookMetadata = { bookId: true, ...bookFields };
const activeCopyStatus = { not: 'archived' };
const copyFields = {
  copyId: true,
  bookId: true,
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
};
const copyWithBook = { ...copyFields, book: { select: bookFields } };
const sectionSummary = {
  sectionId: true,
  position: true,
  side: true,
  currentWeightGrams: true,
  weightMeasuredAt: true,
  copies: {
    where: { status: activeCopyStatus },
    orderBy: { copyId: 'asc' },
    select: { copyId: true, bookId: true, status: true, book: { select: { title: true } } },
  },
};
const bookcaseHierarchy = {
  bookcaseId: true,
  name: true,
  shelves: {
    orderBy: { shelfNumber: 'asc' },
    select: {
      shelfId: true,
      shelfNumber: true,
      sections: {
        orderBy: { position: 'asc' },
        select: sectionSummary,
      },
    },
  },
};

export const bookcasesCursorScope = '\0bookcases';

export function isInventoryId(value) {
  return value.length === 36 && idPattern.test(value);
}

function cursorFingerprint(scope) {
  return createHash('sha256').update(scope).digest('hex');
}

export function encodeCursor(id, scope) {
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

export function copiesCursorScope({ bookId, sectionId, status }) {
  return `\0copies:${JSON.stringify([bookId, sectionId, status])}`;
}

export function sectionCopiesCursorScope(sectionId) {
  return `\0section-copies:${sectionId}`;
}

function weightInGrams(weight) {
  return weight === null ? null : Number(weight);
}

function serializeCopy({ section, registeredWeight, ...copy }) {
  return {
    ...copy,
    registeredWeight: Number(registeredWeight),
    archive: { archivedAt: null, archivedByAdminId: null, reason: null },
    section: {
      bookcaseId: section.shelf.bookcase.bookcaseId,
      bookcaseName: section.shelf.bookcase.name,
      shelfNumber: section.shelf.shelfNumber,
      side: section.side,
      currentWeightGrams: weightInGrams(section.currentWeightGrams),
      weightMeasuredAt: section.weightMeasuredAt,
    },
  };
}

function copyPage(copies, limit, scope) {
  const page = copies.slice(0, limit);
  return {
    items: page.map(serializeCopy),
    nextCursor: copies.length > limit ? encodeCursor(page.at(-1).copyId, scope) : null,
  };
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
        select: copyFields,
      },
    },
  });
  if (!book) return null;

  const { copies, ...metadata } = book;
  return copyPage(copies.map((copy) => ({ ...copy, book: metadata })), limit, bookCopiesCursorScope(bookId));
}

export async function listCopies({ filters, limit, afterCopyId }) {
  const { prisma } = await import('../config/database.js');
  const { bookId, sectionId, status } = filters;
  const copies = await prisma.bookCopy.findMany({
    where: {
      bookId,
      sectionId,
      status: { ...activeCopyStatus, equals: status },
      copyId: afterCopyId ? { gt: afterCopyId } : undefined,
    },
    orderBy: { copyId: 'asc' },
    take: limit + 1,
    select: copyWithBook,
  });
  return copyPage(copies, limit, copiesCursorScope(filters));
}

export async function findCopy(copyId) {
  const { prisma } = await import('../config/database.js');
  const copy = await prisma.bookCopy.findUnique({
    where: { copyId, status: activeCopyStatus },
    select: copyWithBook,
  });
  return copy === null ? null : serializeCopy(copy);
}

export async function findCopyLocation(copyId) {
  const { prisma } = await import('../config/database.js');
  const copy = await prisma.bookCopy.findUnique({
    where: { copyId, status: activeCopyStatus },
    select: { copyId: true, book: { select: bookMetadata }, sectionId: true, status: true },
  });
  // Section readings and device status do not verify an individual copy.
  return copy === null ? null : { ...copy, lastVerifiedAt: null };
}

function serializeSection({ copies, currentWeightGrams, ...section }) {
  return {
    ...section,
    currentWeightGrams: weightInGrams(currentWeightGrams),
    copies: copies.map(({ book, ...copy }) => ({ ...copy, title: book.title })),
  };
}

function serializeBookcase({ shelves, ...bookcase }) {
  return {
    ...bookcase,
    shelves: shelves.map(({ sections, ...shelf }) => ({
      ...shelf,
      sections: sections.map(serializeSection),
    })),
  };
}

export async function listBookcases({ limit, afterBookcaseId }) {
  const { prisma } = await import('../config/database.js');
  const bookcases = await prisma.bookcase.findMany({
    where: afterBookcaseId ? { bookcaseId: { gt: afterBookcaseId } } : undefined,
    orderBy: { bookcaseId: 'asc' },
    take: limit + 1,
    select: bookcaseHierarchy,
  });
  const page = bookcases.slice(0, limit);
  return {
    items: page.map(serializeBookcase),
    nextCursor: bookcases.length > limit ? encodeCursor(page.at(-1).bookcaseId, bookcasesCursorScope) : null,
  };
}

export async function findBookcase(bookcaseId) {
  const { prisma } = await import('../config/database.js');
  const bookcase = await prisma.bookcase.findUnique({
    where: { bookcaseId },
    select: bookcaseHierarchy,
  });
  return bookcase === null ? null : serializeBookcase(bookcase);
}

function deviceSummary(devices, type, now) {
  const device = devices.find((record) => record.type === type);
  return device ? {
    status: device.status,
    effectiveStatus: effectiveDeviceStatus(device, now),
    lastSeenAt: device.lastSeenAt,
  } : null;
}

export async function findSection(sectionId) {
  const { prisma } = await import('../config/database.js');
  const section = await prisma.section.findUnique({
    where: { sectionId },
    select: {
      ...sectionSummary,
      maxWeightGrams: true,
      shelf: {
        select: {
          shelfId: true,
          shelfNumber: true,
          bookcase: { select: { bookcaseId: true, name: true } },
        },
      },
      devices: {
        where: { retiredAt: null },
        select: { type: true, status: true, lastSeenAt: true },
      },
    },
  });
  if (section === null) return null;

  const { shelf: { bookcase, ...shelf }, devices, maxWeightGrams, ...summary } = section;
  const { sectionCapacity } = await import('./section-capacity.service.js');
  const capacity = maxWeightGrams ? (await sectionCapacity(prisma, section)).view : undefined;
  const now = new Date();
  return {
    ...serializeSection(summary),
    ...(capacity && { capacity }),
    bookcase,
    shelf,
    devices: {
      weightSensor: deviceSummary(devices, 'weight_sensor', now),
      led: deviceSummary(devices, 'led', now),
    },
  };
}

export async function listSectionCopies({ sectionId, limit, afterCopyId }) {
  const { prisma } = await import('../config/database.js');
  const section = await prisma.section.findUnique({
    where: { sectionId },
    select: {
      copies: {
        where: { status: activeCopyStatus, copyId: afterCopyId ? { gt: afterCopyId } : undefined },
        orderBy: { copyId: 'asc' },
        take: limit + 1,
        select: copyWithBook,
      },
    },
  });
  return section === null ? null : copyPage(section.copies, limit, sectionCopiesCursorScope(sectionId));
}
