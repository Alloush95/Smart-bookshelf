import { useState } from 'react';
import { useTitles } from './Browse.jsx';
import { api } from './api.js';

export function TitleEditor({ state, run, busy }) {
  const [open, setOpen] = useState(false);
  const { items: catalogue, controls } = useTitles(state, open);
  const [id, setId] = useState('');
  const book = catalogue.find((item) => item.bookId === id);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Create or edit a catalogue title</summary>
      {controls}
      <label className="field">
        Catalogue title
        <select value={id} onChange={(event) => setId(event.target.value)}>
          {id && !book && (
            <option value={id} disabled>
              Choose a current title
            </option>
          )}
          <option value="">New title without a physical copy</option>
          {catalogue.map((item) => (
            <option key={item.bookId} value={item.bookId}>
              {item.title} · {item.author} · {item.isbn ?? item.bookId}
            </option>
          ))}
        </select>
      </label>
      <form
        key={book?.bookId ?? 'new'}
        onSubmit={async (event) => {
          event.preventDefault();
          if (id && !book) return;
          const form = event.currentTarget;
          const fields = new FormData(form);
          const metadata = {};
          for (const field of ['title', 'author', 'isbn']) {
            const value = fields.get(field).trim() || null;
            if (!book || book[field] !== value) metadata[field] = value;
          }
          if (!Object.keys(metadata).length) return;
          if (await run(() => api.saveTitle(book?.bookId, metadata))) {
            form.reset();
            setId('');
          }
        }}
      >
        <label className="field">
          Title
          <input name="title" defaultValue={book?.title} placeholder="Up to 300 characters" required />
        </label>
        <label className="field">
          Author
          <input name="author" defaultValue={book?.author} placeholder="Up to 200 characters" required />
        </label>
        <label className="field">
          ISBN (optional)
          <input name="isbn" defaultValue={book?.isbn ?? ''} placeholder="Up to 32 characters" />
        </label>
        <button className="secondary" disabled={busy || Boolean(id && !book)}>
          {book ? 'Save for all copies' : 'Create title'}
        </button>
      </form>
    </details>
  );
}

export function HierarchyActions({ bookcase, run, busy }) {
  return (
    <details>
      <summary>Manage shelves and location</summary>
      <div className="actions">
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => {
            const location = window.prompt(
              'Set location for ' + bookcase.name + '. Leave blank to clear it.',
            );
            if (location !== null)
              run(() => api.renameBookcase(bookcase.id, undefined, location.trim() || null));
          }}
        >
          Set location
        </button>
        <button
          type="button"
          className="danger"
          disabled={busy || bookcase.shelves.length > 0}
          onClick={() => {
            if (window.confirm('Delete empty bookcase ' + bookcase.name + '?'))
              run(() => api.deleteBookcase(bookcase.id));
          }}
        >
          Delete empty bookcase
        </button>
      </div>
      {bookcase.shelves.map((shelf) => (
        <div key={shelf.shelfId} className="actions">
          <span>Shelf {shelf.shelfNumber}</span>
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => {
              const number = window.prompt('New number for shelf ' + shelf.shelfNumber);
              if (number !== null)
                run(() => {
                  if (!/^[1-9][0-9]*$/.test(number) || Number(number) > 2147483647)
                    throw new Error('Use a shelf number from 1 to 2147483647.');
                  return api.renumberShelf(shelf.shelfId, Number(number));
                });
            }}
          >
            Renumber
          </button>
          <button
            type="button"
            className="danger"
            disabled={busy || shelf.sections.some((section) => section.copies.length)}
            onClick={() => {
              if (
                window.confirm(
                  'Delete shelf ' +
                    shelf.shelfNumber +
                    ' and both sections from ' +
                    bookcase.name +
                    '? Only unused shelves can be deleted.',
                )
              )
                run(() => api.deleteShelf(shelf.shelfId));
            }}
          >
            Delete unused shelf
          </button>
        </div>
      ))}
    </details>
  );
}
