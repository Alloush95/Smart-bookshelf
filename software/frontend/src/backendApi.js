import { toInventory } from './backendInventory.js';

const publicData = {
  books: [],
  bookcases: [],
  sections: [],
  borrowings: [],
  pending: [],
  weightEvents: [],
};
const adminData = { dashboard: null, profile: null, devices: [], events: [], adminError: '' };
const publicPaths = ['/copies', '/bookcases', '/borrowings/pending', '/borrowings/history'];
const pathId = (id) => encodeURIComponent(id);

export function createBackendApi({ fetcher = globalThis.fetch } = {}) {
  const listeners = new Set();
  let snapshot = { ...publicData, ...adminData, admin: false, ready: false, error: '' };
  let token = null;
  let activeRefresh = null;

  function publish(values) {
    snapshot = { ...snapshot, ...values };
    listeners.forEach((listener) => listener());
  }

  function clearSession() {
    token = null;
    publish({ ...adminData, admin: false });
  }

  async function request(path, { method = 'GET', body, session } = {}) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (session) headers.Authorization = `Bearer ${session}`;

    let response;
    try {
      response = await fetcher(`/api/v1${path}`, {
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

    if (response.status === 401 && session && session === token) clearSession();
    const isJson = response.headers.get('content-type')?.includes('json');
    const data = isJson && response.status !== 204 ? await response.json().catch(() => null) : null;
    if (!response.ok) {
      const { code, requestId, details } = data?.error ?? {};
      const retry = Number(response.headers.get('Retry-After'));
      const message = {
        ADMIN_AUTH_REQUIRED: 'Session expired. Sign in again.',
        INVALID_CREDENTIALS: 'Check your email and password.',
        REGISTRATION_EVIDENCE_PENDING: 'Wait for a fresh stable reading before trying again.',
        CONFIRMATION_DEFERRED: 'Wait for section evidence to be reviewed.',
      }[code] ?? code?.replaceAll('_', ' ') ?? `Request failed (HTTP ${response.status})`;
      const wait = Number.isSafeInteger(retry) && retry > 0 ? ` Retry in ${retry} seconds.` : '';
      throw Object.assign(new Error(message + wait + (requestId ? ` Reference: ${requestId}` : '')), {
        status: response.status, code, requestId, details, retryAfterSeconds: retry || null,
      });
    }
    if (data === null && response.status !== 204) {
      throw new Error(`Expected JSON from ${path}. Check the API connection.`);
    }
    return data;
  }

  async function pages(path, session) {
    const items = [];
    const seen = new Set();
    let cursor = null;
    do {
      const url = cursor ? `${path}?cursor=${encodeURIComponent(cursor)}` : path;
      const page = await request(url, { session });
      if (!Array.isArray(page?.items))
        throw new Error(`Invalid API response from ${path}: expected an items array.`);
      items.push(...page.items);
      cursor = page.nextCursor ?? null;
      if (cursor && seen.has(cursor)) throw new Error(`Repeated pagination cursor from ${path}.`);
      seen.add(cursor);
    } while (cursor);
    return items;
  }

  async function loadAdmin(session) {
    const [devices, events, dashboard] = await Promise.allSettled([
      pages('/admin/devices', session),
      pages('/admin/weight-events', session),
      request('/admin/dashboard', { session }),
    ]);
    if (token !== session) return;

    const updates = {
      dashboard: dashboard.value ?? null,
      adminError: [devices, events, dashboard]
        .filter((result) => result.status === 'rejected')
        .map((result) => result.reason.message)
        .join(' '),
    };
    if (devices.status === 'fulfilled') {
      updates.devices = devices.value.map((device) => ({
        device_id: device.deviceId,
        section_id: device.sectionId,
        type: device.type,
        status: device.effectiveStatus ?? device.status,
      }));
    }
    if (events.status === 'fulfilled') {
      updates.events = events.value.map((event) => ({
        id: event.weightEventId,
        kind: event.resolutionStatus,
        text: `Section ${event.detectedSectionId ?? event.sectionId ?? '—'} · ${event.direction ?? 'weight change'}`,
        time: event.removedAt ?? event.detectedAt,
      }));
    }
    publish(updates);
  }

  async function load() {
    const session = token;
    try {
      const resources = await Promise.all(publicPaths.map((path) => pages(path)));
      publish({ ...toInventory(...resources), ready: true, error: '' });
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
    async locate(copyId) {
      await mutate(`/copies/${pathId(copyId)}/locate`, 'POST');
      return 'Locate command queued.';
    },
    async confirmBorrowing(id, { borrower_name }) {
      const borrowerName = borrower_name.trim();
      if (!borrowerName) throw new Error('Enter a borrower name.');
      await mutate(`/borrowings/${pathId(id)}/confirm`, 'POST', { borrowerName });
      return 'Borrowing confirmed.';
    },
    selectCopies(eventId, copyIds) {
      return mutate(`/weight-events/${pathId(eventId)}/select-copies`, 'POST', { copyIds });
    },
    async login({ email, access_code }) {
      const response = await request('/admin/auth/login', {
        method: 'POST',
        body: { email: email.trim(), password: access_code },
      });
      if (typeof response?.accessToken !== 'string' || !response.accessToken) {
        throw new Error('The API did not return an administrator access token.');
      }
      const session = response.accessToken;
      const profile = await request('/admin/me', { session });
      if (!profile.isActive) throw new Error('Administrator account inactive.');
      token = session;
      publish({ ...adminData, admin: true, profile });
      await activeRefresh;
      await refresh();
    },
    async signOut() {
      const session = token;
      clearSession();
      if (session) {
        try {
          await request('/admin/auth/logout', { method: 'POST', session });
        } catch {
          return 'Signed out locally. Server revocation could not be confirmed.';
        }
      }
    },
    createBookcase(name) {
      return mutate('/bookcases', 'POST', { name: name.trim() }, true);
    },
    renameBookcase(id, name) {
      return mutate(`/bookcases/${pathId(id)}`, 'PATCH', { name: name.trim() }, true);
    },
    createShelf(id) {
      return mutate(`/bookcases/${pathId(id)}/shelves`, 'POST', undefined, true);
    },
    async saveCopy(id, values) {
      const { book_id, section_id, title, author, isbn } = values;
      const details = { title: title.trim(), author: author.trim(), isbn: isbn.trim() };
      if (!details.title || !details.author) throw new Error('Enter a title and an author.');
      if (values.updateMetadata) await mutate(`/books/${pathId(book_id)}`, 'PATCH', details, true);
      if (values.moveCopy) await mutate(`/copies/${pathId(id)}`, 'PATCH', { sectionId: section_id }, true);
      return id;
    },
    archiveCopy(id) {
      return mutate(`/copies/${pathId(id)}/archive`, 'POST', {}, true);
    },
    startRegistration(sectionId, book) {
      if (!token) throw new Error('Sign in as an administrator.');
      return request(`/admin/sections/${pathId(sectionId)}/registrations`, {
        method: 'POST',
        body: book,
        session: token,
      });
    },
    completeRegistration(id) {
      if (!token) throw new Error('Sign in as an administrator.');
      return request(`/admin/registrations/${pathId(id)}/complete`, {
        method: 'POST',
        body: {},
        session: token,
      });
    },
    getRegistration(id) {
      if (!token) throw new Error('Sign in as an administrator.');
      return request(`/admin/registrations/${pathId(id)}`, { session: token });
    },
  };
}
