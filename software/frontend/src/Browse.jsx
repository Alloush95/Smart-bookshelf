import { useEffect, useState } from 'react';
import { api } from './api.js';
import { locationLabel, sectionLocation } from './bookshelf.js';

// Cursors belong to one resource and filter set. Dispose superseded reads on navigation.
export function usePage(load, params, revision, invalidation, enabled = true, scope = '') {
  const key = JSON.stringify([params, invalidation, scope]);
  const [navigation, setNavigation] = useState({ key, stack: [] });
  // Forget the previous cursor even when the user returns to that filter later.
  if (navigation.key !== key) setNavigation({ key, stack: [] });
  const stack = navigation.key === key ? navigation.stack : [];
  const cursor = stack.at(-1);
  const [view, setView] = useState({});
  const [retry, setRetry] = useState(0);
  const query = JSON.stringify({ ...params, limit: 20, cursor });
  const requestKey = JSON.stringify([key, query]);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(
      async () => {
        try {
          const result = await load(JSON.parse(query), signal);
          if (!signal.aborted) setView({ key: requestKey, result });
        } catch (error) {
          if (signal.aborted) return;
          if (cursor && error.status === 400) setNavigation({ key, stack: [] });
          else setView({ key: requestKey, error: error.message });
        }
      },
      params.q ? 250 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [enabled, load, key, requestKey, query, revision, retry, cursor, params.q]);
  const current = view.key === requestKey ? view : {};
  const next = current.result?.nextCursor;
  return {
    items: current.result?.items ?? [],
    error: current.error,
    loading: !current.result && !current.error,
    controls: (
      <div className="page-controls">
        {current.error ? (
          <span role="alert">
            {current.error}{' '}
            <button type="button" className="secondary rowbtn" onClick={() => setRetry((x) => x + 1)}>
              Retry
            </button>
          </span>
        ) : !current.result ? (
          <span role="status">Loading…</span>
        ) : (
          <span>Page {stack.length + 1}</span>
        )}
        <button
          type="button"
          className="secondary rowbtn"
          disabled={!stack.length}
          onClick={() => setNavigation({ key, stack: stack.slice(0, -1) })}
        >
          Previous
        </button>
        <button
          type="button"
          className="secondary rowbtn"
          disabled={!next || stack.includes(next)}
          onClick={() => setNavigation({ key, stack: [...stack, next] })}
        >
          Next
        </button>
      </div>
    ),
  };
}

export function useTitles(state, enabled = true) {
  const [query, setQuery] = useState('');
  const page = usePage(api.cataloguePage, { q: query.trim() }, state.revision, state.invalidation, enabled);
  return {
    items: page.items,
    controls: (
      <>
        <label className="field">
          Find catalogue title
          <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} />
        </label>
        {page.controls}
      </>
    ),
  };
}

export function CopyFilters({ state, sectionId, setSection, bookId, setBook }) {
  const titles = new Map(
    state.books.map((copy) => [copy.book_id, [copy.title, copy.author].filter(Boolean).join(' · ')]),
  );
  return (
    <div className="browse-filters">
      <select
        aria-label="Filter by section"
        value={sectionId}
        onChange={(event) => setSection(event.target.value)}
      >
        <option value="">All sections</option>
        {state.sections.map((section) => (
          <option key={section.id} value={section.id}>
            {locationLabel(sectionLocation(state, section))}
          </option>
        ))}
      </select>
      <select aria-label="Filter by title" value={bookId} onChange={(event) => setBook(event.target.value)}>
        <option value="">All titles</option>
        {[...titles].map(([id, title]) => (
          <option key={id} value={id}>
            {title} · {id.slice(0, 8)}
          </option>
        ))}
      </select>
    </div>
  );
}

export function Detail({ kind, id, revision, label = 'Details' }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState(null);
  useEffect(() => {
    if (!open || !id) return;
    const controller = new AbortController();
    const signal = controller.signal;
    async function read() {
      if (kind === 'loan') {
        const item = await api.loanDetail(id, signal);
        return (
          <>
            <p>
              {item.book.title} · {item.lifecycleStatus.replaceAll('_', ' ')}
            </p>
            <p>
              Removed {item.removedAt} · Confirmed {item.confirmedAt ?? '—'} · Returned{' '}
              {item.returnedAt ?? '—'}
            </p>
            <p>
              Loan {item.borrowingId} · Copy {item.copyId}
            </p>
          </>
        );
      }
      if (kind === 'section') {
        const [section, copies] = await Promise.all([
          api.sectionDetail(id, signal),
          api.sectionCopies(id, signal),
        ]);
        const bookcase = await api.caseDetail(section.bookcase.bookcaseId, signal);
        return (
          <>
            <p>
              {bookcase.name} · {bookcase.shelves.length} shelves · Shelf {section.shelf.shelfNumber} ·{' '}
              {section.side}
            </p>
            <p>
              Sensor {section.devices?.weightSensor?.effectiveStatus ?? 'unassigned'} · LED{' '}
              {section.devices?.led?.effectiveStatus ?? 'unassigned'}
            </p>
            <p>
              {section.currentWeightGrams ?? '—'} g · {section.weightMeasuredAt ?? 'No measurement'}
            </p>
            <ul>
              {copies.map((copy) => (
                <li key={copy.copyId}>
                  {copy.book.title} · {copy.copyId} · {copy.status}
                </li>
              ))}
            </ul>
          </>
        );
      }
      const copy = kind === 'copy' ? await api.copyDetail(id, signal) : null;
      const bookId = copy?.bookId ?? id;
      const [title, copies] = await Promise.all([
        api.bookDetail(bookId, signal),
        api.bookCopies(bookId, signal),
      ]);
      return (
        <>
          <p>
            {title.title} · {title.author} · ISBN {title.isbn ?? '—'}
          </p>
          <p>
            {copies.filter((item) => item.status === 'available').length} available of {copies.length} active
            copies
          </p>
          <ul>
            {copies.map((item) => (
              <li key={item.copyId}>
                {item.copyId === copy?.copyId ? 'Selected · ' : ''}
                {item.copyId} · {item.section.bookcaseName} · Shelf {item.section.shelfNumber} ·{' '}
                {item.section.side} · {item.registeredWeight} g · {item.status}
              </li>
            ))}
          </ul>
        </>
      );
    }
    read()
      .then((content) => {
        if (!signal.aborted) setView({ id, content });
      })
      .catch((error) => {
        if (!signal.aborted) setView({ id, content: <p role="alert">{error.message}</p> });
      });
    return () => controller.abort();
  }, [open, id, kind, revision]);
  return (
    <details
      className="record-detail"
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
        if (!event.currentTarget.open) setView(null);
      }}
    >
      <summary>{label}</summary>
      {open && (view?.id === id ? view.content : 'Loading…')}
    </details>
  );
}
