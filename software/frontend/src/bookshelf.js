export const WEIGHT_TOLERANCE = 5;
export const NOISE_LIMIT = 3;
export const COPY_LIMIT = 16;
export const MAX_WEIGHT = 100_000;
export const AVAILABLE = 'available';
export const BORROWED = 'borrowed';
export const PENDING = 'awaiting_borrower_name';

export function sectionLocation(state, section) {
  return {
    bookcase: state.bookcases.find((bookcase) => bookcase.id === section.bookcase_id).name,
    shelf: section.shelf,
    section: section.side,
    section_id: section.id,
  };
}

export function locationLabel(location) {
  if (!location) return 'Location unavailable';
  return `${location.bookcase} · Shelf ${location.shelf} · ${location.section}`;
}
