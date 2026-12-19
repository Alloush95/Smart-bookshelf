import { issueText, validateMetadata, evidenceKey, registrationContext } from './contract.js';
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
const resources = ['copies', 'bookcases', 'pending', 'history', 'catalogue'];
const publicPaths = ['/copies', '/bookcases', '/borrowings/pending', '/borrowings/history', '/books'];
const pathId = (id) => encodeURIComponent(id);

export function createBackendApi({ fetcher = globalThis.fetch } = {}) {
  const listeners = new Set();
  let snapshot = {
    ...publicData,
    ...adminData,
    admin: false,
    ready: false,
    error: '',
    failures: {},
    revision: 0,
    invalidation: 0,
    loginAfter: 0,
  };
  const cache = publicPaths.map(() => []);
  let generation = 0,
    expiryTimer;
  let privateReads = new AbortController();
  let token = null;
  let activeRefresh = null;
  let dirty = false;

  function publish(values) {
    snapshot = { ...snapshot, ...values };
    listeners.forEach((listener) => listener());
  }

  function clearSession(reason = '') {
    generation++;
    clearTimeout(expiryTimer);
    privateReads.abort();
    privateReads = new AbortController();
    token = null;
    publish({ ...adminData, admin: false, expiresAt: null, sessionMessage: reason, holds: {} });
  }

  async function request(path, { method = 'GET', body, session, signal } = {}) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (session) headers.Authorization = `Bearer ${session}`;

    const timeout = AbortSignal.timeout(8000);
    const signals = [timeout, signal];
    if (session && session === token && method === 'GET') signals.push(privateReads.signal);
    let response;
    try {
      response = await fetcher(`/api/v1${path}`, {
        method,
        headers,
        body: JSON.stringify(body),
        credentials: 'omit',
        cache: 'no-store',
        signal: AbortSignal.any(signals.filter(Boolean)),
      });
    } catch (error) {
      if (error.name === 'TimeoutError' || error.name === 'AbortError') {
        throw new Error(`The API timed out at ${path}.`);
      }
      throw new Error(`Could not reach the API at ${path}.`);
    }

    if (response.status === 401 && session && session === token)
      clearSession('Session expired. Sign in again.');
    const isJson = response.headers.get('content-type')?.includes('json');
    const data = isJson && response.status !== 204 ? await response.json().catch(() => null) : null;
    if (!response.ok) {
      const { code, requestId, details } = data?.error ?? {};
      const rawRetry = response.headers.get('Retry-After');
      const seconds = /^[0-9]+$/.test(rawRetry ?? '') ? Number(rawRetry) : 0;
      const retry = Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null;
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
          SECTION_CAPACITY_BELOW_RESERVED_WEIGHT: 'Capacity must cover all assigned copies, including loans.',
          SECTION_CAPACITY_BELOW_MEASURED_WEIGHT: 'Capacity must cover the measured load.',
          SECTION_CAPACITY_MEASUREMENT_UNVERIFIED:
            'Obtain a fresh stable measurement before lowering the capacity.',
          SECTION_WEIGHT_CAPACITY_EXCEEDED: 'This load exceeds section capacity.',
          VALIDATION_ERROR: 'Check the submitted fields.',
          CONFIRMATION_DEFERRED: 'Wait for section evidence to be reviewed.',
        }[code] ??
        code?.replaceAll('_', ' ') ??
        `Request failed (HTTP ${response.status})`;
      const wait = Number.isSafeInteger(retry) && retry > 0 ? ` Retry in ${retry} seconds.` : '';
      throw Object.assign(
        new Error(message + issueText(details) + wait + (requestId ? ` Reference: ${requestId}` : '')),
        {
          status: response.status,
          code,
          requestId,
          details,
          retryAfterSeconds: retry || null,
        },
      );
    }
    if (data === null && response.status !== 204) {
      throw new Error(`Expected JSON from ${path}. Check the API connection.`);
    }
    return data;
  }

  async function pages(path, session, signal) {
    const items = [];
    const seen = new Set();
    let cursor = null;
    do {
      if (signal?.aborted) throw signal.reason;
      if (session && session !== token) throw new Error('Session changed.');
      const url = cursor
        ? `${path}${path.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(cursor)}`
        : path;
      const page = await request(url, { session, signal });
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
      request('/admin/weight-events', { session }).then((page) => page.items),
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
    const failures = { ...snapshot.failures };
    const loading = Object.fromEntries(resources.map((key) => [key, true]));
    publish({ loading: { ...loading } });
    await Promise.all(
      publicPaths.map(async (path, i) => {
        const key = resources[i];
        try {
          // Only the shelf hierarchy and unresolved queue require full coverage.
          const items = ['bookcases', 'pending'].includes(key)
            ? await pages(path)
            : (await request(path)).items;
          if (!Array.isArray(items)) throw new Error('Expected a list.');
          cache[i] = items;
          delete failures[key];
        } catch (error) {
          failures[key] = error.message;
        }
        loading[key] = false;
        publish({
          ...toInventory(...cache),
          ready: true,
          loading: { ...loading },
          failures: { ...failures },
          error: Object.entries(failures)
            .map(([name, msg]) => name + ': ' + msg)
            .join(' '),
        });
      }),
    );
    if (session && session === token) await loadAdmin(session);
    publish({ revision: snapshot.revision + 1, holds: {} });
  }

  // For predicates not supported by a route, advance through empty server
  // pages and look ahead to the next actual match. Keep only one result page.
  async function matchingPage(path, params, signal, accept) {
    let cursor = params.cursor,
      result;
    const seen = new Set();
    do {
      if (seen.has(cursor)) throw new Error('Repeated pagination cursor.');
      seen.add(cursor);
      const data = await page(path, { ...params, cursor }, signal);
      const items = data.items.filter(accept);
      if (items.length) {
        if (result) return { items: result, nextCursor: cursor };
        result = items;
      }
      cursor = data.nextCursor;
    } while (cursor);
    return { items: result ?? [], nextCursor: null };
  }

  function page(path, params = {}, signal, session) {
    if (signal?.aborted) throw signal.reason;
    if (session && session !== token) throw new Error('Session changed.');
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params))
      if (value != null && value !== '') query.set(key, value);
    return request(path + (query.size ? '?' + query : ''), { signal, session });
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
    publish({ invalidation: snapshot.invalidation + 1, holds: {} });
    dirty = true;
    return refresh();
  }

  async function mutate(path, method, body, admin = false) {
    const session = admin ? token : undefined;
    if (admin && !session) throw new Error('Sign in as an administrator.');
    if (admin && body) validateMetadata(body);
    try {
      const result = await request(path, { method, body, session });
      await invalidate();
      if (admin && token !== session) throw new Error('Session changed. Check the latest inventory.');
      return result;
    } catch (error) {
      if (!error.status || error.status >= 500 || [404, 409].includes(error.status)) await invalidate();
      if (!error.status || error.status >= 500)
        error.message += ' Verify the current state before retrying. The write may have succeeded.';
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
    cataloguePage({ sectionId, bookId, status, ...params }, signal) {
      if (!sectionId && !bookId && !status) return page('/books', params, signal);
      return matchingPage(
        '/books',
        params,
        signal,
        (book) =>
          (!bookId || book.bookId === bookId) &&
          book.copies.some(
            (copy) => (!sectionId || copy.sectionId === sectionId) && (!status || copy.status === status),
          ),
      );
    },
    async eventPage({ resolutionStatus, ...params }, signal) {
      const session = token;
      if (!session) throw new Error('Sign in as an administrator.');
      let data;
      if (resolutionStatus === 'open') {
        // Each status has its own server cursor. Never walk through resolved
        // history to find open work, even on a section with years of events.
        const statuses = ['awaiting_candidate_selection', 'unmatched', 'awaiting_admin_resolution'];
        const active = statuses.filter((status) => !params.cursor || params.cursor[status]);
        const groups = await Promise.all(
          active.map(async (status) => {
            const result = await page(
              '/admin/weight-events',
              {
                ...params,
                resolutionStatus: status,
                limit: Math.max(1, Math.floor((params.limit ?? 20) / statuses.length)),
                cursor: params.cursor?.[status],
              },
              signal,
              session,
            );
            return { status, ...result };
          }),
        );
        const cursors = Object.fromEntries(
          groups.filter((group) => group.nextCursor).map((group) => [group.status, group.nextCursor]),
        );
        data = {
          items: groups
            .flatMap((group) => group.items)
            .sort((a, b) => a.weightEventId.localeCompare(b.weightEventId)),
          nextCursor: Object.keys(cursors).length ? cursors : null,
        };
      } else {
        data = await page(
          '/admin/weight-events',
          { ...params, resolutionStatus: resolutionStatus === 'all' ? undefined : resolutionStatus },
          signal,
          session,
        );
      }
      if (session !== token) throw new Error('Session changed.');
      return data;
    },
    copyPage: (params, signal) => page('/copies', params, signal),
    historyPage: (params, signal) => page('/borrowings/history', params, signal),
    bookDetail: (id, signal) => request(`/books/${pathId(id)}`, { signal }),
    bookCopies: (id, signal) => pages(`/books/${pathId(id)}/copies`, undefined, signal),
    copyDetail: (id, signal) => request(`/copies/${pathId(id)}`, { signal }),
    caseDetail: (id, signal) => request(`/bookcases/${pathId(id)}`, { signal }),
    sectionDetail: (id, signal) => request(`/sections/${pathId(id)}`, { signal }),
    sectionCopies: (id, signal) => pages(`/sections/${pathId(id)}/copies`, undefined, signal),
    loanDetail: (id, signal) => request(`/borrowings/${pathId(id)}`, { signal }),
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
      if (snapshot.loginAfter > Date.now()) throw new Error('Wait before signing in again.');
      const attempt = ++generation;
      let session;
      try {
        const response = await request('/admin/auth/login', {
          method: 'POST',
          body: { email: email.trim(), password: access_code },
        });
        session = response?.accessToken;
        if (typeof session !== 'string' || !session) throw new Error('Missing administrator access token.');
        if (attempt !== generation) throw new Error('Sign-in superseded.');
        const profile = await request('/admin/me', { session });
        const expiry = response.expiresAt
          ? Date.parse(response.expiresAt)
          : Date.now() + (response.expiresIn ?? 3600) * 1000;
        if (attempt !== generation || !profile.isActive || !Number.isFinite(expiry) || expiry <= Date.now())
          throw new Error('Session no longer valid. Sign in again.');
        clearTimeout(expiryTimer);
        privateReads.abort();
        privateReads = new AbortController();
        token = session;
        expiryTimer = setTimeout(() => {
          if (token === session) clearSession('Session expired. Sign in again.');
        }, expiry - Date.now());
        expiryTimer.unref?.();
        publish({
          ...adminData,
          admin: true,
          profile,
          expiresAt: expiry,
          loginAfter: 0,
          sessionMessage: '',
          holds: {},
        });
      } catch (error) {
        if (attempt === generation && [429, 503].includes(error.status) && error.retryAfterSeconds)
          publish({ loginAfter: Date.now() + error.retryAfterSeconds * 1000 });
        if (session && session !== token)
          await request('/admin/auth/logout', { method: 'POST', session }).catch(() => {});
        throw error;
      }
      await invalidate();
      if (token !== session) throw new Error('Session expired. Sign in again.');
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
    async sectionStatus(id, signal) {
      const session = token;
      if (!session) throw new Error('Sign in as an administrator.');
      const version = snapshot.invalidation;
      const result = await request(`/admin/sections/${pathId(id)}/reconciliation?inventoryLimit=1`, {
        session,
        signal,
      });
      if (session !== token || signal?.aborted || version !== snapshot.invalidation) return;
      publish({ holds: { ...snapshot.holds, [id]: result.requiresReconciliation } });
      return result;
    },
    async preview(id) {
      const session = token;
      if (!session) throw new Error('Sign in as an administrator.');
      const path = `/admin/sections/${pathId(id)}/reconciliation`;
      const version = snapshot.invalidation;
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
      if (version !== snapshot.invalidation) throw new Error('Section changed. Refresh the preview.');
      publish({ holds: { ...snapshot.holds, [id]: first.requiresReconciliation } });
      return { ...first, inventory };
    },
    async verifyPreview(previous) {
      const current = await this.preview(previous.sectionId);
      if (evidenceKey(previous) !== evidenceKey(current))
        throw new Error('Evidence changed. Review the latest snapshot again.');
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
      const patch = Object.fromEntries(
        Object.entries(details).filter(
          ([field, value]) => value !== (values.originalMetadata?.[field] || null),
        ),
      );
      const updateMetadata = Object.keys(patch).length > 0;
      if (updateMetadata) await mutate(`/books/${pathId(book_id)}`, 'PATCH', patch, true);
      if (values.moveCopy) {
        try {
          await mutate(`/copies/${pathId(id)}`, 'PATCH', { sectionId: section_id }, true);
        } catch (error) {
          if (updateMetadata) {
            error.metadataSaved = true;
            error.message = 'Title details saved. The move was not confirmed. ' + error.message;
          }
          throw error;
        }
      }
      return id;
    },
    archiveCopy(id, reason) {
      return mutate(`/copies/${pathId(id)}/archive`, 'POST', { reason: reason.trim() }, true);
    },
    async registerVerified(sectionId, book, key) {
      const session = token;
      await activeRefresh;
      if (!session || session !== token) throw new Error('Session changed.');
      await refresh();
      const context = registrationContext(snapshot, sectionId);
      if (!session || session !== token || !context.valid || context.key !== key)
        throw new Error('Section, title or inventory changed. Verify the current selection again.');
      if (book.bookId && !snapshot.catalogue.some((item) => item.bookId === book.bookId)) {
        await this.bookDetail(book.bookId);
        if (session !== token || registrationContext(snapshot, sectionId).key !== key)
          throw new Error('Selection changed.');
      }
      return this.startRegistration(sectionId, book);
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
