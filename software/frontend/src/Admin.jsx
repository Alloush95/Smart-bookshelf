import { registrationContext, registrationSeconds } from './contract.js';
import { TitleEditor, HierarchyActions } from './InventoryAdmin.jsx';
import { SectionAdmin } from './SectionAdmin.jsx';
import { api, demoMode } from './api.js';
import { useEffect, useRef, useState } from 'react';
import { usePage, useTitles } from './Browse.jsx';
import { toInventory } from './backendInventory.js';
import { History, LoanTable, Status, grams } from './Library.jsx';
import { AVAILABLE, COPY_LIMIT, MAX_WEIGHT, locationLabel, sectionLocation } from './bookshelf.js';

export function Activity({ events }) {
  return (
    <section className="card">
      <div className="sectionhead">
        <h2>System activity</h2>
        <span className="tiny">Commands &amp; sensor events</span>
      </div>
      <div className="timeline" aria-live="polite">
        {events.map((event, index) => (
          <div className="event" key={`${event.time}-${events.length - index}`}>
            <time dateTime={event.time}>{new Date(event.time).toLocaleTimeString()}</time>
            <div>
              <b>{event.kind}</b>
              <p>{event.text}</p>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

export function AdminDashboard({ state, selectBook, openRegistration, canRegister }) {
  const [notice, setNotice] = useState('');

  const [busy, setBusy] = useState(false);

  const booksBySection = new Map();
  for (const book of state.books) {
    const id = book.location?.section_id;
    if (!booksBySection.has(id)) booksBySection.set(id, []);
    booksBySection.get(id).push(book);
  }
  const copies = usePage(api.copyPage, {}, state.revision, state.invalidation, !demoMode);
  const managed = demoMode ? state.books : toInventory(copies.items, [], [], [], []).books;
  async function run(action) {
    if (busy) return false;
    setBusy(true);
    try {
      await action();
      setNotice('');
      return true;
    } catch (error) {
      setNotice(error.message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="pageintro">
        <div className="eyebrow">Administration</div>
        <h1>Manage your bookshelf.</h1>
        <p>Manage books, review borrowing records and monitor shelf devices.</p>
        <div role="status">{notice || state.adminError}</div>
      </div>
      {!demoMode && (
        <section className="card">
          <div className="sectionhead">
            <h2>{state.profile.email}</h2>
            <button className="secondary" onClick={() => api.refresh()}>
              Refresh
            </button>
          </div>
          {state.dashboard && (
            <>
              <p>As of {new Date(state.dashboard.observedAt).toLocaleString()}</p>
              <div className="stats">
                {[
                  ['Offline devices', state.dashboard.devices.offline],
                  ['Sections on hold', state.dashboard.hierarchy.requiringReconciliation],
                  ['Unresolved events', state.dashboard.weightEvents.unresolved],
                  ['Active registrations', state.dashboard.registrations.active],
                ].map(([label, count]) => (
                  <div key={label} className="stat">
                    <span>{label}</span>
                    <b>{count}</b>
                  </div>
                ))}
              </div>
            </>
          )}
        </section>
      )}
      {!demoMode && <SectionAdmin state={state} />}
      <div className="admin-grid">
        <section className="card">
          <div className="sectionhead">
            <h2>Shelf settings</h2>
            {demoMode && <span className="tiny">Demo configuration</span>}
          </div>
          <form
            onSubmit={async (event) => {
              event.preventDefault();
              const form = event.currentTarget;
              if (await run(() => api.createBookcase(new FormData(form).get('name')))) form.reset();
            }}
          >
            <label className="field">
              Bookcase name
              <input
                name="name"
                required
                maxLength={demoMode ? 60 : undefined}
                placeholder="e.g. Bookcase B"
              />
            </label>
            <button className="secondary" disabled={busy}>
              + Add bookcase
            </button>
          </form>
          {state.bookcases.map((bookcase) => (
            <form
              key={bookcase.id}
              className="shelf-config"
              onSubmit={(event) => {
                event.preventDefault();
                const name = new FormData(event.currentTarget).get('name');
                run(() => api.renameBookcase(bookcase.id, name));
              }}
            >
              <label className="field">
                Bookcase name
                <input
                  key={bookcase.name}
                  name="name"
                  defaultValue={bookcase.name}
                  required
                  maxLength={demoMode ? 60 : undefined}
                />
              </label>
              <div className="actions">
                <button className="secondary" disabled={busy}>
                  Save name
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() => {
                    if (demoMode) return run(() => api.createShelf(bookcase.id));
                    const input = window.prompt('New shelf number');
                    if (input === null) return;
                    if (!/^[1-9][0-9]*$/.test(input) || Number(input) > 2147483647) {
                      setNotice('Enter a shelf number from 1 to 2147483647.');
                      return;
                    }
                    run(() => api.createShelf(bookcase.id, Number(input)));
                  }}
                >
                  + Add shelf
                </button>
              </div>
              <p className="tiny">
                {state.sections.filter((section) => section.bookcase_id === bookcase.id).length / 2} shelves ·
                2 sections per shelf
              </p>
              {!demoMode && <HierarchyActions bookcase={bookcase} run={run} busy={busy} />}
            </form>
          ))}
        </section>
        <section className="card">
          <div className="sectionhead">
            <h2>Book management</h2>
            <button className="primary" disabled={!canRegister} onClick={() => openRegistration(null)}>
              + Register book
            </button>
          </div>
          {!demoMode && <TitleEditor state={state} run={run} busy={busy} />}
          <div className="tablewrap">
            <table>
              <thead>
                <tr>
                  <th>Book</th>
                  <th>Location</th>
                  <th>Weight</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {managed.map((book) => {
                  const section = state.sections.find((item) => item.id === book.location?.section_id);
                  const editable = book.status === AVAILABLE && section && !section.review;
                  return (
                    <tr key={book.copy_id}>
                      <td>{book.title}</td>
                      <td>{locationLabel(book.location)}</td>
                      <td>{book.weight_g} g</td>
                      <td>
                        <Status status={book.status} />
                      </td>
                      <td>
                        <div className="admin-books-actions">
                          <button className="secondary rowbtn" onClick={() => selectBook(book)}>
                            View
                          </button>
                          <button
                            className="secondary rowbtn"
                            disabled={!editable || busy}
                            onClick={() => openRegistration(book)}
                          >
                            Edit
                          </button>
                          <button
                            className="danger rowbtn"
                            disabled={!editable || busy}
                            onClick={() => {
                              if (
                                window.confirm(
                                  'Remove this copy from the collection? Its history will be preserved.',
                                )
                              ) {
                                if (demoMode) return run(() => api.archiveCopy(book.copy_id));
                                const reason = window.prompt('Reason for archiving (1–240 characters)');
                                if (reason === null) return;
                                if (!reason.trim() || [...reason.trim()].length > 240) {
                                  setNotice('Provide a reason of 1–240 characters.');
                                  return;
                                }
                                run(() => api.archiveCopy(book.copy_id, reason));
                              }
                            }}
                          >
                            Remove
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {!demoMode && copies.controls}
        </section>
        <section className="card">
          <div className="sectionhead">
            <h2>Shelf &amp; device overview</h2>
            {demoMode && (
              <button className="secondary" disabled={busy} onClick={() => run(() => api.allLedsOff())}>
                Turn all LEDs off
              </button>
            )}
          </div>
          <p className="tiny">
            One shared weight sensor and one overhead LED per section
            {demoMode && ' · Simulated hardware only'}
          </p>
          <div className="tablewrap">
            <table>
              <thead>
                <tr>
                  <th>Section</th>
                  <th>Weight sensor</th>
                  <th>Measured</th>
                  <th>Expected</th>
                  <th>LED</th>
                  <th>Copies</th>
                  <th>State</th>
                </tr>
              </thead>
              <tbody>
                {state.sections.map((section) => {
                  const device = state.devices?.find(
                    (item) => item.section_id === section.id && item.type === 'weight_sensor',
                  );
                  const books = booksBySection.get(section.id) ?? [];
                  const expected = books
                    .filter((book) => book.status === AVAILABLE)
                    .reduce((sum, book) => sum + book.weight_g, 0);
                  return (
                    <tr key={section.id}>
                      <td>{locationLabel(sectionLocation(state, section))}</td>
                      <td>
                        {demoMode
                          ? `Virtual sensor ${section.id}`
                          : device
                            ? `${device.device_id} · ${device.status ?? 'Unknown'}`
                            : '—'}
                      </td>
                      <td>{section.weight_g == null ? '—' : `${section.weight_g} g`}</td>
                      <td>{Number.isFinite(expected) ? expected + ' g' : 'See section details'}</td>
                      <td>{section.led_on == null ? '—' : section.led_on ? 'ON' : 'OFF'}</td>
                      <td>{books.length}</td>
                      <td>
                        {demoMode ? (
                          section.review ? (
                            'Review required'
                          ) : (
                            'Monitoring'
                          )
                        ) : (
                          <SectionStatus section={section} state={state} />
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
        <section className="card">
          <h2>All borrowing records</h2>
          {demoMode ? <LoanTable loans={state.borrowings} /> : <History state={state} />}
        </section>
        <Activity events={state.events} />
      </div>
    </>
  );
}

function Modal({ title, onClose, children }) {
  const ref = useRef(null);

  useEffect(() => {
    ref.current.showModal();
  }, []);

  return (
    <dialog
      ref={ref}
      aria-labelledby="dialog-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <div className="sectionhead">
        <h2 id="dialog-title">{title}</h2>
        <button className="ghost" type="button" onClick={onClose} aria-label="Close">
          ×
        </button>
      </div>
      {children}
    </dialog>
  );
}

export function LoginDialog({ onClose, onLogin }) {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const [wait, setWait] = useState(0);
  useEffect(() => {
    if (demoMode) return;
    const update = () => setWait(Math.max(0, Math.ceil((api.getSnapshot().loginAfter - Date.now()) / 1000)));
    update();
    const timer = setInterval(update, 500);
    return () => clearInterval(timer);
  }, []);
  return (
    <Modal title="Administrator login" onClose={() => !busy && onClose()}>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy) return;
          setBusy(true);
          setError('');
          try {
            await api.login({ email, access_code: code });
            if (!api.getSnapshot().admin) throw new Error('The administrator session has expired.');
            onLogin();
          } catch (failure) {
            setError(failure.message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <p>Manage the bookshelf, books and borrowing records.</p>
        {demoMode && (
          <div className="authnote">
            <b>Demo administrator</b>
            <p>
              Email: <strong>admin@example.test</strong>
              <br />
              Access code: <strong>demo1234</strong>
            </p>
            <div className="demochoices">
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  setEmail('admin@example.test');
                  setCode('demo1234');
                  setError('');
                }}
              >
                Use demo credentials
              </button>
            </div>
          </div>
        )}
        <label className="field">
          {demoMode ? 'Demo email' : 'Email'}
          <input
            type="email"
            required
            maxLength={254}
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder={demoMode ? 'admin@example.test' : undefined}
            autoComplete="username"
          />
        </label>
        <label className="field">
          {demoMode ? 'Demo access code' : 'Password'}
          <input
            type="password"
            required
            value={code}
            onChange={(event) => setCode(event.target.value)}
            placeholder={demoMode ? 'demo1234' : undefined}
            autoComplete="current-password"
          />
        </label>
        <div className="autherror" role="alert">
          {error}
        </div>
        <div className="dialog-actions">
          <button className="primary" disabled={busy || wait > 0}>
            {wait ? `Try again in ${wait}s` : 'Admin sign in'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function registrationSections(state, copy) {
  return state.sections.filter(
    (section) =>
      !section.review &&
      (!demoMode ||
        copy?.location?.section_id === section.id ||
        (section.weight_g <= MAX_WEIGHT - 20 &&
          state.books.filter((book) => book.location?.section_id === section.id).length < COPY_LIMIT)),
  );
}

export function RegistrationDialog({ state, copy, selectedSection, onClose, onSave }) {
  const sections = registrationSections(state, copy);
  const preferred = copy?.location?.section_id ?? selectedSection;
  const [sectionId, setSectionId] = useState(
    sections.find((section) => section.id === preferred)?.id ?? sections[0]?.id,
  );
  const [savedMetadata, setSavedMetadata] = useState(null);
  const [total, setTotal] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const section = sections.find((item) => item.id === sectionId);

  return (
    <Modal title={copy ? 'Edit book copy' : 'Register a book'} onClose={onClose}>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy || !section) return;
          const fields = new FormData(event.currentTarget);
          setBusy(true);
          setError('');
          try {
            const title = fields.get('title').trim();
            const author = fields.get('author').trim();
            const isbn = fields.get('isbn').trim();
            if (
              !demoMode &&
              copy &&
              sectionId !== copy.location.section_id &&
              !window.confirm(
                `Move from ${locationLabel(copy.location)} to ${locationLabel(sectionLocation(state, section))}? Check physical placement and reconcile both sections.`,
              )
            )
              return;
            const id = await api.saveCopy(copy?.copy_id, {
              title,
              author,
              isbn,
              book_id: copy?.book_id,
              originalMetadata: savedMetadata ?? copy,
              moveCopy: copy && sectionId !== copy.location?.section_id,
              section_id: sectionId,
              weight_g: Number(fields.get('weight')),
              total_g: Number(total),
            });
            onSave(sectionId, id);
          } catch (failure) {
            if (failure.metadataSaved)
              setSavedMetadata(
                Object.fromEntries(['title', 'author', 'isbn'].map((key) => [key, fields.get(key).trim()])),
              );
            setError(failure.message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <p>
          {copy
            ? demoMode
              ? 'Edit the catalog details, weight or assigned section.'
              : 'Catalog edits affect all copies of this title.'
            : demoMode
              ? 'Register one book by measuring the increase in section weight.'
              : 'Place one book in the assigned section and wait for a stable weight reading before registering it.'}
        </p>
        <label className="field">
          Title
          <input
            name="title"
            required
            maxLength={demoMode ? 100 : undefined}
            placeholder="Up to 300 characters"
            defaultValue={copy?.title}
          />
        </label>
        <label className="field">
          Author
          <input
            name="author"
            required
            maxLength={demoMode ? 100 : undefined}
            placeholder="Up to 200 characters"
            defaultValue={copy?.author}
          />
        </label>
        <label className="field">
          ISBN (optional)
          <input
            name="isbn"
            maxLength={demoMode ? 30 : undefined}
            placeholder="Up to 32 characters"
            defaultValue={copy?.isbn}
          />
        </label>
        <label className="field">
          Assigned section
          <select
            value={section?.id ?? ''}
            onChange={(event) => {
              setSectionId(sections.find((item) => String(item.id) === event.target.value)?.id);
              setTotal('');
              setError('');
            }}
          >
            {!section && (
              <option value="" disabled>
                Select an available section
              </option>
            )}
            {sections.map((item) => (
              <option key={item.id} value={item.id}>
                {locationLabel(sectionLocation(state, item))} ({item.weight_g} g)
              </option>
            ))}
          </select>
        </label>
        {copy && demoMode ? (
          <label className="field">
            Corrected individual weight (g)
            <input name="weight" type="number" min="20" max="10000" required defaultValue={copy.weight_g} />
          </label>
        ) : (
          !copy &&
          demoMode &&
          section && (
            <>
              <div className="reg-preview">
                Stable weight before adding: <b>{section.weight_g} g</b>
              </div>
              <label className="field">
                Simulated new total after adding the book (g)
                <input
                  type="number"
                  min={section.weight_g + 20}
                  max={Math.min(MAX_WEIGHT, section.weight_g + 10_000)}
                  step="1"
                  required
                  value={total}
                  onChange={(event) => setTotal(event.target.value)}
                />
              </label>
              <div className="reg-preview">
                Detected individual weight: {total === '' ? '—' : grams(Number(total) - section.weight_g)}
              </div>
            </>
          )
        )}
        {error && (
          <p className="autherror" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" className="secondary" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={busy || !section}>
            {copy ? 'Save changes' : 'Register copy'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function MeasuredRegistrationDialog({
  state,
  selectedSection,
  registration,
  setRegistration,
  onClose,
  onSave,
}) {
  const sections = registrationSections(state);
  const [bookId, setBookId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const titles = useTitles(state, !registration);
  const catalog = registration ? [...titles.items, ...state.catalogue] : titles.items;
  const [reason, setReason] = useState('abandoned');
  const [destination, setDestination] = useState(
    sections.find((section) => section.id === selectedSection)?.id ?? sections[0]?.id,
  );
  const context = registrationContext(state, destination);
  const { sensor } = context;
  const bookMissing = bookId && !catalog.some((item) => item.bookId === bookId);
  const step = {
    awaiting_baseline: [
      'capture_before',
      'Capture starting weight',
      'Wait for a fresh stable reading. Leave the book off the shelf.',
    ],
    awaiting_book: ['placed', 'I placed the book', 'Place exactly one copy in the selected section.'],
    awaiting_stable_reading: [
      'finalize',
      'Finalize registration',
      'Wait for a fresh stable reading after placement.',
    ],
  }[registration?.state];
  const registrationId = registration?.registrationId;
  const phase = registration?.state;
  const [now, setNow] = useState(Date.now);
  const remaining = registrationSeconds(registration, now);
  const [expiredId, setExpiredId] = useState(null);
  const expired = remaining === 0 || (registrationId && expiredId === registrationId);
  useEffect(() => {
    if (!step || expired) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [registrationId, phase, expired]);

  useEffect(() => {
    if (!registrationId || busy || phase === 'completed' || phase === 'failed') return;
    let active = true;
    let timer;
    async function check() {
      try {
        const updated = await api.getRegistration(registrationId);
        if (!active) return;
        setRegistration(updated);
      } catch (failure) {
        if (active) setError(failure.message);
      }
      if (active) timer = window.setTimeout(check, 4_000);
    }
    timer = window.setTimeout(check, 1_000);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [registrationId, phase, busy, setRegistration]);

  async function run(action) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (failure) {
      if (failure.code === 'REGISTRATION_EXPIRED') setExpiredId(registrationId);
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Register a book"
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      {!registration ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const fields = new FormData(event.currentTarget);
            if (
              !context.valid ||
              fields.get('section') !== destination ||
              bookMissing ||
              !fields.has('verified')
            ) {
              setError('Choose an available section and verify its inventory again.');
              return;
            }
            const title = fields.get('title')?.trim();
            const author = fields.get('author')?.trim();
            if (!bookId && (!title || !author)) {
              setError('Enter a title and an author.');
              return;
            }
            const book = bookId ? { bookId } : { title, author, isbn: fields.get('isbn').trim() || null };
            run(async () => {
              try {
                setRegistration(
                  await api.registerVerified(
                    destination,
                    {
                      ...book,
                      physicalInventoryConfirmed: true,
                    },
                    context.key,
                  ),
                );
              } catch (failure) {
                if (failure.code !== 'REGISTRATION_ACTIVE' || !failure.details?.registrationId) throw failure;
                setRegistration(await api.getRegistration(failure.details.registrationId));
                setError('Resumed an existing registration. Verify the title and section before continuing.');
              }
            });
          }}
        >
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => {
              const id = window.prompt('Registration ID to resume')?.trim();
              if (id) run(async () => setRegistration(await api.getRegistration(id)));
            }}
          >
            Resume by ID
          </button>
          <p>Leave the section undisturbed while the sensor captures the starting weight.</p>
          <label className="field">
            Assigned section
            <select
              name="section"
              required
              value={context.section ? destination : ''}
              onChange={(event) => setDestination(event.target.value)}
            >
              {!context.section && (
                <option value="" disabled>
                  Choose an available section
                </option>
              )}
              {sections.map((section) => (
                <option key={section.id} value={section.id}>
                  {locationLabel(sectionLocation(state, section))}
                </option>
              ))}
            </select>
          </label>
          {titles.controls}
          <label className="field">
            Book
            <select
              value={bookMissing ? 'missing' : bookId}
              onChange={(event) => setBookId(event.target.value)}
            >
              {bookMissing && (
                <option value="missing" disabled>
                  Choose a current title
                </option>
              )}
              <option value="">New title</option>
              {catalog.map((book) => (
                <option key={book.bookId} value={book.bookId}>
                  {book.title} · {book.author}
                </option>
              ))}
            </select>
          </label>
          {!bookId && (
            <>
              <label className="field">
                Title
                <input
                  name="title"
                  required
                  maxLength={demoMode ? 100 : undefined}
                  placeholder="Up to 300 characters"
                />
              </label>
              <label className="field">
                Author
                <input
                  name="author"
                  required
                  maxLength={demoMode ? 100 : undefined}
                  placeholder="Up to 200 characters"
                />
              </label>
              <label className="field">
                ISBN (optional)
                <input name="isbn" maxLength={demoMode ? 30 : undefined} placeholder="Up to 32 characters" />
              </label>
            </>
          )}
          {!context.valid && (
            <p role="status">Select a current section with an online sensor and verified data.</p>
          )}
          <p>Weight sensor: {context.section ? (sensor?.status ?? 'not assigned') : '—'}</p>
          <ul>
            {context.section &&
              context.copies.map((copy) => (
                <li key={copy.copy_id}>
                  {copy.title} · {copy.copy_id} · {copy.status}
                </li>
              ))}
          </ul>
          <label key={context.key + bookId}>
            <input type="checkbox" name="verified" required disabled={!context.valid} /> I checked the
            physical inventory against these records.
          </label>
          <div className="dialog-actions">
            <button
              type="submit"
              className="primary"
              disabled={busy || !context.valid || Boolean(bookMissing)}
            >
              Start registration
            </button>
          </div>
        </form>
      ) : (
        <>
          <p>{catalog.find((book) => book.bookId === registration.bookId)?.title ?? registration.bookId}</p>
          <p>
            Section {registration.sectionId} · Registration {registrationId}
          </p>
          <div role="status">
            {step &&
              (expired ? (
                <p role="alert">
                  Registration expired. Remove any unregistered book, cancel this registration and reconcile
                  the section before restarting.
                </p>
              ) : (
                <>
                  {remaining !== null && (
                    <p role="timer">
                      Time left (15 minute limit) {Math.floor(remaining / 60)}:
                      {String(remaining % 60).padStart(2, '0')}
                    </p>
                  )}
                  <p>{step[2]}</p>
                </>
              ))}
            {phase === 'completed' && <p>Registered copy {registration.copyId}.</p>}
            {phase === 'failed' && (
              <p>Registration stopped. Restore the inventory and reconcile the section.</p>
            )}
            {registration.beforeWeightGrams != null && (
              <p>Starting weight: {registration.beforeWeightGrams} g</p>
            )}
            {registration.afterWeightGrams != null && <p>Final weight: {registration.afterWeightGrams} g</p>}
          </div>
          {step && (
            <>
              <button
                className="primary"
                disabled={busy || expired}
                onClick={() => {
                  if (registrationSeconds(registration) === 0) {
                    setNow(Date.now());
                    return;
                  }
                  run(async () => setRegistration(await api.completeRegistration(registrationId, step[0])));
                }}
              >
                {step[1]}
              </button>
              <label className="field">
                Cancellation reason
                <select value={reason} onChange={(event) => setReason(event.target.value)}>
                  <option value="abandoned">Abandoned</option>
                  <option value="incorrect_placement">Incorrect placement</option>
                  <option value="sensor_failure">Sensor failure</option>
                  <option value="expired" disabled={!expired}>
                    Expired
                  </option>
                </select>
              </label>
              <button
                className="danger"
                disabled={busy}
                onClick={() => {
                  if (
                    window.confirm('Remove any unregistered book first. Cancel and put the section on hold?')
                  ) {
                    run(async () => setRegistration(await api.cancelRegistration(registrationId, reason)));
                  }
                }}
              >
                Cancel registration
              </button>
            </>
          )}
          <div className="dialog-actions">
            {phase === 'completed' && (
              <button
                className="primary"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await api.refresh();
                    onSave(registration.sectionId, registration.copyId);
                  })
                }
              >
                Done
              </button>
            )}
            {phase === 'failed' && (
              <button
                className="secondary"
                onClick={() => {
                  setRegistration(null);
                  setError('');
                }}
              >
                Start again
              </button>
            )}
          </div>
        </>
      )}
      {error && (
        <p className="autherror" role="alert">
          {error}
        </p>
      )}
    </Modal>
  );
}

function SectionStatus({ section, state }) {
  const held = state.holds?.[section.id];
  const [failed, setFailed] = useState(false);
  return (
    <>
      {held === true
        ? 'On hold'
        : section.review
          ? 'Review required'
          : held === false
            ? 'No hold'
            : 'Not checked'}
      <button
        className="secondary rowbtn"
        onClick={async () => {
          try {
            await api.sectionStatus(section.id);
            setFailed(false);
          } catch {
            setFailed(true);
          }
        }}
      >
        Check hold
      </button>
      {failed && <span role="alert">Status unavailable</span>}
    </>
  );
}
