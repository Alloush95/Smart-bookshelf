const publicData = {
  books: [],
  bookcases: [],
  sections: [],
  borrowings: [],
  pending: [],
};
const adminData = { devices: [], events: [], adminError: '' };
const publicPaths = ['/api/books', '/api/bookcases', '/api/borrowings/pending', '/api/borrowings/history'];

function list(payload, key, path) {
  if (!Array.isArray(payload?.[key])) {
    throw new Error(`Invalid API response from ${path}: expected "${key}" array.`);
  }
  return payload[key];
}

function inventory(booksResponse, bookcasesResponse) {
  const books = list(booksResponse, 'books', publicPaths[0]).map((book) => ({
    ...book,
    isbn: book.isbn ?? '',
  }));
  const bookcases = list(bookcasesResponse, 'bookcases', publicPaths[1]);
  const sections = bookcases.flatMap((bookcase) =>
    list(bookcase, 'shelves', publicPaths[1]).flatMap((shelf) =>
      list(shelf, 'sections', publicPaths[1]).map((section) => ({
        ...section,
        shelf: shelf.number,
        bookcase_id: bookcase.id,
        previous_g: section.previous_g ?? section.weight_g,
        delta_g: section.delta_g ?? 0,
        review: section.review_required,
      })),
    ),
  );
  return { books, bookcases, sections };
}

export function createBackendApi({ fetcher = globalThis.fetch } = {}) {
  const listeners = new Set();
  let snapshot = { ...publicData, ...adminData, admin: false, ready: false, error: '' };
  let token = null;
  let activeRefresh = null;

  function publish(values) {
    snapshot = { ...snapshot, ...values };
    listeners.forEach((listener) => listener());
  }

  function signOut() {
    token = null;
    publish({ ...adminData, admin: false });
  }

  async function request(path, { method = 'GET', body, session } = {}) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (session) headers.Authorization = `Bearer ${session}`;

    let response;
    try {
      response = await fetcher(path, {
        method,
        headers,
        body: JSON.stringify(body),
        credentials: 'omit',
        cache: 'no-store',
        signal: AbortSignal.timeout(8_000),
      });
    } catch (error) {
      if (error.name === 'TimeoutError' || error.name === 'AbortError') {
        throw new Error(`The API timed out at ${path}.`);
      }
      throw new Error(`Could not reach the API at ${path}.`);
    }

    if (response.status === 401 && session && session === token) signOut();
    const isJson = response.headers.get('content-type')?.includes('json');
    const data = isJson ? await response.json() : null;
    if (!response.ok) {
      throw new Error(data?.message ?? `API request to ${path} failed (HTTP ${response.status}).`);
    }
    if (!isJson && response.status !== 204) {
      throw new Error(`Expected JSON from ${path}. Check the API connection.`);
    }
    return data;
  }

  async function loadAdmin(session) {
    try {
      const [devices, events] = await Promise.all([
        request('/api/admin/devices', { session }),
        request('/api/admin/events', { session }),
      ]);
      if (token === session) {
        publish({
          devices: list(devices, 'devices', '/api/admin/devices'),
          events: list(events, 'events', '/api/admin/events'),
          adminError: '',
        });
      }
    } catch (error) {
      if (token === session) publish({ adminError: error.message });
    }
  }

  async function load() {
    const session = token;
    try {
      const [books, bookcases, pending, history] = await Promise.all(
        publicPaths.map((path) => request(path)),
      );
      publish({
        ...inventory(books, bookcases),
        pending: list(pending, 'borrowings', publicPaths[2]),
        borrowings: list(history, 'borrowings', publicPaths[3]),
        ready: true,
        error: '',
      });
    } catch (error) {
      publish({ error: error.message });
    }
    if (session && session === token) await loadAdmin(session);
  }

  function refresh() {
    if (!activeRefresh) {
      activeRefresh = load().finally(() => {
        activeRefresh = null;
      });
    }
    return activeRefresh;
  }

  async function mutate(path, method, body, admin = false) {
    const session = admin ? token : undefined;
    if (admin && !session) throw new Error('Sign in as an administrator.');
    const result = await request(path, { method, body, session });
    // Finish any read that may have started before this mutation committed.
    await activeRefresh;
    await refresh();
    return result;
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    refresh,
    async locate(id) {
      await mutate(`/api/sections/${id}/locate`, 'POST');
      return 'Locate command sent.';
    },
    async confirmBorrowing(id, { borrower_name }) {
      const name = borrower_name.trim();
      if (!name || name.length > 80) throw new Error('Enter a borrower name of 1–80 characters.');
      await mutate(`/api/borrowings/${id}/confirm`, 'POST', { borrower_name: name });
      return 'Borrowing confirmed.';
    },
    async login({ email, access_code }) {
      const response = await request('/api/admin/login', {
        method: 'POST',
        body: { email: email.trim(), password: access_code },
      });
      if (typeof response?.access_token !== 'string' || !response.access_token) {
        throw new Error('The API did not return an administrator access token.');
      }
      token = response.access_token;
      publish({ ...adminData, admin: true });
      // The next refresh loads protected resources using the new token.
      await activeRefresh;
      await refresh();
    },
    signOut,
    createBookcase(name) {
      return mutate('/api/admin/bookcases', 'POST', { name: name.trim() }, true);
    },
    createShelf(id) {
      return mutate(`/api/admin/bookcases/${id}/shelves`, 'POST', undefined, true);
    },
    async saveCopy(id, values) {
      const details = {
        title: values.title.trim(),
        author: values.author.trim(),
        isbn: values.isbn.trim(),
        section_id: values.section_id,
      };
      if (!details.title || !details.author) throw new Error('Enter a title and an author.');
      if (id) {
        await mutate(
          `/api/admin/book-copies/${id}`,
          'PATCH',
          { ...details, weight_g: values.weight_g },
          true,
        );
        return id;
      }
      const result = await mutate('/api/admin/books', 'POST', details, true);
      return result?.copy_id ?? null;
    },
    archiveCopy(id) {
      return mutate(`/api/admin/book-copies/${id}`, 'DELETE', undefined, true);
    },
  };
}
