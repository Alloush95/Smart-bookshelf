const sideLabel = (side) => ({ left: 'A', right: 'B' })[side] ?? side;

export function toLocation(sectionId, section) {
  return (
    section && {
      bookcase: section.bookcaseName,
      shelf: section.shelfNumber,
      section: sideLabel(section.side),
      section_id: sectionId,
    }
  );
}

function toBorrowing(item, copies) {
  const copy = copies.get(item.copyId);
  return {
    id: item.borrowingId,
    eventId: item.weightEventId,
    copy_id: item.copyId,
    title: item.book?.title ?? copy?.book.title ?? 'Unknown book',
    location: toLocation(item.sectionId ?? copy?.sectionId, item.section ?? copy?.section),
    borrower_name: item.borrowerName ?? null,
    removed_at: item.removedAt,
    returned_at: item.returnedAt,
    lifecycle: item.lifecycleStatus,
  };
}

export function toInventory(copies, bookcases, pending, history, catalogue) {
  const copyById = new Map(copies.map((copy) => [copy.copyId, copy]));
  // The hierarchy already includes every active assignment. Enrich it with the
  // current detail page without fetching every copy just to draw the shelves.
  const sections = bookcases.flatMap((b) => b.shelves.flatMap((s) => s.sections));
  if (sections.length && sections.every((section) => Array.isArray(section.copies))) {
    copies = bookcases.flatMap((b) =>
      b.shelves.flatMap((s) =>
        s.sections.flatMap((section) =>
          section.copies.map((summary) => {
            const detail = copyById.get(summary.copyId);
            return {
              ...summary,
              sectionId: section.sectionId,
              registeredWeight: detail?.registeredWeight,
              book: { ...detail?.book, title: summary.title },
              section: { bookcaseName: b.name, shelfNumber: s.shelfNumber, side: section.side },
            };
          }),
        ),
      ),
    );
    copyById.clear();
    for (const copy of copies) copyById.set(copy.copyId, copy);
  }
  const weightEvents = pending.filter((item) => item.type === 'weight_event');
  const reviewSections = new Set(weightEvents.map((event) => event.sectionId));
  return {
    catalogue,
    books: copies
      .filter((copy) => copy.status !== 'archived')
      .map((copy) => ({
        book_id: copy.bookId,
        copy_id: copy.copyId,
        title: copy.book.title,
        author: copy.book.author,
        isbn: copy.book.isbn ?? '',
        weight_g: copy.registeredWeight,
        status: copy.status,
        location: toLocation(copy.sectionId, copy.section),
      })),
    bookcases: bookcases.map(({ bookcaseId, name, shelves }) => ({ id: bookcaseId, name, shelves })),
    sections: bookcases.flatMap((bookcase) =>
      bookcase.shelves.flatMap((shelf) =>
        shelf.sections.map((section) => ({
          id: section.sectionId,
          bookcase_id: bookcase.bookcaseId,
          shelf: shelf.shelfNumber,
          side: sideLabel(section.side),
          weight_g: section.currentWeightGrams,
          measured_at: section.weightMeasuredAt,
          led_on: null,
          copies: section.copies,
          review: reviewSections.has(section.sectionId),
        })),
      ),
    ),
    pending: pending.filter((item) => item.type === 'borrowing').map((item) => toBorrowing(item, copyById)),
    weightEvents,
    borrowings: history
      .map((item) => toBorrowing(item, copyById))
      .sort((a, b) => Date.parse(a.removed_at) - Date.parse(b.removed_at)),
  };
}
