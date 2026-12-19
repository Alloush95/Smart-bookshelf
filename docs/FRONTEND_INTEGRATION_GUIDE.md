# Smart Bookshelf frontend integration guide

## Contents

1. [Purpose and scope](#purpose-and-scope)
2. [Connecting to the backend](#connecting-to-the-backend)
3. [API conventions](#api-conventions)
4. [Frontend operation reference](#frontend-operation-reference)
5. [Recommended API client](#recommended-api-client)
6. [Administrator sessions](#administrator-sessions)
7. [Public catalogue and inventory](#public-catalogue-and-inventory)
8. [Pagination and search](#pagination-and-search)
9. [Locate and LED feedback](#locate-and-led-feedback)
10. [Public borrowing and returns](#public-borrowing-and-returns)
11. [Administrator dashboard](#administrator-dashboard)
12. [Inventory and hierarchy management](#inventory-and-hierarchy-management)
13. [Device administration](#device-administration)
14. [Physical registration](#physical-registration)
15. [Section capacity](#section-capacity)
16. [Weight event resolution](#weight-event-resolution)
17. [Borrowing cancellation](#borrowing-cancellation)
18. [Section reconciliation](#section-reconciliation)
19. [SSE integration](#sse-integration)
20. [Resource refresh strategy](#resource-refresh-strategy)
21. [Errors and retries](#errors-and-retries)
22. [Recommended frontend state](#recommended-frontend-state)
23. [Browser verification checklist](#browser-verification-checklist)
24. [Evidence and limitations](#evidence-and-limitations)
25. [Related documentation](#related-documentation)

## Purpose and scope

Use this handbook to connect React to the Phase 6 backend. Start with a catalogue read, then add session handling, workflow screens and live refresh. The [API contract](API_CONTRACT.md) remains authoritative for wire formats, exhaustive errors and examples. The operation tables below describe implemented routes. Screen designs, code snippets, proxy configuration and cache policies are recommendations for the frontend team.

**Checkpoint.** `Alloush95/Smart-bookshelf`, branch `docs/backend-handoff`, `4482cc40b82314c2a45ba74f48079e35be0d77d4` after DOC-04. Backend Phases 1–6 were merged into `main` at `76dad3201d8575b01aa18e883b724131f1f2aa00`. Actual React integration remains unverified. Phase 7 has not started.

```mermaid
flowchart LR
    R["React UI to integrate"] -->|HTTP REST and stream subscription| B["Node.js and Express"]
    B -->|REST responses and SSE| R
    C["Controller or simulator"] -->|Reports and polls| B
    B -->|HTTP responses| C
    B -->|Prisma| D[("PostgreSQL")]
```

React displays snapshots, collects user decisions and requests supported changes. The backend authenticates, checks physical evidence and owns inventory, loans and commands. The browser never accesses PostgreSQL, controls GPIO or impersonates a controller. Controller secrets would expose hardware reporting authority. The four hardware routes belong exclusively to provisioned controllers.

The contract identifies provisional inventory, borrowing and hardware decisions awaiting team confirmation. Integrate the current behavior and revisit provisional limits with the team. Historical FastAPI, MQTT, Socket.IO and unversioned business paths are outside this interface.

## Connecting to the backend

The standard local origin is `http://localhost:3000` unless the operator changes `PORT`. Business paths use `/api/v1`. Check `GET /api/health` **outside** that prefix. Expect HTTP 200 with this body.

```json
{"status":"ok","message":"Backend is running"}
```

This proves process liveness. Check `GET /api/v1/books?limit=1` for database connectivity. An empty 200 page is valid. Perform both checks through the browser's intended origin or proxy. A request working in a terminal does not establish browser access.

| Environment | Connection guidance |
|---|---|
| Standard [Express app](../software/backend/src/app.js) | No general cross-origin browser allowance. Use same-origin paths. The [SSE handler](../software/backend/src/controllers/events.controller.js) checks a supplied Origin against request protocol and Host or an explicitly allowed response origin. |
| Local React development | Recommended Vite proxy example below. Forward all of `/api`, including health and streaming, without stripping the prefix. Preserve the browser Host for the local HTTP origin check. Verify streaming without buffering. |
| [Simulator](../software/backend/scripts/hardware-simulator.js) | Use its printed loopback origin. It allows `http://localhost:5173` and `http://127.0.0.1:5173` for browser reads and SSE. Cross-origin OPTIONS permits only POST to public name confirmation and candidate selection with Content-Type as the only requested header. Other preflights receive 403. This does not enable cross-origin administrator flows. |
| LAN or future deployment | Localhost means the browser's machine. Use an approved reachable host or a local proxy targeting it. The simulator binds to loopback. Prefer one HTTPS origin in deployment. Proxy trust, matching public protocol and Host, SSE forwarding and any separate-origin CORS policy still require configuration and testing. |

```js
// Suggested Vite configuration fragment for local HTTP development
export default {
  server: { proxy: { "/api": { target: "http://127.0.0.1:3000", changeOrigin: false } } }
};
```

Keep browser security enabled. A proxy changes how requests reach the backend and grants no administrator privileges. Use a trusted, fixed API destination. Never place secrets in public build variables.

## API conventions

- GET reads, POST creates or requests an action, PATCH applies a supported correction and DELETE follows the specific removal or retirement rules. Substitute actual UUIDs for braces. Client examples below use relative paths under `/api/v1`.
- Send only the documented camelCase fields. Use UTF-8 `application/json` when a body is required. Omit the body entirely otherwise, including Locate, logout and DELETE. Do not send an empty JSON object in their place. Admin JSON writes generally allow 8 KiB uncompressed. Login allows 4,096 bytes.
- Parse JSON except for empty 204 responses and the SSE stream. Preserve nullable values. Parse ISO 8601 UTC timestamps for display and retain raw values for comparison. Preserve exact decimal strings and sequence strings. Public inventory also contains numeric gram values. Never infer an identity or authorize a write from a rounded display value.
- Pass each supported query key once. Validated routes reject unknown and repeated keys. The table marks ignored query strings explicitly for book, copy, bookcase and location detail and Locate. Health also ignores queries. Omit them even there. Section detail rejects them.
- Public calls require no reader account. An administrator session is required even for protected writes outside `/admin`. Keep public requests free of credentials.

## Frontend operation reference

Use the linked [contract route table](API_CONTRACT.md#implemented-route-reference) for every row, including full error lists. Each success code below gives the response to consume. A read replaces the indicated view. For writes, invalidate the listed resources and follow the [refresh matrix](#resource-refresh-strategy). The last column is frontend guidance. All protected calls can return 401. Shared validation, payload and server errors are covered under [errors](#errors-and-retries).

The 47 operations comprise 11 inventory, five borrowing, 30 administrator workflow calls including public login, and one stream. The separate health check and four controller-only calls are excluded. “Admin” means one administrator Bearer header. A dash means omit. Body entries name JSON fields or the workflow variant explained below. A question mark marks an optional field.

### Public inventory

| Method and path | Access | Query | Body | Success and use | Common errors | Refresh |
|---|---|---|---|---|---|---|
| `GET /api/v1/books` | Public | `q, limit, cursor` | — | 200 Search titles → catalogue page | 400 query | Catalogue |
| `GET /api/v1/books/{bookId}` | Public | Ignored | — | 200 Read title → metadata | 400/404 | Book |
| `GET /api/v1/books/{bookId}/copies` | Public | `limit, cursor` | — | 200 List title copies → copy page | 400/404 | Book copies |
| `GET /api/v1/copies` | Public | `bookId, sectionId, status, limit, cursor` | — | 200 Filter inventory → copy page | 400 filters | Copies |
| `GET /api/v1/copies/{copyId}` | Public | Ignored | — | 200 Read item → copy | 400/404 | Copy |
| `GET /api/v1/bookcases` | Public | `limit, cursor` | — | 200 Browse layout → hierarchy page | 400 cursor | Bookcases |
| `GET /api/v1/bookcases/{bookcaseId}` | Public | Ignored | — | 200 Read layout → hierarchy | 400/404 | Bookcase |
| `GET /api/v1/sections/{sectionId}` | Public | — | — | 200 Inspect section → section detail | 400/404 | Section |
| `GET /api/v1/sections/{sectionId}/copies` | Public | `limit, cursor` | — | 200 List assigned items → copy page | 400/404 | Section copies |
| `GET /api/v1/copies/{copyId}/location` | Public | Ignored | — | 200 Read assignment → location | 400/404 | Location |
| `POST /api/v1/copies/{copyId}/locate` | Public | Ignored | — | 202 Request light → command receipt | 400 body, 404/409 LED or copy | Copy, location, section |

### Public borrowing

| Method and path | Access | Query | Body | Success and use | Common errors | Refresh |
|---|---|---|---|---|---|---|
| `GET /api/v1/borrowings/pending` | Public | `limit, cursor` | — | 200 Find pending work → mixed page | 400 cursor | Pending |
| `GET /api/v1/borrowings/{borrowingId}` | Public | — | — | 200 Read loan → detail | 400/404 | Loan |
| `GET /api/v1/borrowings/history` | Public | `copyId, from, to, limit, cursor` | — | 200 Browse loans → history page | 400 range or cursor | History |
| `POST /api/v1/borrowings/{borrowingId}/confirm` | Public | — | borrowerName | 200 Confirm name → updated loan fields | 404/409 state, name or evidence | Loans, inventory |
| `POST /api/v1/weight-events/{weightEventId}/select-copies` | Public | — | copyIds | 201 new / 200 repeat Choose offered set → selection | 404/409 stale or unsafe | Loans, inventory, events |

### Administrator access and dashboard

| Method and path | Access | Query | Body | Success and use | Common errors | Refresh |
|---|---|---|---|---|---|---|
| `POST /api/v1/admin/auth/login` | Public | — | email, password | 200 Sign in → session | 400/401/429/503 | Profile |
| `GET /api/v1/admin/me` | Admin | — | — | 200 Verify session → profile | 400/401 | Session |
| `POST /api/v1/admin/auth/logout` | Admin | — | — | 204 Revoke session → empty | 400/401 | Clear private state |
| `GET /api/v1/admin/dashboard` | Admin | — | — | 200 Read counts → snapshot | 400/401/503 | Dashboard |

### Administrator inventory

| Method and path | Access | Query | Body | Success and use | Common errors | Refresh |
|---|---|---|---|---|---|---|
| `POST /api/v1/books` | Admin | — | title, author, isbn? | 201 Create title → metadata | 400 fields | Catalogue, dashboard |
| `PATCH /api/v1/books/{bookId}` | Admin | — | metadata patch | 200 Edit title → metadata | 400/404 | Book, catalogue, copies, hierarchy, loans |
| `PATCH /api/v1/copies/{copyId}` | Admin | — | sectionId | 200 Move item → copy with archive fields | 404/409 evidence or capacity | Inventory, both sections, previews |
| `POST /api/v1/copies/{copyId}/archive` | Admin | — | reason | 200 Archive → archived copy | 404/409 state or evidence | Evict copy, inventory, preview |
| `POST /api/v1/bookcases` | Admin | — | name, location? | 201 Create case → metadata | 400 fields | Hierarchy, dashboard |
| `PATCH /api/v1/bookcases/{bookcaseId}` | Admin | — | case patch | 200 Edit case → metadata | 400/404 | Hierarchy, copies |
| `POST /api/v1/bookcases/{bookcaseId}/shelves` | Admin | — | shelfNumber | 201 Add shelf → shelf and two sections | 404/409 number | Hierarchy, dashboard |
| `PATCH /api/v1/shelves/{shelfId}` | Admin | — | shelfNumber | 200 Renumber → shelf and sections | 404/409 number or structure | Hierarchy, copies |
| `DELETE /api/v1/bookcases/{bookcaseId}` | Admin | — | — | 204 Delete empty case → empty | 404/409 nonempty | Evict case, hierarchy |
| `DELETE /api/v1/shelves/{shelfId}` | Admin | — | — | 204 Delete pristine shelf → empty | 404/409 history or structure | Evict shelf and sections, hierarchy |
| `PATCH /api/v1/sections/{sectionId}` | Admin | — | hold or capacity | 200 Hold or set capacity → section | 404/409 active or unsafe | Section, preview, dashboard |

### Administrator devices

| Method and path | Access | Query | Body | Success and use | Common errors | Refresh |
|---|---|---|---|---|---|---|
| `GET /api/v1/admin/devices` | Admin | `sectionId, type, lifecycle, limit, cursor` | — | 200 List assignments → device page | 400 filters | Device list |
| `POST /api/v1/admin/devices` | Admin | — | device fields | 201 Register logical ID → device | 404/409 slot or capacity | Devices, section, preview |
| `PATCH /api/v1/admin/devices/{deviceId}` | Admin | — | device patch | 200 Correct assignment → device | 404/409 used or provisioned | Devices, both sections, previews |
| `DELETE /api/v1/admin/devices/{deviceId}` | Admin | — | — | 204 Retire → empty | 404/409 active work | Devices, section, preview |
| `POST /api/v1/admin/sections/{sectionId}/led` | Admin | — | state, durationMs | 202 Request maintenance pulse → receipt | 404/409 LED | Devices, section |

### Administrator registration and recovery

| Method and path | Access | Query | Body | Success and use | Common errors | Refresh |
|---|---|---|---|---|---|---|
| `GET /api/v1/admin/registrations/{registrationId}` | Admin | — | — | 200 Resume → session detail | 400/404 | Registration |
| `POST /api/v1/admin/sections/{sectionId}/registrations` | Admin | — | book + confirmation | 201 Start → session detail | 404/409 active or unsafe | Registration, catalogue, section |
| `POST /api/v1/admin/registrations/{registrationId}/complete` | Admin | — | action | 200 / 202 Advance → session detail | 404/409 state or evidence | Registration, inventory, preview |
| `POST /api/v1/admin/registrations/{registrationId}/cancel` | Admin | — | reason | 200 Cancel → failed session | 404/409 state | Registration, inventory, preview |
| `POST /api/v1/admin/borrowings/{borrowingId}/cancel` | Admin | — | cancellation proof | 200 Correct loan → cancellation receipt | 404/409 evidence | Loans, inventory, preview |
| `GET /api/v1/admin/weight-events` | Admin | `resolutionStatus, sectionId, from, to, limit, cursor` | — | 200 Find detections → summary page | 400 filters | Event list |
| `GET /api/v1/admin/weight-events/{weightEventId}` | Admin | — | — | 200 Inspect evidence → event detail | 400/404 | Event |
| `POST /api/v1/admin/weight-events/{weightEventId}/resolve` | Admin | — | event action | 200 Decide → selection or event summary | 404/409 changed evidence | Events, inventory, loans, preview |
| `GET /api/v1/admin/sections/{sectionId}/reconciliation` | Admin | `inventoryLimit, inventoryCursor` | — | 200 Inspect hold → preview with page | 400/404/409 stale cursor | Preview |
| `POST /api/v1/admin/sections/{sectionId}/reconciliation` | Admin | — | review or final proof | 200 Review or verify → receipt | 404/409 blockers or snapshot | Preview, inventory, events |

### Public stream

| Method and path | Access | Query | Body | Success and use | Common errors | Refresh |
|---|---|---|---|---|---|---|
| `GET /api/v1/events` | Public | — | — | 200 Subscribe → event stream | 400/403/405/429/503 | Active snapshots |

## Recommended API client

The following browser JavaScript is illustrative. It uses native fetch. The optional `VITE_API_BASE_URL` is a proposed frontend build setting containing the full approved versioned base, without a query or fragment. The default works through same-origin routing. Use separate modules for the Vite config and browser code.

```js
const base = (import.meta.env?.VITE_API_BASE_URL || "/api/v1").replace(/\/+$/, "");

async function api(path, { method = "GET", token, body, signal } = {}) {
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = "Bearer " + token;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(base + path, {
    method, headers, signal, cache: "no-store",
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const status = response.status;
  if (status === 204) return { status, data: null };
  const header = response.headers.get("Retry-After");
  const seconds = /^[0-9]+$/.test(header ?? "") ? Number(header) : NaN;
  const retryAfterSeconds = Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null;
  const raw = await response.text();
  let data;
  try { data = JSON.parse(raw); }
  catch { throw Object.assign(new Error("Unexpected response"), { status, retryAfterSeconds }); }
  if (!response.ok) {
    const { code, requestId, details } = data?.error ?? {};
    throw Object.assign(new Error("Request failed"), { status, code, requestId, details, retryAfterSeconds });
  }
  return { status, data };
}

function loadCatalogue(term, setView) {
  const controller = new AbortController();
  const { signal } = controller;
  setView({ loading: true });
  api("/books?" + new URLSearchParams({ q: term, limit: "20" }), { signal })
    .then(({ data }) => {
      if (!signal.aborted) setView({ loading: false, data });
    })
    .catch(error => {
      if (!signal.aborted) setView({
        loading: false, stale: true, requestId: error.requestId,
        error: error.status ? "Catalogue unavailable" : "Check the connection and origin"
      });
    });
  return () => controller.abort();
}
```

In React, return the cleanup from `useEffect(() => loadCatalogue(term, setView), [term])` when `setView` is a stable state setter. Cancel superseded reads. Fetch rejection may indicate network or origin failure. Aborting a write cannot undo a server commit. The helper performs no automatic retries.

Examples assume real resources from earlier responses and a current administrator token where required. Synthetic IDs illustrate shapes only. Replace them with verified selections. A client must never submit placeholder evidence.

## Administrator sessions

Use the [administrator authentication contract](API_CONTRACT.md#administrator-authentication). Login takes exactly two strings, `email` and `password`. Preserve the password exactly. Use form input from a provisioned administrator. Only an authorized operator can create accounts, reset passwords or deactivate them using the [operator CLI](../software/backend/README.md#administrator-operator-commands).

```mermaid
sequenceDiagram
    participant UI as React
    participant API as Backend
    UI->>API: POST /api/v1/admin/auth/login
    alt Credentials valid
        API-->>UI: 200 opaque token, expiry and admin
        UI->>API: GET /api/v1/admin/me with Bearer token
        API-->>UI: 200 active profile
        UI->>API: Protected request with Bearer token
        alt Session remains valid
            API-->>UI: Route result
            UI->>API: POST /api/v1/admin/auth/logout
            API-->>UI: 204 current session revoked
        else Expired or revoked
            API-->>UI: 401 ADMIN_AUTH_REQUIRED
        end
    else Invalid credentials
        API-->>UI: 401 INVALID_CREDENTIALS
    end
```

Use one shared instance. The UI supplies synchronous callbacks to clear administrator views and caches, show safe errors and display a separate notice about an earlier revocation. Keep public data and the public SSE subscription active. Each new sign-in replaces the previous local session.

```js
let generation = 0, token = null, session = null;
let reads = new AbortController();

function resetPrivate() {
  const outgoing = token, oldReads = reads;
  const id = ++generation;
  token = session = null;
  reads = new AbortController();
  clearPrivateState();
  oldReads.abort();
  return { id, outgoing };
}

async function revoke(outgoing, id) {
  if (!outgoing) return;
  try {
    const { status } = await api("/admin/auth/logout", { method: "POST", token: outgoing });
    if (status === 204) return;
  } catch { /* No confirmation. */ }
  notifyRevocationUncertain(id);
}

function signOut() {
  const { id, outgoing } = resetPrivate();
  return revoke(outgoing, id);
}

function protectedError(id, error) {
  if (id !== generation) return;
  if (error.status === 401 && error.code === "ADMIN_AUTH_REQUIRED") resetPrivate();
  showSafeError(error);
}

async function signIn(email, password) {
  const { id, outgoing } = resetPrivate();
  void revoke(outgoing, id);
  let data;
  try {
    ({ data } = await api("/admin/auth/login", { method: "POST", body: { email, password } }));
  } catch (error) {
    if (id === generation) showSafeError(error); // Includes INVALID_CREDENTIALS
    return;
  }
  if (id !== generation) return revoke(data.accessToken, id);
  token = data.accessToken; // Pending verification, only for /me and logout
  try {
    const { data: profile } = await api("/admin/me", { token, signal: reads.signal });
    if (id === generation) session = { profile, expiresAt: data.expiresAt };
  } catch (error) {
    if (id !== generation) return;
    void signOut();
    showSafeError(error);
  }
}

async function privateRequest(path, apply, { method = "GET", body } = {}) {
  if (!session) return;
  const id = generation;
  const signal = method === "GET" ? reads.signal : undefined;
  let result;
  try { result = await api(path, { method, token, body, signal }); }
  catch (error) { return protectedError(id, error); }
  if (id === generation) apply(result); // Commit synchronously
}
```

Login returns `accessToken`, `tokenType: "Bearer"`, `expiresIn: 3600`, UTC `expiresAt` and `admin` with `adminId`, `email`, `isActive`. The profile returns those three fields directly. Send exactly one `Authorization: Bearer <accessToken>` header. The token is opaque. There is no JWT decoding, refresh token or HTTP account-management flow.

Expiry is absolute at 60 minutes. Login permits independent sessions. Logout revokes the current one. Reset or deactivation revokes account sessions. Only for the current generation, on protected 401 `ADMIN_AUTH_REQUIRED` discard private state, stop private requests and ask for login again. Verify current state before resuming a write. Public login 401 `INVALID_CREDENTIALS` means credentials failed. A stream-origin 403 calls for an origin check. It says nothing about the administrator password.

**Recommended handling.** Prefer memory for the session and accept reauthentication after reload. Browser storage persists across some navigations but exposes tokens to page scripts. Storage policy remains a team decision. Never log tokens or credentials or put them in URLs or EventSource. Map errors to safe messages. Use the verified session for protected operations and repeat the generation check after any additional asynchronous work.

Local sign-out completes immediately. Only HTTP 204 confirms revocation of the captured token. An uncertain outcome warrants a separate notice for that operation, never a change to the current session. Aborting a browser request cannot guarantee server cancellation or rollback. A lost or obsolete login response may leave a server session active. The example attempts to revoke a superseded token when available. Without the token the client cannot revoke that session directly.

## Public catalogue and inventory

Start with [catalogue examples](API_CONTRACT.md#public-catalog-and-inventory-responses). Search for a title, inspect availability, fetch that book’s copies and choose a specific `available` copy. Read its location and section before enabling Locate. Keep these projections separate.

| Read | Fields to use |
|---|---|
| Book detail | `bookId, title, author, isbn`. ISBN may be null. |
| Catalogue item | Book detail plus `availability.availableCopies`, `availability.activeCopies` and `copies[]` with `copyId, sectionId, status`. Count available items separately from all active copies. |
| Copy item or detail | `copyId, bookId, sectionId, registeredWeight, status`, `book` with title, author and ISBN, `archive` with null `archivedAt, archivedByAdminId, reason`, and `section` with `bookcaseId, bookcaseName, shelfNumber, side, currentWeightGrams, weightMeasuredAt`. |
| Bookcase | `bookcaseId, name, shelves[]`. A shelf has `shelfId, shelfNumber, sections[]`. Each section has `sectionId, position, side, currentWeightGrams, weightMeasuredAt, copies[]`. Copy summaries carry `copyId, bookId, title, status`. |
| Section detail | Section summary plus `bookcase` with `bookcaseId, name`, `shelf` with `shelfId, shelfNumber` and `devices.weightSensor` and `devices.led`. Configured sections also expose `capacity`. |
| Location | `copyId, book, sectionId, status, lastVerifiedAt`. The book includes its UUID. `lastVerifiedAt` is null. Resolve the section for the shelf label. |

The assignment can remain while a copy is out. A section measurement cannot prove that a particular item is present. Show null measurements as unknown and display `weightMeasuredAt` next to grams. Device summaries are nullable and contain recorded `status`, `lastSeenAt` and computed `effectiveStatus`. No contact or contact older than 30 seconds yields offline. Use effective status for connectivity.

Public copy reads exclude archived items. Archived detail and location return 404. The accepted `status=archived` list filter produces an empty page. Books with no active copies can still exist and historical loans remain visible.

## Pagination and search

Standard pages return `{items, nextCursor}`. Start without a cursor, stop on null and pass the opaque value through URLSearchParams. Default `limit` is 20, valid integers are 1–100. Keep the same collection, parent and filters. Changing page size is possible. Restart at page one on filter changes, invalid cursors or relevant mutations. A parent page size does not cap nested summaries.

```js
async function searchPage(q, cursor, signal) {
  const params = new URLSearchParams({ q: q.trim(), limit: "20" });
  if (cursor != null) params.set("cursor", cursor);
  return (await api("/books?" + params, { signal })).data;
}
```

- `q` is trimmed, literal case-insensitive substring search across title, author and ISBN. Blank lists all. NUL is rejected. The proposed 256-character restriction is not enforced. Keep search text consistent across pages.
- Combine `bookId`, `sectionId` and `status` on `/copies`. Active statuses are `available`, `awaiting_borrower_name` and `borrowed`. Parent-specific copy lists accept only pagination.
- Borrowing history uses `copyId` and removal time. Administrator events use `resolutionStatus`, `sectionId` and detection time. `from` is inclusive and `to` exclusive. Use increasing UTC timestamps with seconds, optional 1–3 fractional digits and trailing Z. History is newest removal first. Event pages use ascending event UUID.
- Device filters are listed under [device administration](#device-administration). Reconciliation has its own `inventoryLimit` and `inventoryCursor` with a maximum of 32.

## Locate and LED feedback

Choose an available physical copy with a non-retired effectively online LED. Omit the request body entirely.

```js
async function locate(copyId) {
  return (await api("/copies/" + copyId + "/locate", { method: "POST" })).data;
}
```

```mermaid
sequenceDiagram
    participant UI as React
    participant API as Backend
    participant LED as Controller
    UI->>API: POST Locate for copy UUID
    alt Available and eligible
        API-->>UI: 202 commandId and queued receipt
        opt Command remains eligible for delivery
            LED->>API: Poll
            API-->>LED: LED command
            LED->>API: Acknowledge outcome through controller protocol
        end
    else Missing or blocked
        API-->>UI: 404 or 409
    end
```

Show “Locate request accepted” for `{commandId, status: "queued"}`. The receipt cannot prove physical illumination. Equivalent queued legacy pulses may be reused. An eligible same-copy upgraded retry can reuse a queued, accepted or completed command without extending the deadline or creating another delivery opportunity. There is no public command-status lookup or execution event.

The legacy pulse lasts 10 seconds. An upgraded lease starts at 30 seconds from application. A linked removal changes the deadline to resolution plus 120 seconds. Confirmation requests release and an unconfirmed return sets a deadline 10 seconds after resolution. These timers never decide loan state. See the [Locate lifecycle](API_CONTRACT.md#upgraded-locate-led-lifecycle).

On `COPY_UNAVAILABLE` reload the copy. For `LED_NOT_ASSIGNED` or `LED_UNAVAILABLE` refresh the section and offer shelf directions. For `LED_COMMAND_IN_PROGRESS` wait and check again before a deliberate retry.

## Public borrowing and returns

A physical removal supplies weight evidence. Controlled backend processing can create pending loans, offer alternatives or require review. There is no public create-loan or return button that writes physical state.

```mermaid
flowchart TD
    R["Physical removal and controlled processing"] --> D{"Detection"}
    D -->|Unique| P["Pending borrowing per copy"]
    D -->|Ambiguous removal| S["Choose one complete offered set"]
    D -->|No safe choice| A["Review with administrator"]
    S -->|Revalidated| P
    S -->|Conflict| F["Refresh pending and evidence"]
    P -->|Confirm name| B["borrowed"]
    P -->|Verified return first| U["returned_unconfirmed"]
    B -->|Verified return| T["returned"]
    P -->|Unresolved return| A
    B -->|Unresolved return| A
```

Render the [pending page](API_CONTRACT.md#retrieve-pending-removals-after-page-loadreconnect-public) by its `type` discriminator.

- `borrowing` carries `borrowingId, copyId, weightEventId, book, removedAt, confirmedAt, returnedAt, lifecycleStatus`. Offer name confirmation for `awaiting_borrower_name`.
- `weight_event` carries `weightEventId, sectionId, direction, removedAt, resolutionStatus, candidateCombinations`. Each inner array is one indivisible alternative of `{copyId, bookId, title}`. Render radio choices such as “Copy A + Copy B” versus “Copy C”, using IDs to distinguish duplicate titles. Only submit one complete offered set for `awaiting_candidate_selection`. An empty list or unmatched event needs review.

```js
async function selectRemoval(event, offeredGroup) {
  return api("/weight-events/" + event.weightEventId + "/select-copies", {
    method: "POST", body: { copyIds: offeredGroup.map(copy => copy.copyId) }
  });
}

async function confirmLoan(borrowingId, name) {
  return api("/borrowings/" + borrowingId + "/confirm", {
    method: "POST", body: { borrowerName: name.trim() }
  });
}
```

Selection accepts only `copyIds` with 1–24 distinct UUIDs. A fresh 201 returns `weightEventId`, `resolutionStatus: "resolved"`, sorted `copyIds` and `borrowings[]` with `borrowingId, weightEventId, copyId, removedAt, confirmedAt, returnedAt, lifecycleStatus`. A repeat of the same selection returns 200 with original IDs and current lifecycle values. A different set conflicts. On `SELECTION_NOT_OFFERED`, `SELECTION_UNSAFE`, `CANDIDATE_EVIDENCE_CHANGED` or `SELECTION_CONFLICT`, discard the choice and reload. Never combine alternatives or resubmit against a replacement offer without confirmation.

Confirm **each** pending loan with exactly `{"borrowerName":"Alex Morgan"}`. Trim to 1–120 Unicode code points with visible content. Reject controls, malformed Unicode, bidi controls and line or paragraph separators. The 200 response contains `borrowingId, copyId, borrowerName, removedAt, confirmedAt, returnedAt, lifecycleStatus`. A still-confirmed loan accepts the same trimmed name. A different name yields `BORROWER_NAME_CONFLICT`. On `CONFIRMATION_DEFERRED` wait for evidence review. On `BORROWING_NOT_CONFIRMABLE` reload the loan because return or cancellation may already have won.

Detail and history entries include `weightEventId` for the removal and `book` metadata alongside the confirmation fields. Names and times can be null. A verified return restores availability, preserving the prior name if confirmed. A cancelled record represents an administrative correction. Display public borrower names only where needed. Reconnect recovers pending removals through REST. Unresolved returns require administrator review.

## Administrator dashboard

Use `GET /api/v1/admin/dashboard` with a session and no query or body. The response is a single snapshot. This synthetic zero-count example shows the complete field layout.

```json
{
  "observedAt":"2026-12-11T12:00:00.000Z",
  "inventory":{"books":0,"copies":0,"available":0,"awaitingBorrowerName":0,"borrowed":0,"archived":0},
  "hierarchy":{"bookcases":0,"shelves":0,"sections":0,"requiringReconciliation":0},
  "devices":{"active":0,"retired":0,"online":0,"offline":0,"error":0},
  "borrowings":{"pending":0,"confirmedOpen":0},
  "weightEvents":{"unresolved":0},
  "registrations":{"active":0,"failed":0},
  "readings":{"queued":0,"reviewRequired":0}
}
```

Display the observation time with the counts. Health totals cover active assignments and retirement is separate. Use counts as links to relevant workflows where available. The response provides no registration list, time series or personal details. Refresh on entry, relevant events and administrator writes. Provide manual refresh for operational changes that have no stream notification.

## Inventory and hierarchy management

All writes here need an administrator token. Use JSON with only the fields below. Metadata PATCH accepts a nonempty subset of supported fields. Omit unchanged properties and use null to clear nullable metadata. Trim text and reject controls, malformed Unicode, bidi controls and line or paragraph separators. Limits count Unicode code points.

| Task | Request body example | Success and conflicts |
|---|---|---|
| Create or edit book | `{"title":"Orbit","author":"A. Lee","isbn":null}` | Create requires title 1–300 and author 1–200. ISBN optional, null or 1–32. 201 create or 200 edit returns metadata with bookId. |
| Create or edit bookcase | `{"name":"East","location":"Room 2"}` | Name required on create, 1–120. Location optional, null or 1–240. 201 or 200 returns bookcaseId, name and location. Public hierarchy omits location. |
| Add or renumber shelf | `{"shelfNumber":2}` | Plain JSON integer 1–2147483647, unique per case. 201 creates left position 1 and right position 2. 200 renumbers the same shelf. Both return shelf and sections. Handle `SHELF_NUMBER_CONFLICT` and `SHELF_STRUCTURE_INVALID`. |
| Correct copy assignment | `{"sectionId":"44444444-4444-4444-8444-444444444444"}` | Use an existing eligible destination with room. 200 returns the available copy and null archive fields. |
| Archive a copy | `{"reason":"Removed from circulation"}` | Reason 1–240 trimmed characters. 200 returns archived metadata. The same reason can be replayed. A changed reason conflicts. |

Copy writes return `copyId, bookId, sectionId, registeredWeight, status, archivedAt, archivedByAdminId, archiveReason`. Weight is a decimal string. Effective edits need an available item without an open loan, active registration or blocking section evidence. Handle `COPY_CORRECTION_CONFLICT` and `SECTION_EVIDENCE_PENDING` by refreshing and resolving blockers. Effective changes hold affected sections. Confirm physical placement separately and reconcile.

Recommend showing current and proposed assignments and requiring confirmation before moves, archival or deletion. DELETE has no body. A bookcase must be empty. A shelf must be pristine, structurally valid and free of dependencies or historical use. Successful 204 removes the eligible case or shelf and its two sections as applicable. On `BOOKCASE_NOT_EMPTY`, `SHELF_NOT_EMPTY` or `SHELF_NOT_PRISTINE` preserve the view and explain the blocker. Archiving retains copy history. Retirement keeps a device record. Neither deletes the physical object.

## Device administration

Use [logical device management](API_CONTRACT.md#administrator-device-listing-and-logical-registration) with a session. Filter by `sectionId`, `type` (`weight_sensor` or `led`) and `lifecycle` (`active` by default, `retired` or `all`). Each item identifies `deviceId, sectionId, type, hardwareAddress, sensorId, status, lastSeenAt, retiredAt, effectiveStatus`. Retired devices are effectively offline.

For an existing section on a valid two-section shelf, configure sensor capacity first. The following example registers a sensor.

```json
{"sectionId":"44444444-4444-4444-8444-444444444444","type":"weight_sensor","hardwareAddress":"lab-board-1","sensorId":"scale-1"}
```

Use a non-secret trimmed address of 1–128 code points. A sensor ID has 1–128 ASCII characters, starts alphanumeric and then allows alphanumerics, dot, underscore, colon and hyphen. LEDs omit `sensorId` or send null. A 201 provides the logical UUID and assignment. Each section has one active slot per type. Handle `DEVICE_ASSIGNMENT_CONFLICT`, `SECTION_REGISTRATION_ACTIVE` and `SECTION_CAPACITY_CONFIGURATION_REQUIRED` before retrying.

An authorized operator separately provisions controller scope and credentials and enables qualified LED capabilities. Hardware staff install the board. React never generates or holds controller credentials.

- PATCH one or more of `sectionId, hardwareAddress, sensorId`. Type is fixed. An active unchanged request can return 200. Effective corrections require an unused, unprovisioned device recorded offline without contact, readings, commands or commissioning history. Check both shelves, active registrations, destination slot and sensor capacity. `DEVICE_RETIRED`, `DEVICE_NOT_PRISTINE` and `DEVICE_PROVISIONED` block changes. Unknown provisioning can yield 503.
- DELETE retires the device. A repeat can return 204. Active registration or outstanding LED activity can block retirement. Sensor registration, relocation or retirement can require section reconciliation. Retirement cannot physically disconnect a board or extinguish a lamp.
- Maintenance uses exactly `{"state":"on","durationMs":10000}`. A 202 receipt has `commandId, status`. This exclusive 10-second pulse can conflict with Locate. A queued equivalent can be reused. Confirm actual illumination separately.

## Physical registration

Use the [registration writes](API_CONTRACT.md#physical-copy-registration-writes) as a guided sequence. Select a destination with room and an effectively online configured sensor. Verify the recorded physical set before starting. Use existing metadata or create it in the start request. Never send registered weight.

```mermaid
sequenceDiagram
    participant A as Administrator in React
    participant B as Backend
    participant S as Sensor or simulator
    A->>B: Start after physical confirmation
    B-->>A: 201 awaiting_baseline
    S->>B: Stable before reading
    A->>B: Complete with capture_before
    B-->>A: 200 awaiting_book
    A->>A: Place one intended book
    A->>B: Complete with placed
    B-->>A: 202 awaiting_stable_reading
    S->>B: Fresh stable after reading
    A->>B: Complete with finalize
    alt Verified and within capacity
        B-->>A: 200 completed with copyId
    else Unsafe evidence
        B-->>A: 409 conflict
        A->>B: Cancel interrupted session
        B-->>A: 200 failed and section held
    end
```

The sensor supplies readings independently. The following requests belong to separate UI steps. The UUIDs must come from an existing section, selected book and start response.

```js
function startRegistration(sectionId, bookId, token) {
  return api("/admin/sections/" + sectionId + "/registrations", {
    method: "POST", token, body: { bookId, physicalInventoryConfirmed: true }
  });
}

function advanceRegistration(id, action, token) {
  return api("/admin/registrations/" + id + "/complete", {
    method: "POST", token, body: { action }
  });
}
```

For new metadata replace `bookId` with `title, author` and optional nullable `isbn` alongside `physicalInventoryConfirmed: true`. Show confirmation before calling start. Store `registrationId` immediately. `REGISTRATION_ACTIVE` provides `error.details.registrationId` for resuming by GET. Any currently authorized administrator can resume.

| Step | Exact body or requirement | Interpret the response |
|---|---|---|
| Before | `{"action":"capture_before"}` | 200 moves to `awaiting_book`. Pristine commissioning starts before any readings and needs tared zero. Commissioned inventory must agree with the baseline within noise. |
| Placement | `{"action":"placed"}` after physically placing the book | 202 establishes a server boundary. The copy has not yet been created. |
| Final | `{"action":"finalize"}` | 200 `completed` supplies the copy ID after a verified gain above noise and capacity checks. |
| Cancel | POST to the cancel route with `{"reason":"sensor_failure"}` | 200 `failed` retains evidence and places a hold. Other allowed reasons are `abandoned`, `incorrect_placement` and `expired` after expiry. |

GET and successful writes return `registrationId, sectionId, bookId, copyId, state, beforeReadingId, afterReadingId, beforeWeightGrams, afterWeightGrams, createdAt, completionRequestedAt, completedAt, failedAt`. Evidence and transition fields can be null. Weight snapshots are exact strings. Actions are inputs, never persisted states.

Before and after observations must be fresh within 120 seconds, measured and received after start. The latest stable after sample must follow the placement boundary on both clocks. The window is bounded to 512 observations. On `REGISTRATION_EVIDENCE_PENDING` wait for a new stable reading before repeating the action. Successful transition replays can return current detail with the original action status. Always render the returned state.

Expiry at 15 minutes blocks progress without releasing the section. Cancel explicitly. On sensor failure or unsafe evidence, remove any unregistered item, cancel, restore recorded inventory and reconcile with fresh evidence before restarting. This applies even to the first baseline. An online heartbeat cannot undo the verification cutoff. For insufficient capacity restore safe load and review reservations before a new attempt.

## Section capacity

Show reserved, remaining, measured and configured grams separately. Available, awaiting-name and borrowed copies all reserve registered mass. Archiving releases the reservation. A low current measurement while books are on loan does not create extra space. There is no universal book-count maximum.

Use the protected section PATCH with only `{"maxWeightGrams":3000.125}`. Accept a positive plain JSON number up to 999999999.999 with at most nine integer digits and three fractional digits. Reject strings, exponents, signs, zero and extra precision. Validate input text before converting to a number. The same route accepts a separate hold request.

The 200 section result adds `capacity`. Configured section detail and every reconciliation preview expose capacity. Render `maxWeightGrams, effectiveMaxWeightGrams, reservedWeightGrams, remainingWeightGrams, currentMeasuredWeightGrams` as decimal strings or null alongside `weightMeasuredAt` and `source` (`configured`, `legacy_fallback` or `unconfigured`). The default legacy fallback is 20,000 g. It cannot certify hardware capacity.

A commissioned reduction requires a stable queued or processed observation from the current online sensor. Both timestamps must be within 120 seconds and strictly after the verification cutoff. After sensor fault or overload obtain fresh trustworthy evidence. An effective commissioned change holds the section and requires another fresh observation for recovery. An identical request leaves the boundary unchanged.

Show the proposed value and blocking mass when supplied for `SECTION_CAPACITY_BELOW_RESERVED_WEIGHT` or `SECTION_CAPACITY_BELOW_MEASURED_WEIGHT`. For `SECTION_CAPACITY_MEASUREMENT_UNVERIFIED` request fresh evidence. Finish or cancel an active registration before changing capacity. A registration or move can fail with `SECTION_WEIGHT_CAPACITY_EXCEEDED`. Display the returned `sectionId, maxWeightGrams, reservedGrams, attemptedAdditionalGrams, projectedReservedGrams` where available.

## Weight event resolution

Load the protected event list. Filter `resolutionStatus` by `awaiting_candidate_selection`, `unmatched`, `awaiting_admin_resolution`, `resolved` or `dismissed`. Combine with section and detection time filters. Each summary has `weightEventId, sectionId, direction, resolutionStatus, previousWeightGrams, currentWeightGrams, deltaWeightGrams, detectedAt, resolvedAt`. Display signed decimal strings and nullable resolution time.

Open detail before acting. Show `reading` using the [reading fields](#section-reconciliation), `baseline` with `baselineReadingId, baselineWeightGrams, baselineVerifiedAt, requiresReconciliation`, `confirmedCopyIds`, `candidateCombinations` and the latest 20 `resolutionHistory` entries at most (`action, createdAt, reason`). The baseline is current. Candidate entries contain `copyId, bookId, title` and may include `originalSectionId`.

POST exactly one of these alternatives to the event's protected `/resolve` path. Each example assumes a corresponding event, valid persisted evidence and an explicit operator decision. The sample empty inventory is valid only for a physically verified empty set.

| Decision | Example JSON body | 200 result |
|---|---|---|
| Offered removal | `{"action":"select_removal","copyIds":["11111111-1111-4111-8111-111111111111"]}` | Audited selection, same projection as public selection. |
| Verified original-section return | `{"action":"select_return","copyIds":["11111111-1111-4111-8111-111111111111"],"physicalReturnConfirmed":true}` | Resolved selection with closed loans and return times. |
| Restore physical set | `{"action":"confirm_restored_inventory","readingId":"22222222-2222-4222-8222-222222222222","presentCopyIds":[],"physicalInventoryConfirmed":true}` | Dismissed event summary, hold retained. |
| Invalid detection | `{"action":"dismiss","reason":"invalid_detection"}` | Dismissed event summary, hold retained. |

For selection use 1–24 distinct IDs from one complete offered group. Only removal selection is public through the separate `/select-copies` operation. Return selection needs a complete ambiguous offer with persisted weights, the original section for every item and physical confirmation. A changed offer, conflicting later evidence or more than 64 later observations can prevent selection. Never substitute equal-weight items.

Restoration requires consistent unresolved evidence without committed associations, a current trustworthy reading measured and received after detection and verification of the full physical set. Explicit IDs (0–32) or the [digest fields](#section-reconciliation) support unmatched detections and returns awaiting admin resolution. Digest mode also supports eligible unresolved removals including those awaiting candidate selection. Other unresolved events block restoration. For a wrong-section return, remove the misplaced item, restore and reconcile the detecting section, then return it normally at the original section.

Dismiss only a genuinely invalid detection without confirmed associations or loans. Neither dismissal path closes a legitimate loan or sets a baseline. Obtain fresh evidence and reconcile. On `WEIGHT_EVENT_RESOLUTION_CONFLICT` reload detail and inventory and ask for a new decision. An identical committed decision may be replayed. Keep the original proof. See [advanced decisions](API_CONTRACT.md#advanced-administrator-weight-event-decisions).

## Borrowing cancellation

Use [borrowing cancellation](API_CONTRACT.md#administrator-borrowing-cancellation) only for an erroneous `awaiting_borrower_name` or `borrowed` loan. A legitimate item brought back uses ordinary physical return processing.

1. Check the original resolution and assignment. Explicitly set the [section hold](#section-reconciliation) even if already held. This can establish the timed manual boundary for an open loan. Repeating an established hold preserves its time.
2. Restore the target and verify its identity. Obtain a fresh stable queued observation from the current online sensor within 120 seconds, measured and received after the hold, removal and applicable confirmation. Resolve other open detections and registrations first.
3. Read the reconciliation preview. A weight mismatch may be expected because the open loan excludes the target from normal present inventory. Verify the complete physical set **including the target**. The server independently checks its hypothetical mass and exact identities.
4. Submit the following shape for an example where only the target is present. Use the actual reading and 1–32 distinct present UUIDs or replace `presentCopyIds` with the three digest fields and a positive count including the target.

```json
{"reason":"incorrect_borrowing","readingId":"22222222-2222-4222-8222-222222222222","presentCopyIds":["11111111-1111-4111-8111-111111111111"],"physicalInventoryConfirmed":true}
```

The audited 200 receipt includes `borrowingId, copyId, sectionId, removalEventId, removedAt, confirmedAt, cancelledAt, cancelledByAdminId, cancellationReason, readingId`, `lifecycleStatus: "cancelled"`, `copyStatus: "available"`, null `returnedAt` and `returnEventId`, `requiresReconciliation: true` and sorted present IDs or count and digest. The original borrowing history and any name survive. No return, reading consumption, baseline advance or SSE results from cancellation.

A retry with identical committed evidence can return the stored receipt. For restoration and cancellation preserve reading, confirmation mode and original set. Digest replay also needs the original count, digest and inventory snapshot token, which the cancellation receipt omits. Legacy explicit lists remain comparable. Incomplete legacy digest evidence conflicts. On `BORROWING_CANCELLATION_CONFLICT` refresh and check the physical evidence. After success obtain another reading measured and received strictly after cancellation and reconcile.

## Section reconciliation

Set the hold using protected section PATCH with only `{"requiresReconciliation":true}`. An active registration can block it. The returned section identifies `sectionId, shelfId, position, side, requiresReconciliation`. Public section detail omits the hold flag. Use the protected preview for verification. The hold cannot be cleared with PATCH false.

```mermaid
flowchart TD
    H["Establish hold"] --> P["GET reconciliation preview"]
    P --> D{"Historical batch offered?"}
    D -->|Yes| R["Review exact offered readings and POST review_history"]
    R --> N["Obtain newer stable evidence"]
    N --> P
    D -->|No| E{"Eligible with final token?"}
    E -->|No| B["Address listed blockers"]
    B --> P
    E -->|Yes| V["Verify every inventory page and physical ID"]
    V --> F["POST exact confirmation with final token"]
    F -->|Changed or blocked| P
    F -->|200| C["Refresh baseline, inventory and dashboard"]
```

The GET and POST share `/admin/sections/{sectionId}/reconciliation` under the versioned base. GET omits a body. POST omits query parameters. Review and final confirmation use different tokens.

### Read the preview

| Fields | Screen behavior |
|---|---|
| `sectionId, requiresReconciliation, capacity` | Confirm location, hold and load limits. |
| `sensor` and `baseline` | Nullable. Sensor has `deviceId, sensorId, status` with effective status. Baseline has `readingId, weightGrams, verifiedAt`. |
| `reading`, `readingsToReview[]` | Nullable candidate and review list. Each observation contains `readingId, sectionId, deviceId, sensorId, sequence, weightGrams, stable, processingStatus, measuredAt, receivedAt`. Sequence and grams are strings. |
| `weightEvents[]` | `weightEventId, readingId, direction, resolutionStatus, detectedAt, resolvedAt`. Open the protected event detail for a decision. |
| `expectedWeightGrams, differenceGrams` | Nullable exact strings. Difference is measured minus expected. |
| `eligible, blockingReasons, snapshotToken` | Disable final submission when ineligible. Its token is then null. |
| `assignedCopyCount, expectedPresentCopyCount, inventoryConfirmationMode, inventorySnapshotToken` | Identify the full checklist and its version. Mode is `ids` or `digest`. |
| `inventoryPage` | `items` with `copyId, status, registeredWeight, openBorrowingId` and nullable `nextCursor` on the page. |
| Small inventories | `presentCopies[]` has `copyId, registeredWeight`. `openBorrowings[]` has `copyId, borrowingId, lifecycleStatus`. Above 32 assigned copies these lists are omitted. |

GET accepts `inventoryLimit` (1–32, default 32) and `inventoryCursor`. Start without a cursor and pass the previous `inventoryPage.nextCursor` until null. Require the same inventory snapshot across pages. Start over if it changes. Independently check all physical identities against the entire list. An eligible preview alone is insufficient.

- For `SECTION_NOT_ON_HOLD`, `ACTIVE_REGISTRATION` or `UNRESOLVED_WEIGHT_EVENT`, address that workflow first. `SENSOR_UNAVAILABLE`, `STABLE_READING_UNAVAILABLE` and `UNSAFE_READING_EVIDENCE` require sensor or evidence recovery.
- `WEIGHT_POLICY_UNAVAILABLE`, `SECTION_WEIGHT_CAPACITY_EXCEEDED` and `WEIGHT_MISMATCH` call for configuration or physical checks. Never edit client totals to force a match.
- `EVIDENCE_LIMIT_EXCEEDED` concerns more than 32 reviewed readings or more than 32 event records. Open loans are collected across all inventory pages without an independent count cap here. `INCONSISTENT_INVENTORY` is a separate consistency failure involving assignments, weights or loan states.

### Review history

When offered, display `historicalReview.readings` and obtain explicit review of all 1–32 offered IDs. POST only the following fields using the **nested** token. This example assumes a batch containing exactly one offered observation.

```json
{"operation":"review_history","snapshotToken":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","reviewedReadingIds":["33333333-3333-4333-8333-333333333333"]}
```

The 200 receipt returns `operation, sectionId, requiresReconciliation: true, reviewedReadingIds, reviewedAt, remainingPendingReadings`. Reviewed rows become ignored and retain their measurements. The hold and baseline remain. Refetch after each batch or uncertain result. Processed, protected and event-linked evidence cannot be removed through this operation. Escalate unresolved overflow.

### Confirm the physical inventory

Require the latest stable queued reading from the current configured online sensor within 120 seconds. Measurement and receipt must follow applicable verification, hold, failure, event, cancellation and last review boundaries. The measured total must agree with the available set within tolerance. Review every listed observation and event.

Use the **top-level** `snapshotToken` from the current eligible preview. For explicit mode POST exactly this shape, shown for an independently verified empty section with no other readings to review. Both ID arrays allow 0–32 distinct UUIDs.

```json
{"readingId":"22222222-2222-4222-8222-222222222222","presentCopyIds":[],"reviewedReadingIds":[],"physicalInventoryConfirmed":true,"snapshotToken":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}
```

For digest mode replace only `presentCopyIds` with `inventorySnapshotToken, presentCopyCount, presentCopyDigest`. Keep the final token and reviewed IDs for reconciliation. Restoration and cancellation use their own bodies. Never compute the server's tokens. Compute only the present-set digest from actual independently verified UUIDs. Use distinct lowercase IDs in ascending order joined by LF without a trailing LF, SHA-256 over UTF-8 and lowercase hexadecimal.

```js
// Requires Web Crypto in a secure context and previously validated physical UUIDs.
async function digestFields(verifiedIds, inventorySnapshotToken) {
  const ids = verifiedIds.map(id => id.toLowerCase()).sort();
  if (new Set(ids).size !== ids.length) throw new Error("Duplicate copy");
  const input = new TextEncoder().encode(ids.join("\n"));
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  const presentCopyDigest = Array.from(bytes, n => n.toString(16).padStart(2, "0")).join("");
  return { inventorySnapshotToken, presentCopyCount: ids.length, presentCopyDigest };
}
```

Final 200 returns `sectionId, requiresReconciliation: false, baseline, reviewedReadingIds` and either `presentCopyIds` or `presentCopyCount, presentCopyDigest`. The backend verifies the anchor and records an audited baseline. Inventory and loans remain unchanged. No SSE is emitted. Refetch the preview on `RECONCILIATION_BLOCKED`, `RECONCILIATION_SNAPSHOT_CHANGED` or `RECONCILIATION_SELECTION_MISMATCH`. After a lost receipt check whether the hold has already cleared. A repeated successful final request can yield `SECTION_NOT_ON_HOLD`. See the [reconciliation contract](API_CONTRACT.md#administrator-section-reconciliation).

## SSE integration

Open one application-scoped `EventSource` on `GET /api/v1/events` without query or credentials. The public stream uses `text/event-stream`, advertises retry after 3,000 ms and sends keep-alive comments every 15 seconds. The process caps connections at 32 and disconnects slow clients. No durable replay, event IDs or guaranteed delivery exists.

| Implemented named event | Exact JSON fields | Meaning and recommended invalidation |
|---|---|---|
| `borrowing.pending` | `borrowingId, copyId, weightEventId` | One new pending loan. Reload pending, loan, history, inventory and relevant event review. |
| `borrowing.confirmed` | `borrowingId, copyId` | Name confirmed. Refresh pending, detail, history and displayed copy statuses throughout inventory. |
| `copy.returned` | `borrowingId, copyId, sectionId` | Original loan closed. Refresh pending, history, loan, availability, assigned section and hierarchy. |
| `weight-event.resolution-required` | `weightEventId, sectionId, direction, resolutionStatus` | Decision needed. Refresh section measurements and administrator review. Reload pending for removal. A return permits a generic notice. No loan or availability transition is implied. |

Refresh the visible dashboard for all four. Payloads omit borrower names and credentials. Do not subscribe to `inventory.updated`, `registration.completed`, `removal.detected`, `device.status_changed` or `command.status_changed`. None is implemented.

```mermaid
flowchart TD
    A["Attach listeners once"] --> B["Open or reconnect"]
    B --> C["Invalidate active REST snapshots"]
    E["Named event or successful write"] --> K["Deduplicate affected keys"]
    C --> K
    K --> Q{"Request in flight for key?"}
    Q -->|Yes| T["Mark trailing refresh"]
    Q -->|No| R["Fetch current REST state from page one"]
    T --> W["Wait for current request to settle"]
    W --> R
    R -->|Success| S["Render current snapshot"]
    R -->|Failure| F["Mark affected data stale"]
    X["Stream error"] --> F
    X -->|Browser reconnects| B
```

This suggested coordinator accepts application callbacks. `activeKeys` includes pending and visible resources. `keysFor` uses the table above, expanding to affected list and detail keys. `reload` fetches page one for collections and replaces the snapshot only if its filters and session are still current. `setConnected` maintains a separate stale flag while disconnected. `markStale` handles failed reads.

```js
function subscribe({ activeKeys, keysFor, reload, markStale, setConnected }) {
  const events = new EventSource(base + "/events");
  const pending = new Set();
  const running = new Set();
  const lifetime = new AbortController();
  const { signal } = lifetime;

  async function drain(key) {
    if (running.has(key) || signal.aborted) return;
    running.add(key);
    try {
      while (!signal.aborted && pending.delete(key)) {
        try { await reload(key, signal); }
        catch (error) { if (!signal.aborted) markStale(key, error); }
      }
    } finally { running.delete(key); }
  }

  function invalidate(keys) {
    if (signal.aborted) return;
    for (const key of keys) pending.add(key);
    queueMicrotask(() => { for (const key of pending) void drain(key); });
  }

  for (const name of ["borrowing.pending", "borrowing.confirmed",
                      "copy.returned", "weight-event.resolution-required"]) {
    events.addEventListener(name, event => {
      try { invalidate(keysFor(name, JSON.parse(event.data))); }
      catch { invalidate(activeKeys()); }
    });
  }
  events.onopen = () => { setConnected(true); invalidate(activeKeys()); };
  events.onerror = () => setConnected(false);
  return {
    invalidate,
    close() { events.close(); lifetime.abort(); pending.clear(); }
  };
}
```

Mount once, register listeners before the initial snapshot and call `close()` on disposal. Route mutation refreshes through the same coordinator. A key invalidated during a fetch remains pending for a trailing read. Reconcile again on every open even if the UI loaded earlier. EventSource errors may hide HTTP details. Inspect the network response, show disconnected status and provide manual REST recovery if reconnect stops.

## Resource refresh strategy

The following invalidations are frontend recommendations. “Inventory” covers catalogue availability, copy details and filtered lists, location, affected sections and bookcase summaries. “Loans” covers pending, relevant details and history. Restart affected collections at page one. Refresh private resources only with a valid session.

| Successful mutation | Public SSE on a fresh decision | Recommended REST work |
|---|---|---|
| Locate or maintenance pulse | None | Retain receipt, refresh assignment, LED status and device views as needed. |
| Public or admin removal selection | `borrowing.pending` per new loan | Loans, inventory, event list and detail, dashboard and preview. |
| Confirm borrower name | `borrowing.confirmed` | Loans, inventory and dashboard. |
| Administrator return selection | `copy.returned` per closed loan | Loans, inventory, event review, preview and dashboard. |
| Login or logout | None | Verify profile on login. Cancel private reads and clear private caches on logout. |
| Book creation or edit | None | Catalogue, book detail, embedded book projections and dashboard. |
| Bookcase or shelf writes | None | Hierarchy, sections, affected inventory and dashboard. Evict deleted details. |
| Move or archive copy | None | Inventory, both affected sections, previews and dashboard. Evict archived public details. |
| Register, correct or retire device | None | Device lists, source and destination sections, inventory, previews and dashboard. |
| Start or advance registration | None | Registration detail, section and dashboard. Update catalogue for new metadata. |
| Complete or cancel registration | None | Registration, inventory, preview and dashboard. |
| Hold or capacity change | None | Section, preview, pending, related events and dashboard. |
| Dismiss or restore event | None | Event list and detail, pending, section, inventory, preview and dashboard. |
| Cancel erroneous borrowing | None | Loans, inventory, section, preview and dashboard. |
| Historical review or final reconciliation | None | Preview after each step, plus section, review and dashboard. Refresh inventory and hierarchy after confirmation. |

Never wait for SSE to confirm your own write. Identical retries may be silent. Evict missing details on confirmed deletion or archival and preserve historical loans. Heartbeats, time passing and stable readings can change connectivity and displayed mass without a frame. Even a healthy stream can show stale telemetry. Offer refresh on focus, screen entry, manual request and relevant workflow steps. Agree on any additional polling cadence with the team. See the [contract refresh matrix](API_CONTRACT.md#phase-5-frontend-refresh-matrix).

## Errors and retries

The [error envelope](API_CONTRACT.md#10-http-status-codes-and-error-responses) contains `error.code`, `error.message`, `error.requestId` and optional `error.details`. Details may be a field-issue array or a structured conflict object. Map codes to user-facing text and show a request ID for support. Do not display raw payloads, database errors, credentials or sensitive diagnostics.

| Status | UI handling |
|---|---|
| 400 | `VALIDATION_ERROR` or malformed input. Correct fields, UUIDs, encoding or query. Restart stale pagination. |
| 401 | Distinguish invalid login from `ADMIN_AUTH_REQUIRED`. Clear private state only for the matching generation. |
| 403 | `EVENT_STREAM_ORIGIN_FORBIDDEN` or rejected simulator preflight. Check browser origin and proxy. A preflight may have no JSON. |
| 404 | Check identifiers and route. Evict a missing active item and refresh its parent. |
| 405 | HEAD cannot subscribe to SSE. Use GET. |
| 409 | Conflict with current state. Reload evidence before presenting another decision. Example message for a stale snapshot is “This section changed. Review the latest readings before continuing.” |
| 413 | `PAYLOAD_TOO_LARGE`. Check route limits. Never truncate a required identity set. |
| 415 | Do not depend on a public 415 response. The login and administrator JSON parsers translate unsupported encoding errors to 400. If an intermediary reports 415, verify uncompressed UTF-8 JSON and Content-Type. |
| 429 | `LOGIN_RATE_LIMITED` or `EVENT_STREAM_FULL`. Respect Retry-After when supplied. Avoid duplicate connections. |
| 500 | `INTERNAL_ERROR`. Retain the request ID, verify the result and escalate repeated failures. |
| 503 | Service unavailable, authentication busy or lock contention. Back off and check the current resource before retrying. |

**Retry policy.** For login 429 `LOGIN_RATE_LIMITED` and 503 `AUTHENTICATION_BUSY`, wait at least `retryAfterSeconds` before an appropriate retry. The client accepts positive safe integer seconds from `Retry-After` and returns `null` for missing or invalid values, including HTTP dates. A delay alone never authorizes a retry. Retry reads with bounded backoff where appropriate. A network error, cancellation or missing response leaves a mutation outcome uncertain. Check current state first. Repeating creation or login can create additional records or sessions. Keep the same evidence for explicitly supported replays. Re-preview reconciliation and history review after a lost response. Never automatically repeat a physical action or silently switch selections. Empty 204 is success.

## Recommended frontend state

These are suggested boundaries for React state. Native hooks and context are sufficient to start. No additional library is required.

- Keep authentication, expiry and a session generation separate from public data. Drop late private responses after logout or account changes.
- Key catalogue, inventory and loan collections by resource, parent and normalized filters. Keep their page chains and selection IDs separate from details. Reset cursors on invalidation.
- Keep administrator drafts separate from confirmed server values. Store registration ID and returned state. Bind reconciliation pages, physical checklist, review tokens and evidence to one section and snapshot. Discard stale confirmations on changes.
- Keep SSE connectivity, per-resource loading, last successful refresh, stale status and errors visible independently. Disable duplicate submissions while waiting. Never optimistically mark a copy returned, an LED illuminated, a baseline verified or a registration complete.

## Browser verification checklist

These browser checks are planned work. Use approved disposable fixtures and the [interactive simulator guide](../software/backend/README.md#interactive-hardware-simulator) where applicable. The simulator’s public browser policy does not supply an administrator account. Use a separately authorized same-origin environment for protected flows. Coordinate physical inputs and controlled processing with the backend team.

- [ ] Verify health and a database-backed page through the chosen browser origin. Inspect an empty page and a failing connection.
- [ ] Search with a literal substring, traverse two pages and change the filter. Confirm page-one restart and archived-copy exclusion.
- [ ] Resolve a copy's assigned shelf, request Locate and display a receipt without claiming illumination. Exercise an unavailable LED.
- [ ] Observe a simulated removal, select one complete ambiguous offer where applicable and confirm each pending name. Verify returns before and after confirmation against history.
- [ ] Log in, verify the profile, load the dashboard, log out and confirm protected access fails. Repeat with an expired or revoked session.
- [ ] Check metadata validation, automatic shelf sections, blocked deletion, device assignment and retirement. Confirm affected views reload.
- [ ] Complete registration with separate before and after readings. Check placement 202 and final 200. Exercise interrupted registration, cancellation and fresh recovery.
- [ ] Compare measured and reserved grams. Verify that unsafe reductions fail and fresh valid reductions require reconciliation.
- [ ] Review unresolved events, rejected stale selections, restored inventory and erroneous-loan cancellation. Verify only actual returns close loans as returns.
- [ ] Verify a held section using complete pages, historical review where offered and a large-set digest. Change the snapshot and confirm the UI requires another review.
- [ ] Disconnect and reconnect SSE. Verify REST recovery, one active subscription, trailing refresh during an in-flight read and telemetry refresh without a frame.
- [ ] Check 204 handling, visible validation issues, sanitized conflicts, request IDs and uncertain write recovery without blind retries.

The complete cross-team test plan remains separate.

## Evidence and limitations

The [recorded post-merge results](PHASE_6_COMPLETION_REPORT.md#final-merged-checkpoint) report 436 passing tests across 33 files, comprising 431 host tests and five container seed tests. The 15 focused regressions are included. All four migrations deployed to disposable PostgreSQL 17 databases. Controller verification used simulation and direct HTTP clients.

Before merge, four recovery previews returned `UNSAFE_READING_EVIDENCE` after interrupted registrations were correctly blocked. The initial focused result was 11 of 15. Four consecutive focused reruns and the complete suite passed. The post-merge focused run passed on its first attempt without recurrence. The cause remains unresolved. Dependency advisories remain unverified and the PostgreSQL driver concurrent-query deprecation warning remains.

**Starting the standard Express server does not activate continuous weight queue processing.** The simulator invokes controlled processing explicitly. Its `process` command can resume queued work after a decision. A frontend POST does not drain that queue.

Actual React browser integration, physical Arduino qualification, sensor calibration, real LED execution, continuous queue activation, deployment and production browser-origin and HTTPS configuration remain outstanding. Phase 7 has not started. DOC-05 involved static documentation checks only.

## Related documentation

- [API contract](API_CONTRACT.md)
- [Backend architecture](BACKEND_ARCHITECTURE.md)
- [Database design and ERD](DATABASE_DESIGN.md)
- [Backend setup and operations](../software/backend/README.md)
- [Database operational README](../software/database/README.md)
- [Phase 6 completion report](PHASE_6_COMPLETION_REPORT.md)
- [Project overview](../README.md)
