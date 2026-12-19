import { toInventory } from './backendInventory.js';

const publicData = {
  catalogue: [],
  books: [],
  bookcases: [],
  sections: [],
  borrowings: [],
  pending: [],
  weightEvents: [],
};
const adminData = {
  dashboard: null,
  profile: null,
  devices: [],
  retiredDevices: [],
  events: [],
  adminError: '',
};
const publicPaths = ['/copies', '/bookcases', '/borrowings/pending', '/borrowings/history', '/books'];
const pathId = (id) => encodeURIComponent(id);

export function createBackendApi({ fetcher = globalThis.fetch } = {}) {
  const listeners = new Set();
  let snapshot = { ...publicData, ...adminData, admin: false, ready: false, error: '' };
  let token = null;
  let activeRefresh = null;
  let dirty = false;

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
      const message =
        {
          ADMIN_AUTH_REQUIRED: 'Session expired. Sign in again.',
          INVALID_CREDENTIALS: 'Check your email and password.',
          REGISTRATION_EVIDENCE_PENDING: 'Wait for a fresh stable reading before trying again.',
          WEIGHT_EVENT_RESOLUTION_CONFLICT:
            'Evidence or event status changed. Review the current event again.',
          BORROWING_CANCELLATION_CONFLICT:
            'Check the hold, restored copy and latest stable reading before retrying.',
          SHELF_NOT_PRISTINE: 'This shelf has history and cannot be deleted.',
          SHELF_NOT_EMPTY: 'Remove assignments before deleting this shelf.',
          BOOKCASE_NOT_EMPTY: 'Remove all shelves before deleting this bookcase.',
          CONFIRMATION_DEFERRED: 'Wait for section evidence to be reviewed.',
        }[code] ??
        code?.replaceAll('_', ' ') ??
        `Request failed (HTTP ${response.status})`;
      const wait = Number.isSafeInteger(retry) && retry > 0 ? ` Retry in ${retry} seconds.` : '';
      throw Object.assign(new Error(message + wait + (requestId ? ` Reference: ${requestId}` : '')), {
        status: response.status,
        code,
        requestId,
        details,
        retryAfterSeconds: retry || null,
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
      const url = cursor
        ? `${path}${path.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(cursor)}`
        : path;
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
      pages('/admin/devices?lifecycle=all', session),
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
      updates.retiredDevices = devices.value.filter((device) => device.retiredAt);
      updates.devices = devices.value
        .filter((device) => !device.retiredAt)
        .map((device) => ({
          device_id: device.deviceId,
          address: device.hardwareAddress,
          sensorId: device.sensorId,
          section_id: device.sectionId,
          type: device.type,
          status: device.effectiveStatus ?? device.status,
        }));
    }
    if (events.status === 'fulfilled') {
      updates.events = events.value.map((event) => ({
        ...event,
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
      activeRefresh = (async () => {
        do {
          dirty = false;
          await load();
        } while (dirty);
      })().finally(() => {
        activeRefresh = null;
      });
    }
    return activeRefresh;
  }

  function invalidate() {
    dirty = true;
    return refresh();
  }

  async function mutate(path, method, body, admin = false) {
    const session = admin ? token : undefined;
    if (admin && !session) throw new Error('Sign in as an administrator.');
    try {
      const result = await request(path, { method, body, session });
      await invalidate();
      if (admin && token !== session) throw new Error('Session changed. Check the latest inventory.');
      return result;
    } catch (error) {
      if (!error.status || [404, 409, 503].includes(error.status)) await invalidate();
      // Preserve the exact proof for an explicit replay after an uncertain result.
      if (
        admin &&
        session === token &&
        (!error.status || error.status >= 500) &&
        (path.endsWith('/resolve') || body?.reason === 'incorrect_borrowing')
      ) {
        error.retryDecision = () => {
          if (token !== session) throw new Error('Session changed. Review the current evidence.');
          return mutate(path, method, body, true);
        };
      }
      throw error;
    }
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    refresh,
    connect(Stream = globalThis.EventSource) {
      if (!Stream) return () => {};
      const stream = new Stream('/api/v1/events');
      stream.onopen = () => {
        publish({ connected: true });
        invalidate();
      };
      stream.onerror = () => publish({ connected: false });
      for (const name of [
        'borrowing.pending',
        'borrowing.confirmed',
        'copy.returned',
        'weight-event.resolution-required',
      ]) {
        stream.addEventListener(name, invalidate);
      }
      return () => stream.close();
    },
    async locate(copyId) {
      const location = await request(`/copies/${pathId(copyId)}/location`);
      if (location.status !== 'available') {
        await invalidate();
        throw new Error('This copy is no longer available.');
      }
      const section = await request(`/sections/${pathId(location.sectionId)}`);
      if (section.devices?.led?.effectiveStatus !== 'online') {
        return `LED unavailable. ${section.bookcase.name} · Shelf ${section.shelf.shelfNumber} · ${section.side}`;
      }
      await mutate(`/copies/${pathId(copyId)}/locate`, 'POST');
      return 'Locate request accepted. Command queued.';
    },
    async confirmBorrowing(id, { borrower_name }) {
      const borrowerName = borrower_name.trim();
      if (
        !borrowerName ||
        [...borrowerName].length > 120 ||
        /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(borrowerName) ||
        !/[^\s\p{Cf}]/u.test(borrowerName)
      )
        throw new Error('Enter a borrower name.');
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
    async eventDetail(id) {
      const session = token;
      if (!session) throw new Error('Sign in as an administrator.');
      const detail = await request(`/admin/weight-events/${pathId(id)}`, { session });
      if (token !== session) throw new Error('Session changed.');
      return detail;
    },
    resolveEvent(id, decision) {
      return mutate(`/admin/weight-events/${pathId(id)}/resolve`, 'POST', decision, true);
    },
    cancelBorrowing(id, proof) {
      return mutate(`/admin/borrowings/${pathId(id)}/cancel`, 'POST', proof, true);
    },
    saveTitle(id, metadata) {
      return id
        ? mutate(`/books/${pathId(id)}`, 'PATCH', metadata, true)
        : mutate('/books', 'POST', metadata, true);
    },
    renumberShelf(id, shelfNumber) {
      return mutate(`/shelves/${pathId(id)}`, 'PATCH', { shelfNumber }, true);
    },
    deleteShelf(id) {
      return mutate(`/shelves/${pathId(id)}`, 'DELETE', undefined, true);
    },
    deleteBookcase(id) {
      return mutate(`/bookcases/${pathId(id)}`, 'DELETE', undefined, true);
    },
    configureSection(id, values) {
      return mutate(`/sections/${pathId(id)}`, 'PATCH', values, true);
    },
    saveDevice(id, fields) {
      return id
        ? mutate(`/admin/devices/${pathId(id)}`, 'PATCH', fields, true)
        : mutate('/admin/devices', 'POST', fields, true);
    },
    retireDevice(id) {
      return mutate(`/admin/devices/${pathId(id)}`, 'DELETE', undefined, true);
    },
    pulse(id) {
      return mutate(`/admin/sections/${pathId(id)}/led`, 'POST', { state: 'on', durationMs: 10000 }, true);
    },
    async preview(id) {
      const session = token;
      if (!session) throw new Error('Sign in as an administrator.');
      const path = `/admin/sections/${pathId(id)}/reconciliation`;
      const first = await request(path, { session });
      const inventory = [...first.inventoryPage.items];
      let cursor = first.inventoryPage.nextCursor;
      const seen = new Set();
      while (cursor && token === session) {
        if (seen.has(cursor)) throw new Error('Repeated inventory cursor. Refresh the preview.');
        seen.add(cursor);
        const page = await request(path + '?inventoryCursor=' + encodeURIComponent(cursor), { session });
        if (page.inventorySnapshotToken !== first.inventorySnapshotToken) {
          throw new Error('Inventory changed. Refresh the preview.');
        }
        inventory.push(...page.inventoryPage.items);
        cursor = page.inventoryPage.nextCursor;
      }
      if (
        token !== session ||
        new Set(inventory.map((item) => item.copyId)).size !== first.assignedCopyCount ||
        inventory.length !== first.assignedCopyCount
      )
        throw new Error('Incomplete inventory. Refresh the preview.');
      return { ...first, inventory };
    },
    reconcile(id, proof) {
      return mutate(`/admin/sections/${pathId(id)}/reconciliation`, 'POST', proof, true);
    },
    createBookcase(name, location) {
      return mutate('/bookcases', 'POST', { name: name.trim(), location }, true);
    },
    renameBookcase(id, name, location) {
      return mutate(`/bookcases/${pathId(id)}`, 'PATCH', { name: name?.trim(), location }, true);
    },
    createShelf(id, shelfNumber) {
      return mutate(`/bookcases/${pathId(id)}/shelves`, 'POST', { shelfNumber }, true);
    },
    async saveCopy(id, values) {
      const { book_id, section_id, title, author, isbn } = values;
      const details = { title: title.trim(), author: author.trim(), isbn: isbn.trim() || null };
      if (!details.title || !details.author) throw new Error('Enter a title and an author.');
      if (values.updateMetadata) await mutate(`/books/${pathId(book_id)}`, 'PATCH', details, true);
      if (values.moveCopy) await mutate(`/copies/${pathId(id)}`, 'PATCH', { sectionId: section_id }, true);
      return id;
    },
    archiveCopy(id, reason) {
      return mutate(`/copies/${pathId(id)}/archive`, 'POST', { reason: reason.trim() }, true);
    },
    startRegistration(sectionId, book) {
      if (book.physicalInventoryConfirmed !== true) throw new Error('Verify the physical inventory first.');
      return mutate(`/admin/sections/${pathId(sectionId)}/registrations`, 'POST', book, true);
    },
    completeRegistration(id, action) {
      return mutate(`/admin/registrations/${pathId(id)}/complete`, 'POST', { action }, true);
    },
    cancelRegistration(id, reason) {
      return mutate(`/admin/registrations/${pathId(id)}/cancel`, 'POST', { reason }, true);
    },
    async getRegistration(id) {
      const session = token;
      if (!session) throw new Error('Sign in as an administrator.');
      const result = await request(`/admin/registrations/${pathId(id)}`, { session });
      if (token !== session) throw new Error('Session changed.');
      return result;
    },
  };
}
