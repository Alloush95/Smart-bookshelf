import { api, demoMode } from './api.js';
import { usePage, CopyFilters, Detail } from './Browse.jsx';
import { toInventory } from './backendInventory.js';
import { Fragment, useState, useEffect } from 'react';
import {
  AVAILABLE,
  BORROWED,
  PENDING,
  MAX_WEIGHT,
  NOISE_LIMIT,
  WEIGHT_TOLERANCE,
  locationLabel,
  sectionLocation,
} from './bookshelf.js';

const labels = {
  [AVAILABLE]: 'Available',
  [BORROWED]: 'Borrowed',
  [PENDING]: 'Awaiting borrower name',
};
const statusStyles = {
  [AVAILABLE]: 'Available',
  [BORROWED]: 'Borrowed',
  [PENDING]: 'Unidentified_Removal',
};
const colors = ['#815139', '#436650', '#385b78', '#865e7e', '#a57638', '#42566b'];
function color(id) {
  const index =
    typeof id === 'number' ? id - 101 : [...id].reduce((sum, char) => sum + char.charCodeAt(0), 0);
  return colors[Math.abs(index) % colors.length];
}
const weight = (value) => (value == null ? '—' : `${value} g`);
const ledLabel = (value) => (value == null ? 'unknown' : value ? 'ON' : 'OFF');
export const grams = (value) => `${value > 0 ? '+' : ''}${value} g`;
export const formatDate = (value) =>
  new Date(value).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

export function Status({ status, children }) {
  return <span className={`state ${statusStyles[status]}`}>{children ?? labels[status]}</span>;
}

export function BookCollection({
  books,
  state,
  sections,
  selection,
  selectBook,
  query,
  setQuery,
  filter,
  setFilter,
  locating,
  notice,
}) {
  const term = query.trim().toLowerCase();
  const [sectionId, setSection] = useState('');
  const [bookId, setBook] = useState('');
  const status = filter === 'all' ? '' : filter;
  const byTitle = Boolean(term || !(status || sectionId || bookId));
  const page = usePage(
    byTitle ? api.cataloguePage : api.copyPage,
    byTitle ? { q: query.trim(), sectionId, bookId, status } : { sectionId, bookId, status },
    state.revision,
    state.invalidation,
    !demoMode,
    [sectionId, bookId, status].join(':'),
  );
  const titles = byTitle ? page.items : [];
  const assignments = new Map(books.map((copy) => [copy.copy_id, copy]));
  const withoutCopies =
    !demoMode && !sectionId && !status && !bookId
      ? titles.filter((book) => book.availability.activeCopies === 0)
      : [];
  const matches = demoMode
    ? books.filter(
        (book) =>
          (!status || book.status === status) &&
          [book.title, book.author, book.isbn, locationLabel(book.location)].some((value) =>
            value.toLowerCase().includes(term),
          ),
      )
    : byTitle
      ? titles.flatMap((title) =>
          title.copies
            .filter(
              (copy) =>
                (!status || copy.status === status) &&
                (!sectionId || copy.sectionId === sectionId) &&
                (!bookId || title.bookId === bookId),
            )
            .map((copy) => {
              const assigned = assignments.get(copy.copyId);
              const section = sections.find((item) => item.id === copy.sectionId);
              return {
                ...assigned,
                book_id: title.bookId,
                copy_id: copy.copyId,
                title: title.title,
                author: title.author,
                status: copy.status,
                location: section ? sectionLocation(state, section) : assigned?.location,
              };
            }),
        )
      : toInventory(page.items, [], [], [], []).books;
  return (
    <section className="card">
      <div className="sectionhead">
        <h2>Book collection</h2>
        <span className="tiny">
          {matches.length} {matches.length === 1 ? 'copy' : 'copies'}
        </span>
      </div>
      <div className="search">
        <input
          type="search"
          placeholder="Search title, author or ISBN"
          aria-label="Search books"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <select
          aria-label="Filter by status"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        >
          <option value="all">All statuses</option>
          {Object.entries(labels).map(([value, name]) => (
            <option key={value} value={value}>
              {name}
            </option>
          ))}
        </select>
      </div>
      {!demoMode && <CopyFilters {...{ state, sectionId, setSection, bookId, setBook }} />}
      {(locating || notice) && (
        <p className="notice" role="status">
          {locating ? 'Sending locate command…' : notice}
        </p>
      )}
      <div className="results">
        {matches.map((book) => (
          <div className={`bookrow ${selection === book.copy_id ? 'selected' : ''}`} key={book.copy_id}>
            <div className="cover" style={{ background: color(book.copy_id) }} aria-hidden="true">
              {book.title
                .split(/\s+/)
                .slice(0, 3)
                .map((word) => word[0])
                .join('')}
            </div>
            <div className="booktext">
              <strong>{book.title}</strong>
              <div className="meta">
                {book.author} · {locationLabel(book.location)}
                {book.weight_g != null && ' · ' + weight(book.weight_g)}
              </div>
              <Status status={book.status} />
              {!demoMode && (
                <Detail kind="copy" id={book.copy_id} revision={state.revision} label="Book and copies" />
              )}
              {sections.find((section) => section.id === book.location?.section_id)?.review && (
                <span className="warning"> · Section unresolved</span>
              )}
            </div>
            <button
              type="button"
              className="secondary rowbtn"
              aria-label={`${book.status === AVAILABLE ? 'Locate' : 'View'} ${book.title}`}
              disabled={book.status === AVAILABLE && (locating || !book.location)}
              onClick={() => selectBook(book, book.status === AVAILABLE)}
            >
              {book.status === AVAILABLE ? 'Locate ↗' : 'View'}
            </button>
          </div>
        ))}
        {withoutCopies.map((book) => (
          <div key={book.bookId}>
            {book.title} · {book.author} · No active copies
            <Detail kind="book" id={book.bookId} revision={state.revision} />
          </div>
        ))}
        {!matches.length && !withoutCopies.length && !demoMode && !page.loading && !page.error && (
          <div className="nothing">No matches on this page.</div>
        )}
        {demoMode && !matches.length && <div className="nothing">No matching books.</div>}
      </div>
      {!demoMode && page.controls}
    </section>
  );
}

export function History({ state }) {
  const [params, setParams] = useState({});
  const [error, setError] = useState('');
  const page = usePage(api.historyPage, params, state.revision, state.invalidation);
  const loans = page.items
    .map((item) => ({
      id: item.borrowingId,
      copy_id: item.copyId,
      title: item.book.title,
      borrower_name: item.borrowerName,
      removed_at: item.removedAt,
      returned_at: item.returnedAt,
      lifecycle: item.lifecycleStatus,
      location: state.books.find((copy) => copy.copy_id === item.copyId)?.location,
    }))
    .reverse();
  return (
    <>
      <form
        className="browse-filters"
        onReset={() => {
          setParams({});
          setError('');
        }}
        onSubmit={(event) => {
          event.preventDefault();
          const fields = new FormData(event.currentTarget);
          const copyId = fields.get('copyId').trim();
          const from = fields.get('from') && new Date(fields.get('from')).toISOString();
          const to = fields.get('to') && new Date(fields.get('to')).toISOString();
          if (from && to && from >= to) {
            setError('The end must be later than the start.');
            return;
          }
          setError('');
          setParams({ copyId, from, to });
        }}
      >
        <label>
          Copy ID
          <input name="copyId" list="copy-list" placeholder="All copies" />
        </label>
        <datalist id="copy-list">
          {state.books.map((copy) => (
            <option key={copy.copy_id} value={copy.copy_id}>
              {copy.title}
            </option>
          ))}
        </datalist>
        <label>
          From (local)
          <input name="from" type="datetime-local" />
        </label>
        <label>
          Before (local)
          <input name="to" type="datetime-local" />
        </label>
        <button className="secondary">Filter loans</button>
        <button type="reset" className="secondary">
          Clear
        </button>
      </form>
      {error && <p role="alert">{error}</p>}
      {!page.loading &&
        !page.error &&
        (loans.length ? <LoanTable loans={loans} revision={state.revision} /> : <p>No matching loans.</p>)}
      {page.controls}
    </>
  );
}

export function LoanTable({ loans, revision }) {
  if (!loans.length) {
    return (
      <div className="nothing">
        No borrowing records yet. Removing a book creates a pending removal record.
      </div>
    );
  }
  return (
    <div className="tablewrap">
      <table>
        <thead>
          <tr>
            <th>Book / copy</th>
            <th>Borrower (unverified)</th>
            <th>Removed / borrowed</th>
            <th>Returned</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {[...loans].reverse().map((loan) => (
            <tr key={loan.id}>
              <td>
                {loan.title}
                <br />
                <span className="tiny">
                  #{loan.copy_id} · {locationLabel(loan.location)}
                </span>
                {!demoMode && <Detail kind="loan" id={loan.id} revision={revision} label="Loan details" />}
              </td>
              <td>{loan.borrower_name || 'Not provided'}</td>
              <td>{formatDate(loan.removed_at)}</td>
              <td>{loan.returned_at ? formatDate(loan.returned_at) : '—'}</td>
              <td>
                {loan.lifecycle === 'cancelled' ? (
                  'Cancelled'
                ) : loan.returned_at ? (
                  <Status status={AVAILABLE}>
                    {loan.borrower_name ? 'Returned' : 'Returned · unconfirmed'}
                  </Status>
                ) : (
                  <Status status={loan.borrower_name ? BORROWED : PENDING} />
                )}
                <br />
                <span className="tiny">{loan.returned_at ? loan.return_method : loan.removal_method}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ShelfPreview({ state, selectedId, selectSection }) {
  const presentBySection = new Map();
  for (const book of state.books) {
    if (book.status !== AVAILABLE || !book.location) continue;
    const id = book.location.section_id;
    if (!presentBySection.has(id)) presentBySection.set(id, []);
    presentBySection.get(id).push(book);
  }
  const lit = state.sections.filter((section) => section.led_on).length;
  return (
    <section className="card">
      <div className="sectionhead">
        <h2>Live shelf preview</h2>
        <span className="tiny">
          {new Set(state.sections.map((section) => `${section.bookcase_id}:${section.shelf}`)).size} shelves ·{' '}
          {state.sections.length} sections
        </span>
      </div>
      <p className="tiny">
        Each shelf has two sections. Select a section to inspect it or locate a book to light up its section.
      </p>
      <div className="shelf">
        {state.bookcases.map((bookcase) => {
          const sections = state.sections.filter((section) => section.bookcase_id === bookcase.id);
          const shelves = [...new Set(sections.map((section) => section.shelf))];
          return (
            <Fragment key={bookcase.id}>
              <div className="cabinet-label">{bookcase.name}</div>
              {shelves.map((shelf) => (
                <div className="shelf-level" key={shelf}>
                  <div className="level-label">Shelf {shelf}</div>
                  <div className="section-pair">
                    {sections
                      .filter((section) => section.shelf === shelf)
                      .map((section) => {
                        const present = presentBySection.get(section.id) ?? [];
                        const led = ledLabel(section.led_on);
                        return (
                          <button
                            type="button"
                            key={section.id}
                            onClick={() => selectSection(section.id)}
                            className={`slot ${section.id === selectedId ? 'active' : ''} ${section.review ? 'unresolved' : ''}`}
                            aria-pressed={section.id === selectedId}
                            aria-label={`${locationLabel(sectionLocation(state, section))}, ${weight(section.weight_g)}, LED ${led}`}
                          >
                            <span className="slotname">Section {section.side}</span>
                            <span className="ceiling-light">
                              <span className={`led ${section.led_on ? 'on' : ''}`} />
                              <span className="light-label">LED {led}</span>
                            </span>
                            <span className={`physical ${section.led_on ? 'lit' : ''}`}>
                              {present.slice(0, 12).map((book) => (
                                <span
                                  className="spine"
                                  key={book.copy_id}
                                  style={{ background: color(book.copy_id) }}
                                  title={book.title}
                                >
                                  <span>{book.title}</span>
                                </span>
                              ))}
                              {!present.length && <span className="empty">Empty</span>}
                            </span>
                            <span className="rail" />
                            <span
                              className="sensor-base"
                              title="Shared weight sensor beneath the book platform"
                            >
                              <span className="sensor-bar" />
                            </span>
                            <span className="ledarea">
                              <span className="slotweight">{weight(section.weight_g)}</span>
                              <span className="tiny">
                                {present.length} registered present{section.review ? ' · Check weight' : ''}
                              </span>
                            </span>
                          </button>
                        );
                      })}
                  </div>
                </div>
              ))}
            </Fragment>
          );
        })}
      </div>
      <div className="shelf-caption tiny">
        <span>● One LED + one weight sensor per section</span>
        <span>{demoMode && (lit ? `${lit} LED on` : 'All LEDs off')}</span>
      </div>
    </section>
  );
}

function CopyOptions({ books }) {
  return books.map((book) => (
    <option value={book.copy_id} key={book.copy_id}>
      {book.title} ({weight(book.weight_g)} · #{book.copy_id})
    </option>
  ));
}

function SimulateCopy({ books, selectedCopy, label, action, className, simulate }) {
  return (
    <form
      className="sim-grid"
      onSubmit={(event) => {
        event.preventDefault();
        const id = Number(new FormData(event.currentTarget).get('copy'));
        const copy = books.find((book) => book.copy_id === id);
        if (copy) simulate(copy.weight_g);
      }}
    >
      <label className="field">
        {label}
        <select
          name="copy"
          disabled={!books.length}
          key={selectedCopy}
          defaultValue={
            books.some((book) => book.copy_id === selectedCopy) ? selectedCopy : books[0]?.copy_id
          }
        >
          <CopyOptions books={books} />
        </select>
      </label>
      <button className={className} disabled={!books.length}>
        {action}
      </button>
    </form>
  );
}

function HardwareSimulator({ section, available, missing, selectedCopy, apply }) {
  return (
    <>
      <div className="hint">
        The sensor monitors all books in this section. Simulate a physical change to detect a removal or
        return by weight.
      </div>
      <div className="eyebrow">Hardware simulator</div>
      <SimulateCopy
        books={available}
        selectedCopy={selectedCopy}
        label="Physical book to remove"
        action="Simulate removal"
        className="primary"
        simulate={(weight) => apply(section.weight_g - weight)}
      />
      <SimulateCopy
        books={missing}
        selectedCopy={selectedCopy}
        label="Physical book to return"
        action="Simulate return"
        className="secondary"
        simulate={(weight) => apply(section.weight_g + weight)}
      />
      <form
        className="sim-grid"
        onSubmit={(event) => {
          event.preventDefault();
          apply(Number(new FormData(event.currentTarget).get('reading')));
        }}
      >
        <label className="field">
          New total sensor reading (g)
          <input
            key={section.weight_g}
            name="reading"
            type="number"
            min="0"
            max={MAX_WEIGHT}
            step="1"
            defaultValue={section.weight_g}
            required
          />
        </label>
        <button className="secondary">Apply reading</button>
      </form>
      <div className="actions">
        <button className="ghost" onClick={() => apply(section.weight_g + 2)}>
          Simulate noise (+2 g)
        </button>
        <button className="ghost" onClick={() => apply(section.weight_g + 123)}>
          Simulate unexpected +123 g
        </button>
      </div>
      <p className="sim-note">
        The simulator sends the total section weight. Apply a raw total to test changes involving multiple
        books.
      </p>
    </>
  );
}

function ReviewReading({ review, books, sectionId, run }) {
  return (
    <>
      <div className="warnbox">
        <b>{review.count ? 'Ambiguous weight change' : 'Unmatched weight change'}</b>
        <br />
        {grams(review.delta_g)} ·{' '}
        {review.count
          ? `${review.count} possible combinations. Select the actual ${review.delta_g < 0 ? 'removed' : 'returned'} books.`
          : 'No registered combination fits. The shelf shows the last known inventory.'}
      </div>
      {review.count > 0 && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const ids = new FormData(event.currentTarget).getAll('candidate').map(Number);
            run(() => api.resolveReading(sectionId, ids));
          }}
        >
          <div className="section-books">
            {books
              .filter((book) => review.candidate_ids.includes(book.copy_id))
              .map((book) => (
                <label className="candidate" key={book.copy_id}>
                  <input type="checkbox" name="candidate" value={book.copy_id} />
                  {book.title}
                  {book.weight_g != null && ' · ' + weight(book.weight_g)} · #{book.copy_id}
                </label>
              ))}
          </div>
          <div className="actions">
            <button className="primary">Confirm selected books</button>
          </div>
          <p className="tiny">
            {review.examples.map((ids) => (
              <Fragment key={ids.join('-')}>
                {ids.map((id) => books.find((book) => book.copy_id === id).title).join(' + ')}
                <br />
              </Fragment>
            ))}
            {review.count > review.examples.length && 'More combinations exist.'}
          </p>
        </form>
      )}
      <div className="actions review-actions">
        <button className="secondary" onClick={() => run(() => api.restoreReading(sectionId))}>
          Simulate restoring previous weight
        </button>
      </div>
    </>
  );
}

export function PendingLoans({ loans, selectedCopy }) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  async function run(action) {
    if (busy) return;
    setBusy(true);
    try {
      setNotice(await action());
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="card" aria-label="Confirm pending loans">
      <BorrowForm
        key={selectedCopy + ':' + loans.map((loan) => loan.id).join('-')}
        {...{ loans, selectedCopy, run, busy }}
      />
      <p role="status">{notice}</p>
    </section>
  );
}

function BorrowForm({ loans, selectedCopy, run, busy }) {
  return (
    <>
      <div className="warnbox">
        <b>Borrower name required</b>
        <br />
        Removal detected automatically. Enter your name to confirm the borrowing.
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const fields = new FormData(event.currentTarget);
          const loan = loans.find((item) => String(item.id) === fields.get('loan'));
          if (loan) run(() => api.confirmBorrowing(loan.id, { borrower_name: fields.get('name') }));
        }}
      >
        <label className="field">
          Removed book
          <select
            name="loan"
            defaultValue={loans.find((loan) => loan.copy_id === selectedCopy)?.id ?? loans[0].id}
          >
            {loans.map((loan) => (
              <option value={loan.id} key={loan.id}>
                {loan.title} · #{loan.copy_id} · {locationLabel(loan.location)}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          Borrower name (required)
          <input
            name="name"
            required
            maxLength={demoMode ? 80 : 240}
            placeholder="e.g. Alex"
            autoComplete="off"
          />
        </label>
        <button className="primary" disabled={busy}>
          Confirm borrowing
        </button>
      </form>
    </>
  );
}

export function SectionDetail({ state, section, selectedCopy, detailRef }) {
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [details, setDetails] = useState(null);
  const assigned = state.books.filter((book) => book.location?.section_id === section.id);
  const partial = assigned.some((book) => book.weight_g == null);
  useEffect(() => {
    if (demoMode || !partial) return;
    const controller = new AbortController();
    api
      .sectionCopies(section.id, controller.signal)
      .then((items) => {
        if (!controller.signal.aborted)
          setDetails({ revision: state.revision, books: toInventory(items, [], [], [], []).books });
      })
      .catch((error) => {
        if (!controller.signal.aborted) setDetails({ revision: state.revision, error: error.message });
      });
    return () => controller.abort();
  }, [section.id, state.revision, partial]);
  const books = partial && details?.revision === state.revision && details.books ? details.books : assigned;
  const available = books.filter((book) => book.status === AVAILABLE);
  const missing = books.filter((book) => book.status !== AVAILABLE);
  const selected = books.find((book) => book.copy_id === selectedCopy);
  const location = sectionLocation(state, section);

  async function run(action) {
    if (busy) return;
    setBusy(true);
    try {
      setNotice((await action()) ?? '');
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="card"
      ref={detailRef}
      tabIndex={-1}
      aria-label={demoMode ? 'Selected section and weight simulator' : 'Selected section'}
    >
      <div className="detail-title">
        <div>
          <div className="eyebrow">Selected section</div>
          <h2>
            Shelf {section.shelf} · Section {section.side}
          </h2>
          <p className="tiny">
            {location.bookcase}
            {selected && ` · Selected: ${selected.title}`}
          </p>
        </div>
        <Status status={section.review || state.holds?.[section.id] ? PENDING : AVAILABLE}>
          {state.holds?.[section.id] === true
            ? 'On hold'
            : section.review
              ? 'Needs review'
              : demoMode
                ? 'Monitoring'
                : state.holds?.[section.id] === false
                  ? 'No hold'
                  : 'Assigned inventory'}
        </Status>
      </div>
      <div className="readings">
        {[
          demoMode
            ? ['Previous total', weight(section.previous_g)]
            : ['Measured', section.measured_at ? formatDate(section.measured_at) : 'Unknown'],
          ['Current total', weight(section.weight_g)],
          ['Last change', section.delta_g == null ? '—' : grams(section.delta_g)],
        ].map(([label, value]) => (
          <div className="reading" key={label}>
            <span>{label}</span>
            <b>{value}</b>
          </div>
        ))}
      </div>
      {!demoMode && (
        <Detail
          kind="section"
          id={section.id}
          revision={state.revision}
          label="Bookcase, devices and assigned copies"
        />
      )}
      <div className="section-summary">
        Expected inventory:{' '}
        {available.some((book) => book.weight_g == null)
          ? details?.error || 'Loading…'
          : weight(available.reduce((total, book) => total + book.weight_g, 0))}{' '}
        · LED {ledLabel(section.led_on)} · {books.length} assigned copies
      </div>
      {demoMode && (
        <div className="actions">
          <button className="secondary" onClick={() => run(() => api.toggleLed(section.id))}>
            Turn LED {section.led_on ? 'off' : 'on'}
          </button>
        </div>
      )}
      {demoMode &&
        (section.review ? (
          <ReviewReading
            key={section.review.detected_at}
            review={section.review}
            books={books}
            sectionId={section.id}
            run={run}
          />
        ) : (
          <HardwareSimulator
            section={section}
            available={available}
            missing={missing}
            selectedCopy={selectedCopy}
            apply={(weight) => run(() => api.applyReading(section.id, weight))}
          />
        ))}
      {!demoMode && section.review && <p className="warnbox">Weight event needs review.</p>}
      <div className="section-books">
        {books.map((book) => (
          <div key={book.copy_id}>
            <span>
              {book.title}
              {book.weight_g != null && ' · ' + weight(book.weight_g)}
            </span>
            <Status status={book.status} />
          </div>
        ))}
      </div>
      {demoMode && (
        <p className="warning">
          Demo tolerance ±{WEIGHT_TOLERANCE} g; noise ≤{NOISE_LIMIT} g.
        </p>
      )}
      <div className="notice" role="status">
        {notice}
      </div>
    </section>
  );
}

export function PendingWeightEvents({ events }) {
  return (
    <section className="card">
      <h2>Detected weight changes</h2>
      {events.map((event) => (
        <PendingWeightEvent
          key={event.weightEventId + JSON.stringify(event.candidateCombinations)}
          event={event}
        />
      ))}
    </section>
  );
}

function PendingWeightEvent({ event }) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const canSelect =
    event.candidateCombinations?.length > 0 &&
    event.direction === 'removal' &&
    event.resolutionStatus === 'awaiting_candidate_selection';
  return (
    <div className="warnbox">
      <b>{canSelect ? 'Choose the removed books' : 'Weight change needs administrator review'}</b>
      {canSelect && (
        <form
          onSubmit={async (submitEvent) => {
            submitEvent.preventDefault();
            if (busy) return;
            const form = submitEvent.currentTarget;
            const index = new FormData(form).get('combination');
            const combination = index == null ? null : event.candidateCombinations[Number(index)];
            if (!combination) return;
            setBusy(true);
            try {
              await api.selectCopies(
                event.weightEventId,
                combination.map(({ copyId }) => copyId),
              );
              setNotice('Selection saved.');
            } catch (error) {
              form.reset();
              setNotice(error.message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <fieldset disabled={busy} className="candidate-options">
            <legend>Detected combinations</legend>
            {event.candidateCombinations.map((combination, index) => (
              <label className="candidate" key={combination.map(({ copyId }) => copyId).join(',')}>
                <input type="radio" name="combination" value={index} required />
                {combination.map(({ title, copyId }) => `${title} (#${copyId})`).join(' + ')}
              </label>
            ))}
            <button type="submit" className="primary">
              Confirm selected books
            </button>
          </fieldset>
        </form>
      )}
      <p role="status">{notice}</p>
    </div>
  );
}
