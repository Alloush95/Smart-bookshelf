import { api, demoMode } from './api.js';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  Activity,
  AdminDashboard,
  LoginDialog,
  RegistrationDialog,
  MeasuredRegistrationDialog,
  registrationSections,
} from './Admin.jsx';
import {
  BookCollection,
  History,
  LoanTable,
  PendingWeightEvents,
  SectionDetail,
  ShelfPreview,
} from './Library.jsx';
import { AVAILABLE } from './bookshelf.js';
import './styles.css';

export default function App() {
  const state = useSyncExternalStore(api.subscribe, api.getSnapshot);
  const [page, setPage] = useState('library');
  const [selection, setSelection] = useState(
    demoMode ? { sectionId: 1, copyId: 101 } : { sectionId: null, copyId: null },
  );
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [dialog, setDialog] = useState(null);
  const [registration, setRegistration] = useState(null);
  const [focusTarget, setFocusTarget] = useState(null);
  const [locateNotice, setLocateNotice] = useState('');
  const [locating, setLocating] = useState(false);
  const [sessionNotice, setSessionNotice] = useState('');
  useEffect(() => {
    if (!state.admin) {
      setRegistration(null);
      setDialog((current) => (current?.kind === 'registration' ? null : current));
      setPage('library');
    }
  }, [state.admin]);
  const historyRef = useRef(null);
  const detailRef = useRef(null);
  const activeSection =
    state.sections.find((section) => section.id === selection.sectionId) ?? state.sections[0];
  const canRegister = !demoMode || registrationSections(state).length > 0;
  const adminPage = page === 'admin' && state.admin;

  useEffect(() => {
    if (demoMode) return;
    const refresh = () => api.refresh();
    refresh();
    const disconnect = api.connect();
    const timer = window.setInterval(refresh, 30_000);
    window.addEventListener('online', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      disconnect();
      window.clearInterval(timer);
      window.removeEventListener('online', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, []);

  useEffect(() => {
    if (!focusTarget || adminPage) return;
    const element = focusTarget === 'history' ? historyRef.current : detailRef.current;
    element?.focus({ preventScroll: true });
    element?.scrollIntoView({ block: 'start' });
    setFocusTarget(null);
  }, [adminPage, focusTarget]);

  function navigate(nextPage) {
    if (!demoMode) api.refresh();
    setPage(nextPage);
    window.scrollTo(0, 0);
  }

  async function selectBook(book, locate = false) {
    const sectionId = book.location?.section_id;
    setSelection({ sectionId, copyId: book.copy_id });
    setLocateNotice('');
    if (adminPage) {
      setPage('library');
      setFocusTarget('detail');
    }
    if (!locate || locating) return;
    setLocating(true);
    try {
      setLocateNotice((await api.locate(demoMode ? sectionId : book.copy_id)) ?? '');
    } catch (error) {
      setLocateNotice(error.message);
    } finally {
      setLocating(false);
    }
  }

  function reset() {
    if (!window.confirm('Reset the V4.2 demo data?')) return;
    api.reset();
    setSelection({ sectionId: 1, copyId: 101 });
    setQuery('');
    setFilter('all');
    navigate('library');
  }

  const stats = [
    ['Available', state.books.filter((book) => book.status === AVAILABLE).length],
    ['Named loans', state.books.filter((book) => book.status === 'borrowed').length],
    ['Awaiting borrower name', state.pending.length],
    [
      'Weight events to review',
      state.weightEvents?.length ?? state.sections.filter((section) => section.review).length,
    ],
  ];

  return (
    <>
      <header>
        <div className="brand">
          <div className="logo" aria-hidden="true">
            ▥
          </div>
          <div>
            <strong>Smart Bookshelf</strong>
            <small>{demoMode ? 'Interactive concept prototype · V4.2' : 'Shared library'}</small>
          </div>
        </div>
        <div className="header-right">
          <span className="simulation">
            ● {demoMode ? 'Simulation mode' : state.connected ? 'Live updates' : 'Periodic updates'}
          </span>
          <span className="accountpill">{state.admin ? 'Administrator' : 'Public access'}</span>
          {state.admin ? (
            <>
              <button
                className="reset"
                onClick={() => {
                  Promise.resolve(api.signOut()).then((notice) => setSessionNotice(notice || ''));
                  setRegistration(null);
                  setDialog(null);
                  navigate('library');
                }}
              >
                Sign out
              </button>
              {demoMode && (
                <button className="reset" onClick={reset}>
                  Reset demo
                </button>
              )}
            </>
          ) : (
            <button
              className="reset"
              onClick={() => {
                setRegistration(null);
                setDialog({ kind: 'login' });
              }}
            >
              Admin login
            </button>
          )}
        </div>
      </header>
      <nav className="navbar" aria-label="Main navigation">
        <button className={`navbtn ${adminPage ? '' : 'active'}`} onClick={() => navigate('library')}>
          Library
        </button>
        <button
          className="navbtn"
          onClick={() => {
            setPage('library');
            setFocusTarget('history');
          }}
        >
          Borrowing history
        </button>
        {state.admin && (
          <button className={`navbtn ${adminPage ? 'active' : ''}`} onClick={() => navigate('admin')}>
            Admin dashboard
          </button>
        )}
      </nav>
      <main>
        {state.sessionMessage && <p role="alert">{state.sessionMessage}</p>}
        {sessionNotice && <p role="status">{sessionNotice}</p>}
        {state.loading && Object.values(state.loading).some(Boolean) && state.ready && (
          <small role="status">
            Updating{' '}
            {Object.keys(state.loading)
              .filter((key) => state.loading[key])
              .join(', ')}
            …
          </small>
        )}
        {state.error && (
          <div className="warnbox" role="status">
            {'Some data may be unavailable or out of date. '}
            {state.error}{' '}
            <button type="button" className="secondary rowbtn" onClick={() => api.refresh()}>
              Retry
            </button>
          </div>
        )}
        {!demoMode && state.admin && registration && !dialog && (
          <button
            type="button"
            className="secondary"
            onClick={() => setDialog({ kind: 'registration', copy: null })}
          >
            Resume registration
          </button>
        )}
        {state.ready === false ? (
          !state.error && <p role="status">Loading bookshelf from the API…</p>
        ) : adminPage ? (
          <AdminDashboard
            state={state}
            selectBook={selectBook}
            canRegister={canRegister}
            openRegistration={(copy) => setDialog({ kind: 'registration', copy })}
          />
        ) : (
          <>
            <div className="intro">
              <div>
                <div className="eyebrow">
                  Library / {state.bookcases.length === 1 ? state.bookcases[0].name : 'Shared bookcases'}
                </div>
                <h1>Your books, easy to find.</h1>
                <p>Search, light up a section, and track books automatically by weight.</p>
              </div>
              {state.admin && (
                <button
                  className="primary"
                  disabled={!canRegister}
                  onClick={() => setDialog({ kind: 'registration', copy: null })}
                >
                  + Register book
                </button>
              )}
            </div>
            <div className="access-banner">
              {state.admin ? (
                <span>
                  <b>Administrator access</b> · Manage books, sections and sensors.
                </span>
              ) : (
                <>
                  <span>
                    <b>Open library</b> · Search, locate, borrow, return and view borrowing history. Name
                    required to confirm borrowing.
                  </span>
                  <span className="rolebadge">No login required</span>
                </>
              )}
            </div>
            <div className="stats">
              {stats.map(([label, total]) => (
                <div className="stat" key={label}>
                  <span>{label}</span>
                  <b>
                    {state.failures?.[label === 'Available' || label === 'Named loans' ? 'copies' : 'pending']
                      ? '—'
                      : total}
                  </b>
                </div>
              ))}
            </div>
            {state.pending.length > 0 && (
              <div className="warnbox pending-alert" role="status">
                <b>Borrower name required</b>
                <span>{state.pending.map((loan) => loan.title).join(', ')}</span>
                <button
                  className="secondary rowbtn"
                  onClick={() => {
                    const loan = state.pending[0];
                    setSelection({ sectionId: loan.location?.section_id, copyId: loan.copy_id });
                    setFocusTarget('detail');
                  }}
                >
                  Confirm a loan
                </button>
              </div>
            )}
            {state.weightEvents?.length > 0 && <PendingWeightEvents events={state.weightEvents} />}
            <div className="layout">
              <div>
                <BookCollection
                  books={state.books}
                  state={state}
                  sections={state.sections}
                  selection={selection.copyId}
                  selectBook={selectBook}
                  query={query}
                  setQuery={setQuery}
                  filter={filter}
                  setFilter={setFilter}
                  locating={locating}
                  notice={locateNotice}
                />
                <section className="card" tabIndex={-1} ref={historyRef} aria-labelledby="history-heading">
                  <div className="sectionhead">
                    <h2 id="history-heading">Borrowing history</h2>
                    <span className="tiny">{demoMode ? 'Local demo records · Read only' : 'Read only'}</span>
                  </div>
                  <p className="tiny">
                    Confirmed loans and unconfirmed removals are visible to everyone.
                    {demoMode && ' Use fictional names in the demo.'}
                  </p>
                  {demoMode ? <LoanTable loans={state.borrowings} /> : <History state={state} />}
                </section>
              </div>
              <div>
                <ShelfPreview
                  state={state}
                  selectedId={activeSection?.id}
                  selectSection={(sectionId) => setSelection({ sectionId, copyId: null })}
                />
                {activeSection && (
                  <SectionDetail
                    key={activeSection.id}
                    state={state}
                    section={activeSection}
                    selectedCopy={selection.copyId}
                    detailRef={detailRef}
                  />
                )}
                {state.admin && <Activity events={state.events} />}
              </div>
            </div>
          </>
        )}
        {demoMode && (
          <div className="footer">Demo data and simulated hardware · Use fictional borrower names.</div>
        )}
      </main>
      {dialog?.kind === 'login' && (
        <LoginDialog
          onClose={() => setDialog(null)}
          onLogin={() => {
            setSessionNotice('');
            setDialog(null);
            navigate('admin');
          }}
        />
      )}
      {state.admin && dialog?.kind === 'registration' && !demoMode && !dialog.copy && (
        <MeasuredRegistrationDialog
          state={state}
          selectedSection={activeSection?.id}
          registration={registration}
          setRegistration={setRegistration}
          onClose={() => setDialog(null)}
          onSave={(sectionId, copyId) => {
            setSelection({ sectionId, copyId });
            setQuery('');
            setFilter('all');
            setRegistration(null);
            setDialog(null);
          }}
        />
      )}
      {state.admin && dialog?.kind === 'registration' && (demoMode || dialog.copy) && (
        <RegistrationDialog
          state={state}
          copy={dialog.copy}
          selectedSection={activeSection?.id}
          onClose={() => setDialog(null)}
          onSave={(sectionId, copyId) => {
            setSelection({ sectionId, copyId });
            setQuery('');
            setFilter('all');
            setDialog(null);
          }}
        />
      )}
    </>
  );
}
