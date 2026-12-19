import {
  AVAILABLE,
  BORROWED,
  PENDING,
  COPY_LIMIT,
  MAX_WEIGHT,
  NOISE_LIMIT,
  WEIGHT_TOLERANCE,
  locationLabel,
  sectionLocation,
} from './bookshelf.js';

const STORAGE_KEY = 'smart-bookshelf-demo-v1';
const STORAGE_COLLECTIONS = ['books', 'bookcases', 'sections', 'borrowings', 'events'];
const seed = [
  ['Rich Dad Poor Dad', 'Robert Kiyosaki', 500, 1],
  ['Atomic Habits', 'James Clear', 350, 1],
  ['Clean Code', 'Robert C. Martin', 700, 1],
  ['The Alchemist', 'Paulo Coelho', 250, 2],
  ['Deep Work', 'Cal Newport', 410, 2],
  ['The Pragmatic Programmer', 'Andrew Hunt & David Thomas', 620, 3],
  ['Thinking, Fast and Slow', 'Daniel Kahneman', 460, 3],
  ['The Psychology of Money', 'Morgan Housel', 350, 4],
  ['Essentialism', 'Greg McKeown', 350, 4],
];

const now = () => new Date().toISOString();
const nextId = (items) => Math.max(0, ...items.map((item) => item.id)) + 1;
const weightOf = (books) => books.reduce((total, book) => total + book.weight_g, 0);
const asSection = (id, bookcase_id, shelf, side, weight_g = 0) => ({
  id,
  bookcase_id,
  shelf,
  side,
  weight_g,
  previous_g: weight_g,
  delta_g: 0,
  led_on: false,
  review: null,
});

function newDemo() {
  const sections = Array.from({ length: 6 }, (_, index) => {
    const id = index + 1;
    const total = seed.filter((book) => book[3] === id).reduce((sum, book) => sum + book[2], 0);
    return asSection(id, 1, Math.floor(index / 2) + 1, index % 2 ? 'B' : 'A', total);
  });
  return {
    books: seed.map(([title, author, weight_g, section_id], index) => ({
      book_id: index + 1,
      copy_id: 101 + index,
      title,
      author,
      isbn: '',
      weight_g,
      status: AVAILABLE,
      section_id,
    })),
    bookcases: [{ id: 1, name: 'Bookcase A' }],
    sections,
    borrowings: [],
    events: [
      {
        kind: 'System ready',
        text: 'Three shelves, two sections each. Nine demo copies initialized.',
        time: now(),
      },
    ],
  };
}

function loadDemo() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (saved && STORAGE_COLLECTIONS.every((key) => Array.isArray(saved[key])) && saved.sections.length) {
      return saved;
    }
  } catch {
    // The demo can run without browser storage.
  }
  return newDemo();
}

let data = loadDemo();
let admin = false;
const subscribers = new Set();

function sectionBooks(state, id) {
  return state.books.filter((book) => book.section_id === id && !book.archived);
}

function snapshot() {
  return {
    ...data,
    admin,
    books: data.books
      .filter((book) => !book.archived)
      .map(({ section_id, ...book }) => ({
        ...book,
        location: sectionLocation(
          data,
          data.sections.find((section) => section.id === section_id),
        ),
      })),
    pending: data.borrowings.filter((loan) => !loan.borrower_name && !loan.returned_at),
    events: admin ? data.events : [],
  };
}

let current = snapshot();

function publish() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    // Keep the current session usable if browser storage is unavailable.
  }
  current = snapshot();
  subscribers.forEach((listener) => listener());
}

function change(edit) {
  const next = structuredClone(data);
  const result = edit(next);
  data = next;
  publish();
  return result;
}

function log(state, kind, message) {
  state.events.unshift({ kind, text: message, time: now() });
  state.events = state.events.slice(0, 150);
}

function requireAdmin() {
  if (!admin) throw new Error('Sign in as the demo administrator.');
}

function findSection(state, id) {
  const section = state.sections.find((item) => item.id === id);
  if (!section) throw new Error('Section not found.');
  return section;
}

function setLed(state, section, on) {
  if (section.led_on === on) return;
  section.led_on = on;
  log(state, 'LED command', `${locationLabel(sectionLocation(state, section))}: ${on ? 'ON' : 'OFF'}.`);
}

function validateWeight(weight) {
  if (!Number.isSafeInteger(weight) || weight < 0 || weight > MAX_WEIGHT) {
    throw new Error('Enter a total between 0 and 100,000 g.');
  }
}

function setWeight(section, weight) {
  validateWeight(weight);
  section.previous_g = section.weight_g;
  section.delta_g = weight - section.weight_g;
  section.weight_g = weight;
}

function matchReading(candidates, target) {
  const examples = [];
  let count = 0;

  function visit(index, total, ids) {
    if (total > target + WEIGHT_TOLERANCE) return;
    if (ids.length && Math.abs(total - target) <= WEIGHT_TOLERANCE) {
      count += 1;
      if (examples.length < 4) examples.push(ids);
    }
    for (let next = index; next < candidates.length; next += 1) {
      const book = candidates[next];
      visit(next + 1, total + book.weight_g, [...ids, book.copy_id]);
    }
  }

  visit(0, 0, []);
  return { count, examples, candidate_ids: candidates.map((book) => book.copy_id) };
}

function finishMatch(state, section, ids, method) {
  const { delta_g, detected_at, candidate_ids } = section.review;
  const books = sectionBooks(state, section.id).filter((book) => ids.includes(book.copy_id));
  if (
    !books.length ||
    books.length !== ids.length ||
    ids.some((id) => !candidate_ids.includes(id)) ||
    Math.abs(weightOf(books) - Math.abs(delta_g)) > WEIGHT_TOLERANCE
  ) {
    throw new Error('Selected weights must match the measured change within tolerance.');
  }

  for (const book of books) {
    if (delta_g < 0) {
      book.status = PENDING;
      state.borrowings.push({
        id: nextId(state.borrowings),
        copy_id: book.copy_id,
        title: book.title,
        location: sectionLocation(state, section),
        borrower_name: null,
        removed_at: detected_at,
        confirmed_at: null,
        returned_at: null,
        removal_method: method,
      });
    } else {
      const loan = state.borrowings.find((item) => item.copy_id === book.copy_id && !item.returned_at);
      loan.returned_at = detected_at;
      loan.return_method = method;
      book.status = AVAILABLE;
    }
  }

  section.review = null;
  if (delta_g < 0) setLed(state, section, false);
  log(state, delta_g < 0 ? 'Removal matched' : 'Return matched', books.map((book) => book.title).join(' + '));
  return delta_g < 0
    ? 'Book removal detected. Enter the borrower name to confirm the loan.'
    : 'Return detected. Inventory and history updated.';
}

function addShelf(state, bookcaseId) {
  const shelves = state.sections.filter((section) => section.bookcase_id === bookcaseId);
  const shelf = Math.max(0, ...shelves.map((section) => section.shelf)) + 1;
  for (const side of ['A', 'B']) {
    state.sections.push(asSection(nextId(state.sections), bookcaseId, shelf, side));
  }
  log(state, 'Shelf added', `Shelf ${shelf} added with two sections.`);
}

function bookcaseName(name) {
  const value = name.trim();
  if (!value || value.length > 60) throw new Error('Enter a bookcase name of 1–60 characters.');
  return value;
}

export const mockApi = {
  subscribe(listener) {
    subscribers.add(listener);
    return () => subscribers.delete(listener);
  },
  getSnapshot: () => current,
  locate(sectionId) {
    return change((state) => {
      const target = findSection(state, sectionId);
      state.sections.forEach((section) => setLed(state, section, section.id === target.id));
    });
  },
  toggleLed(sectionId) {
    change((state) => {
      const section = findSection(state, sectionId);
      setLed(state, section, !section.led_on);
    });
  },
  applyReading(sectionId, weight) {
    return change((state) => {
      const section = findSection(state, sectionId);
      if (section.review) throw new Error('Resolve the existing weight event first.');
      validateWeight(weight);
      const delta = weight - section.weight_g;
      if (Math.abs(delta) <= NOISE_LIMIT) {
        log(state, 'Reading ignored', `${delta} g within noise threshold.`);
        return 'Small fluctuation ignored; stable total unchanged.';
      }

      setWeight(section, weight);
      const candidates = sectionBooks(state, sectionId).filter((book) =>
        delta < 0 ? book.status === AVAILABLE : book.status !== AVAILABLE,
      );
      const matches = matchReading(candidates, Math.abs(delta));
      section.review = { ...matches, delta_g: delta, previous_g: section.previous_g, detected_at: now() };
      log(state, 'Stable sensor reading', `${section.previous_g} → ${section.weight_g} g.`);
      if (matches.count === 1)
        return finishMatch(state, section, matches.examples[0], 'Automatic weight match');

      log(state, 'Weight event needs review', `${matches.count} matching combinations.`);
      return matches.count
        ? 'Several combinations fit. Select the actual books below.'
        : 'No matching books.';
    });
  },
  resolveReading(sectionId, ids) {
    return change((state) => {
      const section = findSection(state, sectionId);
      if (!section.review) throw new Error('This reading has already been resolved.');
      return finishMatch(state, section, ids, 'User-confirmed weight match');
    });
  },
  restoreReading(sectionId) {
    return change((state) => {
      const section = findSection(state, sectionId);
      if (!section.review) throw new Error('There is no reading to restore.');
      setWeight(section, section.review.previous_g);
      section.review = null;
      log(state, 'Reading restored', `Restored previous weight of ${section.weight_g} g.`);
      return 'Previous weight restored.';
    });
  },
  confirmBorrowing(id, { borrower_name }) {
    change((state) => {
      const name = borrower_name.trim();
      if (!name || name.length > 80) throw new Error('Enter a borrower name of 1–80 characters.');
      const loan = state.borrowings.find(
        (item) => item.id === id && !item.returned_at && !item.borrower_name,
      );
      if (!loan) throw new Error('This borrowing is no longer awaiting a name.');
      const book = state.books.find((item) => item.copy_id === loan.copy_id);
      loan.borrower_name = name;
      loan.confirmed_at = now();
      book.status = BORROWED;
      log(state, 'Borrowing confirmed', `Copy #${book.copy_id}.`);
    });
    return 'Borrowing confirmed. The record is now Borrowed.';
  },
  login({ email, access_code }) {
    if (email.trim().toLowerCase() !== 'admin@example.test' || access_code !== 'demo1234') {
      throw new Error('Incorrect demo administrator credentials.');
    }
    admin = true;
    publish();
  },
  signOut() {
    admin = false;
    publish();
  },
  reset() {
    requireAdmin();
    data = newDemo();
    admin = false;
    publish();
  },
  allLedsOff() {
    requireAdmin();
    change((state) => state.sections.forEach((section) => setLed(state, section, false)));
  },
  createBookcase(name) {
    requireAdmin();
    change((state) => {
      const id = nextId(state.bookcases);
      state.bookcases.push({ id, name: bookcaseName(name) });
      addShelf(state, id);
    });
  },
  renameBookcase(id, name) {
    requireAdmin();
    change((state) => {
      state.bookcases.find((bookcase) => bookcase.id === id).name = bookcaseName(name);
      log(state, 'Settings', 'Bookcase renamed.');
    });
  },
  createShelf(id) {
    requireAdmin();
    change((state) => addShelf(state, id));
  },
  saveCopy(copyId, values) {
    requireAdmin();
    return change((state) => {
      const section = findSection(state, values.section_id);
      const copy = state.books.find((book) => book.copy_id === copyId && !book.archived);
      const source = copy && findSection(state, copy.section_id);
      const weight = copy ? values.weight_g : values.total_g - section.weight_g;
      const title = values.title.trim();
      const author = values.author.trim();
      const isbn = values.isbn.trim();
      if (!title || !author || !Number.isSafeInteger(weight) || weight < 20 || weight > 10_000) {
        throw new Error('Enter a title, an author and a copy weight between 20 and 10,000 g.');
      }
      if (
        (copyId && !copy) ||
        (copy && (copy.status !== AVAILABLE || source.review)) ||
        section.review ||
        (source !== section && sectionBooks(state, section.id).length >= COPY_LIMIT)
      ) {
        throw new Error('The selected copy or section is unavailable for editing.');
      }
      if (source && source !== section) setWeight(source, source.weight_g - copy.weight_g);
      setWeight(section, section.weight_g + weight - (source === section ? copy.weight_g : 0));
      const existing = state.books.find(
        (book) =>
          book.title.toLowerCase() === title.toLowerCase() &&
          book.author.toLowerCase() === author.toLowerCase() &&
          book.isbn === isbn,
      );
      const details = {
        book_id: existing?.book_id ?? Math.max(0, ...state.books.map((book) => book.book_id)) + 1,
        title,
        author,
        isbn,
        weight_g: weight,
        section_id: section.id,
      };
      const result = copy ?? {
        copy_id: Math.max(100, ...state.books.map((book) => book.copy_id)) + 1,
        status: AVAILABLE,
      };
      Object.assign(result, details);
      if (!copy) state.books.push(result);
      log(state, copy ? 'Copy updated' : 'Copy registered', `#${result.copy_id} · ${title} · ${weight} g.`);
      return result.copy_id;
    });
  },
  archiveCopy(id) {
    requireAdmin();
    change((state) => {
      const copy = state.books.find((book) => book.copy_id === id && !book.archived);
      if (!copy || copy.status !== AVAILABLE) throw new Error('Only available copies can be removed.');
      const section = findSection(state, copy.section_id);
      if (section.review) throw new Error('Resolve the section’s weight reading first.');
      setWeight(section, section.weight_g - copy.weight_g);
      copy.archived = true;
      log(state, 'Copy archived', `#${id} · ${copy.title}.`);
    });
  },
};
