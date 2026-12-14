# Smart Bookshelf API Contract

**Status:** The backend implements 51 versioned routes plus the unversioned health check. Automatic LED lifecycle management is gated to explicitly upgraded logical LEDs. Real Arduino integration is pending.

Implementation records current behavior. Team approval is still pending for provisional public inventory, borrowing, and hardware HTTP decisions. The administrator authentication design and backend-to-frontend SSE transport have been selected.

The PoC starts with one section and the MVP exercises at least one full shelf. The inventory reads currently include complete nested summaries. A collection page limits the number of parent resources, while response size also depends on the number of nested records. Keep complete summaries for the current scope and measure larger fixtures before proposing a different response shape or an index. A provisional search limit of 256 characters after trimming would cover typical title, author, and ISBN fragments. Enforcing the limit with a JSON `400 VALIDATION_ERROR` requires team confirmation.

The current section detail rejects query parameters. Book, copy, bookcase, and copy-location details ignore them. Proposed policy for team approval is to reject unsupported and repeated parameters consistently across detail reads. Existing clients retain the current behavior until agreement.

## 1. API overview and base URL

The React frontend and Arduino Nano RP2040 Connect use one Node.js/Express backend and one shared database. Hardware does not access the database directly. The backend is the source of truth for book metadata, physical copies, sections, weight events, and borrowings.

- Proposed local base URL: `http://localhost:3000/api/v1`; deployments use their HTTPS origin with the same `/api/v1` prefix.
- Implemented process health check: `GET /api/health`.
- Requests with a JSON body send `Content-Type: application/json`. Responses with JSON use that media type. The event stream uses `text/event-stream; charset=utf-8`; successful logout uses `204 No Content` with an empty body. Timestamps are ISO 8601 UTC strings.
- Resource IDs are UUID strings unless a field explicitly uses another format (for example a device-generated reading message ID). Braced path parameters and angle-bracketed credentials or values must be substituted. Literal UUIDs in these examples are synthetic fixtures. A request using one succeeds only when the matching fixture exists and its prerequisites are met.
- Administrator and device routes use separate Bearer credentials. Public REST routes and the SSE stream require neither credential.
- The Parallel Development Plan sketches unversioned paths, snake_case fields, a `books` envelope, and Socket.IO. The implemented interface uses versioned paths, camelCase fields, paginated `items` envelopes, device-scoped routes, and the SSE event names in section 8. Team agreement on provisional interface details is still pending.
- PostgreSQL schema and migrations, controller Bearer authentication, and operator-managed logical device scope are implemented. Physical calibration, live provisioning and credential distribution, and production transport and retry policy still require agreement.

### Implemented route reference

Every row is implemented. Public routes have no required authentication header. **Controller** requires one provisioned controller Bearer credential for the path device. **Admin** requires one administrator session Bearer credential. JSON bodies require `Content-Type: application/json`. A dash means omit the body or query. **Ignored** means clients should omit query parameters and the handler currently ignores them. Path placeholders identify required UUIDs. All paginated responses return `items` and a nullable string `nextCursor`. Omit `cursor` on page one. For later requests, use the cursor from the same collection and same filters. Optional `limit` is an integer from 1 to 100 and defaults to 20. Supported query parameters are single-valued.

The table lists route-specific outcomes. The shared parser and unexpected failure responses are described in [section 10](#10-http-status-codes-and-error-responses). Sections 2–9 supply example payloads and side effects.

| Method and complete path | Access | Query | Body | Success and route-specific errors |
|---|---|---|---|---|
| `GET /api/health` | Public | Ignored | — | 200 health object below. Process liveness only. |
| `GET /api/v1/books` | Public | `q, limit, cursor` | — | 200 catalog page. 400 `VALIDATION_ERROR`. |
| `GET /api/v1/books/{bookId}` | Public | Ignored | — | 200 book metadata. 400 `VALIDATION_ERROR`, 404 `BOOK_NOT_FOUND`. |
| `POST /api/v1/books` | Admin | — | Required JSON | 201 metadata and an internal `book.create` audit entry. Errors in section 2. |
| `PATCH /api/v1/books/{bookId}` | Admin | — | Required JSON | 200 full metadata. A change records `book.update`. Errors in section 2. |
| `GET /api/v1/books/{bookId}/copies` | Public | `limit, cursor` | — | 200 copy page. 400 `VALIDATION_ERROR`, 404 `BOOK_NOT_FOUND`. |
| `GET /api/v1/copies` | Public | `bookId, sectionId, status, limit, cursor` | — | 200 copy page. 400 `VALIDATION_ERROR`. |
| `GET /api/v1/copies/{copyId}` | Public | Ignored | — | 200 single copy item. 400 `VALIDATION_ERROR`, 404 `COPY_NOT_FOUND`. |
| `PATCH /api/v1/copies/{copyId}` | Admin | — | Required JSON | 200 assignment correction. See section 2. |
| `POST /api/v1/copies/{copyId}/archive` | Admin | — | Required JSON | 200 archived copy. See section 2. |
| `GET /api/v1/bookcases` | Public | `limit, cursor` | — | 200 bookcase page. 400 `VALIDATION_ERROR`. |
| `GET /api/v1/bookcases/{bookcaseId}` | Public | Ignored | — | 200 single bookcase hierarchy. 400 `VALIDATION_ERROR`, 404 `BOOKCASE_NOT_FOUND`. |
| `POST /api/v1/bookcases` | Admin | — | Required JSON | 201 metadata and an internal `bookcase.create` audit entry. Errors in section 3. |
| `PATCH /api/v1/bookcases/{bookcaseId}` | Admin | — | Required JSON | 200 full metadata. A change records `bookcase.update`. Errors in section 3. |
| `POST /api/v1/bookcases/{bookcaseId}/shelves` | Admin | — | Required JSON | 201 shelf with two sections and three internal audit rows. Errors in section 3. |
| `PATCH /api/v1/shelves/{shelfId}` | Admin | — | Required JSON | 200 shelf with existing sections. A change records `shelf.update`. Errors in section 3. |
| `DELETE /api/v1/bookcases/{bookcaseId}` | Admin | — | — | 204 for an empty bookcase. Errors in section 3. |
| `DELETE /api/v1/shelves/{shelfId}` | Admin | — | — | 204 for a pristine shelf and its two sections. Errors in section 3. |
| `GET /api/v1/sections/{sectionId}` | Public | — | — | 200 section detail. 400 `VALIDATION_ERROR`, 404 `SECTION_NOT_FOUND`. |
| `PATCH /api/v1/sections/{sectionId}` | Admin | — | Required JSON | 200 reconciliation hold or administrator weight-capacity configuration. A transition records `section.update`. Errors in section 3. |
| `GET /api/v1/sections/{sectionId}/copies` | Public | `limit, cursor` | — | 200 copy page. 400 `VALIDATION_ERROR`, 404 `SECTION_NOT_FOUND`. |
| `GET /api/v1/copies/{copyId}/location` | Public | Ignored | — | 200 assigned location, section 4. 400 `VALIDATION_ERROR`, 404 `COPY_NOT_FOUND`. |
| `POST /api/v1/copies/{copyId}/locate` | Public | Ignored | — | 202 command receipt and command enqueue or reuse. Errors in section 4. |
| `GET /api/v1/borrowings/pending` | Public | `limit, cursor` | — | 200 pending page. 400 `VALIDATION_ERROR`. |
| `GET /api/v1/borrowings/{borrowingId}` | Public | — | — | 200 borrowing detail. 400 `VALIDATION_ERROR`, 404 `BORROWING_NOT_FOUND`. |
| `GET /api/v1/borrowings/history` | Public | `copyId, from, to, limit, cursor` | — | 200 history page. 400 `VALIDATION_ERROR`. |
| `POST /api/v1/borrowings/{borrowingId}/confirm` | Public | — | Required JSON | 200 borrowing confirmation. A new confirmation emits `borrowing.confirmed` after commit. Errors in section 9. |
| `POST /api/v1/weight-events/{weightEventId}/select-copies` | Public | — | Required JSON | 201 fresh selection or 200 retry. A fresh selection emits `borrowing.pending` per new borrowing after commit. Errors in section 9. |
| `POST /api/v1/devices/{deviceId}/heartbeat` | Controller | Ignored | Required JSON | 200 heartbeat receipt and recorded contact update. Errors in section 6. |
| `POST /api/v1/devices/{deviceId}/readings` | Controller | Ignored | Required JSON | 201 persisted reading or 200 retry. Ingestion emits no SSE. Errors in section 6. |
| `GET /api/v1/devices/{deviceId}/commands` | Controller | — | — | 200 command list. Polling leaves command state unchanged. Errors in section 6. |
| `POST /api/v1/devices/{deviceId}/commands/{commandId}/ack` | Controller | Ignored | Required JSON | 200 acknowledgement. A valid transition updates the stored command. Errors in section 6. |
| `GET /api/v1/events` | Public | — | — | 200 SSE stream. 400 `VALIDATION_ERROR`, 403 `EVENT_STREAM_ORIGIN_FORBIDDEN`, 405 `METHOD_NOT_ALLOWED` for HEAD, 429 `EVENT_STREAM_FULL`, 503 `EVENT_STREAM_UNAVAILABLE`. |
| `POST /api/v1/admin/auth/login` | Public | — | Required JSON | 200 login and new session. Errors in section 7. |
| `GET /api/v1/admin/me` | Admin | — | — | 200 administrator profile. Errors in section 7. |
| `POST /api/v1/admin/auth/logout` | Admin | — | — | 204, revokes the current session. Errors in section 7. |
| `GET /api/v1/admin/devices` | Admin | `sectionId, type, lifecycle, limit, cursor` | — | 200 device page. Errors in section 7. |
| `POST /api/v1/admin/devices` | Admin | — | Required JSON | 201 logical device. Errors in section 7. |
| `PATCH /api/v1/admin/devices/{deviceId}` | Admin | — | Required JSON | 200 corrected logical device or valid no-op. Errors in section 7. |
| `DELETE /api/v1/admin/devices/{deviceId}` | Admin | — | — | 204 retired device or idempotent retry. Errors in section 7. |
| `POST /api/v1/admin/sections/{sectionId}/led` | Admin | — | Required JSON | 202 queued timed pulse. Errors in section 4. |
| `GET /api/v1/admin/registrations/{registrationId}` | Admin | — | — | 200 persisted registration detail. Errors in section 7. |
| `POST /api/v1/admin/sections/{sectionId}/registrations` | Admin | — | Required JSON | 201 registration detail. |
| `POST /api/v1/admin/registrations/{registrationId}/complete` | Admin | — | Required JSON | 200 registration detail or 202 placement recorded. |
| `POST /api/v1/admin/registrations/{registrationId}/cancel` | Admin | — | Required JSON | 200 failed registration detail. |
| `POST /api/v1/admin/borrowings/{borrowingId}/cancel` | Admin | — | Required JSON | 200 audited cancellation receipt. |
| `GET /api/v1/admin/weight-events` | Admin | `resolutionStatus, sectionId, from, to, limit, cursor` | — | 200 event page. See section 7. |
| `GET /api/v1/admin/weight-events/{weightEventId}` | Admin | — | — | 200 persisted event evidence. See section 7. |
| `POST /api/v1/admin/weight-events/{weightEventId}/resolve` | Admin | — | Required JSON | 200 audited removal selection, original-section return selection, inventory restoration, or invalid-detection dismissal. See section 7. |
| `GET /api/v1/admin/dashboard` | Admin | — | — | 200 database snapshot summary. See section 7. |
| `GET /api/v1/admin/sections/{sectionId}/reconciliation` | Admin | `inventoryLimit, inventoryCursor` | — | 200 read-only reconciliation preview. |
| `POST /api/v1/admin/sections/{sectionId}/reconciliation` | Admin | — | Required JSON | 200 historical review or verified reconciliation receipt. |

`GET /api/health` returns the following response without checking PostgreSQL.

```json
{ "status": "ok", "message": "Backend is running" }
```

Public REST reads do not emit SSE. Locate, heartbeat, polling, acknowledgement, login, profile and logout also emit no SSE.

### Resource identity and status vocabulary

`Book` is bibliographic metadata. `BookCopy` is one physical item and is the identity used for locating, borrowing, returning, and weight matching.

```json
{
  "bookId": "ab66047c-6e25-41a6-a2ed-9f4fbd76e48b",
  "title": "The Left Hand of Darkness",
  "author": "Ursula K. Le Guin",
  "isbn": "9780441478125"
}
```

```json
{
  "copyId": "11111111-1111-4111-8111-111111111111",
  "bookId": "ab66047c-6e25-41a6-a2ed-9f4fbd76e48b",
  "sectionId": "44444444-4444-4444-8444-444444444444",
  "registeredWeight": 312.4,
  "status": "available",
  "archive": {
    "archivedAt": null,
    "archivedByAdminId": null,
    "reason": null
  }
}
```

`BookCopy.status` has exactly these values: `available`, `awaiting_borrower_name`, `borrowed`, `archived`. An ambiguous or unmatched reading is a **weight event resolution status**, never a book-copy status. `sectionId` is the copy's original assigned section. A return is automatic only when the match is unambiguous and detected in that same section. A return detected in a different section is flagged for review; the system does not automatically change the assigned `sectionId`.

The design calls for shelves numbered uniquely within their bookcase, two sections per shelf (`position` 1 and 2, sides `left` and `right`), and one weight sensor and overhead LED per section. The implemented reads report recorded shelves, sections, copies and any qualifying device assignments, including incomplete fixtures.

## 2. Books and BookCopies API

| Method and path | Access | Purpose |
|---|---|---|
| `GET /books` | Public | Search/list metadata using `q`, `limit`, and `cursor`. |
| `GET /books/{bookId}` | Public | Read book metadata. |
| `POST /books` | Admin | Implemented. Create book metadata. |
| `PATCH /books/{bookId}` | Admin | Implemented. Update title, author, or ISBN. |
| `GET /books/{bookId}/copies` | Public | List physical copies for a book. |
| `GET /copies` | Public | List copies; may filter by `bookId`, `sectionId`, and approved copy `status`. |
| `GET /copies/{copyId}` | Public | Read one physical copy. |
| `POST /copies/{copyId}/archive` | Admin | Archive a copy and set its archive information. |
| `PATCH /copies/{copyId}` | Admin | Make an audited inventory correction, such as changing its assigned section. |

Normal registration uses the weight-based workflow in section 7; it does not accept a manually entered `registeredWeight`. Admin inventory corrections remain protected and should be auditable. Archiving sets `status` to `archived`; it does not erase the copy or its borrowing history. An archived copy cannot be borrowed, located, or used as an active weight match.

### Administrator copy correction and archive

`PATCH /api/v1/copies/{copyId}` accepts exactly `{"sectionId":"44444444-4444-4444-8444-444444444444"}`. `POST /api/v1/copies/{copyId}/archive` accepts exactly `{"reason":"Removed from circulation"}`. The archive reason is 1–240 trimmed Unicode code points without malformed Unicode or control characters. Both require administrator Bearer authentication, a valid copy UUID, uncompressed UTF-8 JSON up to 8 KiB, and no query. Responses use `Cache-Control: no-store`.

Both return 200 with the recorded copy metadata. Example archive response:

```json
{"copyId":"11111111-1111-4111-8111-111111111111","bookId":"22222222-2222-4222-8222-222222222222","sectionId":"44444444-4444-4444-8444-444444444444","registeredWeight":"350","status":"archived","archivedAt":"2026-12-11T12:00:00.000Z","archivedByAdminId":"55555555-5555-4555-8555-555555555555","archiveReason":"Removed from circulation"}
```

An eligible correction returns status `available` with null archive fields. Registered weight is an exact decimal string. Effective edits require an available copy with no open loan. Affected sections must have no active registration, unresolved weight event, queued reading, unverified reading requiring review, or unresolved processed evidence beyond a verified baseline. An existing baseline must pass provenance checks against the current sensor assignment. An unchanged available assignment or an archive retry with the same reason returns the current state without another audit. A different archive reason on retry conflicts. Effective changes hold affected sections for reconciliation and preserve weights and historical evidence, including the original removal section in borrowing event history. Audit snapshots exclude the free-text archive reason. Neither action establishes physical presence or emits SSE. Refresh affected catalog, copy, section and hierarchy reads.

```json
{"copyId":"11111111-1111-4111-8111-111111111111","bookId":"22222222-2222-4222-8222-222222222222","sectionId":"44444444-4444-4444-8444-444444444444","registeredWeight":"350","status":"available","archivedAt":null,"archivedByAdminId":null,"archiveReason":null}
```

Errors use `400 VALIDATION_ERROR`, `401 ADMIN_AUTH_REQUIRED` with a Bearer challenge, `404 COPY_NOT_FOUND` or `SECTION_NOT_FOUND`, `409 COPY_CORRECTION_CONFLICT` for lifecycle or retry conflicts, `409 SECTION_EVIDENCE_PENDING` for blocked section evidence, `413 PAYLOAD_TOO_LARGE`, `503 SERVICE_UNAVAILABLE`, or `500 INTERNAL_ERROR`.

### Administrator book metadata

Both operations require `Authorization: Bearer <accessToken>` and `Content-Type: application/json`. Omit query parameters. The request must be an uncompressed UTF-8 JSON object of at most 8 KiB. Only `title`, `author`, and `isbn` are accepted. Trim surrounding whitespace. Title and author must contain 1–300 and 1–200 Unicode code points respectively. ISBN can be null or a nonblank string of up to 32 Unicode code points. Malformed Unicode, control characters, bidi formatting controls, and Unicode line and paragraph separators are rejected. Internal whitespace and meaningful Unicode are preserved.

`POST /api/v1/books` requires title and author. Omitted ISBN becomes null. The server generates the book UUID.

```json
{ "title": "Introduction to IoT", "author": "Example Author", "isbn": "9781234567897" }
```

`201 Created`

```json
{ "bookId": "ab66047c-6e25-41a6-a2ed-9f4fbd76e48b", "title": "Introduction to IoT", "author": "Example Author", "isbn": "9781234567897" }
```

`PATCH /api/v1/books/ab66047c-6e25-41a6-a2ed-9f4fbd76e48b` requires at least one supported field and a valid book UUID. Omitted fields keep their persisted values. Explicit null clears ISBN only.

```json
{ "title": "Introduction to the Internet of Things", "isbn": null }
```

`200 OK`

```json
{ "bookId": "ab66047c-6e25-41a6-a2ed-9f4fbd76e48b", "title": "Introduction to the Internet of Things", "author": "Example Author", "isbn": null }
```

Responses have exactly these four metadata fields and use `Cache-Control: no-store`, including errors. A successful create records `book.create` with SQL NULL previous data. A changed update records `book.update` with both metadata snapshots. The write and its audit row commit together. An unchanged PATCH returns the persisted metadata with 200 and leaves audit history untouched.

| HTTP | Error code | Meaning |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Invalid path UUID, query, JSON, encoding, or field values. |
| 401 | `ADMIN_AUTH_REQUIRED` | Invalid or absent administrator session, including revocation or expiry. Includes `WWW-Authenticate: Bearer`. |
| 404 | `BOOK_NOT_FOUND` | PATCH target UUID is valid and absent. |
| 413 | `PAYLOAD_TOO_LARGE` | JSON exceeds 8 KiB. |
| 503 | `SERVICE_UNAVAILABLE` | Temporary database or transaction contention. |
| 500 | `INTERNAL_ERROR` | Unexpected failure, including audit insertion failure. |

Duplicate metadata and ISBNs are allowed. ISBN is an informational value with no uniqueness, checksum, lookup, or merge policy. A new book is visible through catalog reads with zero physical copies and zero available and active copy counts. Editing metadata preserves physical copies and their linked records. Refresh the relevant inventory and borrowing views after a successful mutation. These endpoints emit no SSE events.

The current book detail read returns the four metadata fields from section 1. The nested copies read provisionally follows the public copy-list example in section 9, including the `items` and `nextCursor` envelope and section information. It lists non-archived copies by ascending `copyId` and accepts `limit` (default 20, maximum 100) and a cursor issued for that book's copy list. An existing book with no active copies returns `200` with an empty `items` array and a null cursor. Both reads return `400 VALIDATION_ERROR` for malformed UUIDs and `404 BOOK_NOT_FOUND` for valid UUIDs with no matching book. The nested collection format and pagination need frontend agreement.

The standalone public list applies supplied `bookId`, `sectionId`, and `status` filters together. It uses the section 9 envelope, ascending `copyId`, a page size of 20 by default and 100 at most, and cursors bound to the same filters. Copy detail returns a single public copy object in the same shape as a list item. Under the provisional visibility policy, archived copies are excluded from lists, `status=archived` returns an empty page, and requests for archived or missing copy IDs return `404 COPY_NOT_FOUND`. Invalid parameters return `400 VALIDATION_ERROR`. Section fields describe the recorded assignment. Measurements describe the section as a whole.

## 3. Bookcases, shelves, and sections API

| Method and path | Access | Purpose |
|---|---|---|
| `GET /bookcases` | Public | List bookcases and their shelf/section hierarchy. |
| `GET /bookcases/{bookcaseId}` | Public | Read one bookcase hierarchy. |
| `POST /bookcases` | Admin | Implemented. Create bookcase metadata. |
| `PATCH /bookcases/{bookcaseId}` | Admin | Implemented. Update name and location metadata. |
| `DELETE /bookcases/{bookcaseId}` | Admin | Implemented. Delete an empty bookcase. |
| `POST /bookcases/{bookcaseId}/shelves` | Admin | Implemented. Create a shelf with exactly two sections. |
| `PATCH /shelves/{shelfId}` | Admin | Implemented. Update shelf number. |
| `DELETE /shelves/{shelfId}` | Admin | Implemented. Delete an eligible uncommissioned shelf and its sections. |
| `GET /sections/{sectionId}` | Public | Read section location, sensor/LED state, and known copies. |
| `GET /sections/{sectionId}/copies` | Public | List copies currently known in the section. |
| `PATCH /sections/{sectionId}` | Admin | Implemented. Place the section on reconciliation hold. |

### Administrator bookcase metadata

Both operations require `Authorization: Bearer <accessToken>` and `Content-Type: application/json`. Omit query parameters. Send an uncompressed UTF-8 JSON object of at most 8 KiB containing only `name` and `location`. The name is a string of 1–120 Unicode code points after trimming. The location is null or a string of 1–240 Unicode code points after trimming. The backend rejects invalid Unicode, control characters, bidi formatting controls, and Unicode line and paragraph separators. Internal whitespace and meaningful Unicode are preserved.

`POST /api/v1/bookcases` requires a name. Location is optional and defaults to null. The server generates the bookcase UUID.

```json
{ "name": "Bookcase A", "location": "Library Room 1" }
```

`201 Created`

```json
{ "bookcaseId": "eedf4e3b-8f06-43bd-9cad-c38fc4efd0c9", "name": "Bookcase A", "location": "Library Room 1" }
```

`PATCH /api/v1/bookcases/eedf4e3b-8f06-43bd-9cad-c38fc4efd0c9` requires a valid bookcase UUID and at least one supported field. Omitted fields keep their persisted values. Explicit null clears location only.

```json
{ "name": "Bookcase B" }
```

`200 OK`

```json
{ "bookcaseId": "eedf4e3b-8f06-43bd-9cad-c38fc4efd0c9", "name": "Bookcase B", "location": "Library Room 1" }
```

Success returns exactly these three metadata fields. Every response includes `Cache-Control: no-store`. Creation commits with `bookcase.create` and SQL NULL previous data. A changed update commits with `bookcase.update` and both persisted snapshots. An unchanged PATCH returns 200 with the current metadata and leaves audit history untouched. The audit rows are internal.

| HTTP | Error code | Meaning |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Invalid path UUID, query, JSON, encoding, or field values. |
| 401 | `ADMIN_AUTH_REQUIRED` | Invalid or absent administrator session. Includes `WWW-Authenticate: Bearer`. |
| 404 | `BOOKCASE_NOT_FOUND` | PATCH target UUID is valid and absent. |
| 413 | `PAYLOAD_TOO_LARGE` | JSON exceeds 8 KiB. |
| 503 | `SERVICE_UNAVAILABLE` | Temporary database or transaction contention. |
| 500 | `INTERNAL_ERROR` | Unexpected failure, including audit insertion failure. |

Names may repeat. Use `bookcaseId` for identity. Public bookcase reads keep their existing hierarchy projection and show a newly created bookcase with `shelves: []`. Public reads omit location. Metadata changes leave the physical hierarchy, inventory, assignments, borrowing and registration records, and telemetry intact. Refresh relevant REST resources after a successful mutation. These routes emit no SSE events.

### Administrator shelf creation and renumbering

Both routes require `Authorization: Bearer <accessToken>` and uncompressed UTF-8 `Content-Type: application/json` up to 8 KiB. Omit query parameters. The JSON object must contain exactly one field, `shelfNumber`, written as a positive JSON integer literal from 1 through 2147483647. Strings, decimal literals, and exponent notation are rejected. Shelf numbers are unique within each bookcase.

`POST /api/v1/bookcases/eedf4e3b-8f06-43bd-9cad-c38fc4efd0c9/shelves` requires a valid Bookcase UUID and generates the shelf and section IDs.

```json
{ "shelfNumber": 1 }
```

`201 Created`

```json
{
  "shelfId": "99d462a7-6c8c-478e-a902-7e64b20a7804",
  "bookcaseId": "eedf4e3b-8f06-43bd-9cad-c38fc4efd0c9",
  "shelfNumber": 1,
  "sections": [
    { "sectionId": "44444444-4444-4444-8444-444444444444", "position": 1, "side": "left" },
    { "sectionId": "55555555-5555-4555-8555-555555555555", "position": 2, "side": "right" }
  ]
}
```

`PATCH /api/v1/shelves/99d462a7-6c8c-478e-a902-7e64b20a7804` requires a valid Shelf UUID. It changes only the number and preserves the parent and section identities.

```json
{ "shelfNumber": 2 }
```

`200 OK`

```json
{
  "shelfId": "99d462a7-6c8c-478e-a902-7e64b20a7804",
  "bookcaseId": "eedf4e3b-8f06-43bd-9cad-c38fc4efd0c9",
  "shelfNumber": 2,
  "sections": [
    { "sectionId": "44444444-4444-4444-8444-444444444444", "position": 1, "side": "left" },
    { "sectionId": "55555555-5555-4555-8555-555555555555", "position": 2, "side": "right" }
  ]
}
```

Sections are ordered by position. New sections have null current weight, measurement time, baseline weight, baseline verification time, and baseline reading ID, with `requiresReconciliation: true`. They start without assigned devices or copies. Their initial state provides no evidence of physical emptiness.

Creation commits the shelf, both sections, one `shelf.create` audit row, and two `section.create` audit rows together. Renumbering commits one `shelf.update` row with previous and new persisted metadata. An unchanged valid shelf returns 200 without another audit row. The transaction locks the administrator first, then the Bookcase, then the Shelf when applicable. Future hierarchy operations, including deletion, must retain this order and recheck relevant child state under their locks. Public GET projections remain unchanged, including for incomplete fixtures. Refresh the relevant REST resources after success. No SSE events are emitted.

| HTTP | Error code | Meaning |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Invalid identifier, query, JSON, encoding, or shelf number. |
| 401 | `ADMIN_AUTH_REQUIRED` | Invalid or absent administrator session. Includes `WWW-Authenticate: Bearer`. |
| 404 | `BOOKCASE_NOT_FOUND` | POST parent does not exist. |
| 404 | `SHELF_NOT_FOUND` | PATCH target does not exist. |
| 409 | `SHELF_NUMBER_CONFLICT` | The number already belongs to another shelf in the same bookcase. |
| 409 | `SHELF_STRUCTURE_INVALID` | Existing shelf does not have the required two-section structure. |
| 413 | `PAYLOAD_TOO_LARGE` | JSON exceeds 8 KiB. |
| 503 | `SERVICE_UNAVAILABLE` | Temporary database or transaction contention. |
| 500 | `INTERNAL_ERROR` | Unexpected failure, including section or audit insertion failure. |

All responses use `Cache-Control: no-store`. Standalone section creation and deletion remain proposed.

### Administrator section reconciliation hold

`PATCH /api/v1/sections/{sectionId}` also accepts exactly `{"maxWeightGrams":3000}` with the same administrator authorization, no query parameters, and the same JSON parser. Use a positive plain JSON decimal with at most three fractional digits. The 200 response adds `capacity` for this operation. An identical request returns current state without a second audit or boundary. An effective commissioned change sets or retains the hold and requires a fresh measurement after the change. Active registration returns 409 `REGISTRATION_ACTIVE`. A reduction on a commissioned section needs a stable, queued or processed reading from the current online sensor. Both measurement and receipt must be within the last 120 seconds and strictly after any persisted verification cutoff. After a fault, obtain a fresh reading before retrying the reduction. An unsafe change returns 409 `SECTION_CAPACITY_BELOW_RESERVED_WEIGHT`, `SECTION_CAPACITY_BELOW_MEASURED_WEIGHT`, or `SECTION_CAPACITY_MEASUREMENT_UNVERIFIED` with the section and proposed capacity, plus the blocking weight when available.

Capacity exposes decimal strings `maxWeightGrams`, `effectiveMaxWeightGrams`, `reservedWeightGrams`, `remainingWeightGrams`, `currentMeasuredWeightGrams`, the configuration `source`, and `weightMeasuredAt`. Unavailable fields are null. Section detail includes it for configured sections. Administrator reconciliation includes it for every section. The source distinguishes `configured`, `legacy_fallback`, and `unconfigured`. Active assigned copies reserve weight, including open loans. Archived copies release reservation. Registration and effective relocation can return 409 `SECTION_WEIGHT_CAPACITY_EXCEEDED` with `sectionId`, `maxWeightGrams`, `reservedGrams`, `attemptedAdditionalGrams`, and `projectedReservedGrams`. Configure an explicit limit before creating or moving a sensor assignment through the administrator API. Missing configuration returns 409 `SECTION_CAPACITY_CONFIGURATION_REQUIRED`.

`PATCH /api/v1/sections/44444444-4444-4444-8444-444444444444` requires a Section UUID, `Authorization: Bearer <accessToken>`, and uncompressed UTF-8 `Content-Type: application/json` up to 8 KiB. Omit query parameters. For the hold operation the JSON object must contain exactly one field, `requiresReconciliation`, with the Boolean value `true`.

```json
{ "requiresReconciliation": true }
```

`200 OK`

```json
{
  "sectionId": "44444444-4444-4444-8444-444444444444",
  "shelfId": "99d462a7-6c8c-478e-a902-7e64b20a7804",
  "position": 1,
  "side": "left",
  "requiresReconciliation": true
}
```

The original design leaves API boundaries and device mapping for team agreement. This operation requests reconciliation by setting the existing flag. Logical device registration, eligible corrections and retirement use dedicated device APIs. Reconciliation completion and baseline establishment require a later workflow. The hold provides no physical verification and does not shut down hardware.

The transaction revalidates the administrator, then locks weight resolution, the Bookcase, Shelf, and Section in that order. Active registration in `awaiting_baseline`, `awaiting_book`, or `awaiting_stable_reading` takes precedence. A transition commits with `section.update` audit snapshots, reason `manual_reconciliation_required`, the current baseline reading UUID, and a database-generated `heldAt` after locking. If a section is already on hold and an open loan exists, the first explicit request without a timed hold for the current baseline records that same boundary. Other eligible retries return the existing projection without another audit row. The audit evidence continues to block later shelf deletion under the historical-use rule.

After commit, existing guards block ordinary classification, matching, automatic loan transitions, fresh candidate selection, and fresh borrowing confirmation where applicable. Existing guards can also defer cross-section return decisions when evidence in another section is unsafe. Previously committed work and idempotent retries retain their existing behavior. Sensor ingestion continues under its normal rules, including recording new measurements and queued readings. The PATCH itself preserves measurements, baseline provenance, assignments, inventory, borrowings, registrations, LED commands, readings, and events.

| HTTP | Error code | Meaning |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Invalid UUID, query, JSON, encoding, or request fields. |
| 401 | `ADMIN_AUTH_REQUIRED` | Invalid or absent administrator session. Includes `WWW-Authenticate: Bearer`. |
| 404 | `SECTION_NOT_FOUND` | Section UUID is valid and absent. |
| 409 | `SECTION_REGISTRATION_ACTIVE` | An active registration prevents the hold. |
| 413 | `PAYLOAD_TOO_LARGE` | JSON exceeds 8 KiB. |
| 503 | `SERVICE_UNAVAILABLE` | Temporary database or transaction contention. |
| 500 | `INTERNAL_ERROR` | Unexpected failure, including audit insertion failure. |

All responses use `Cache-Control: no-store`. The initiating frontend uses the returned hold state and refreshes relevant REST resources after success. Public GET projections omit the hold flag and the endpoint emits no SSE notification, so other clients cannot discover the flag through those interfaces.

### Safe bookcase and shelf deletion

Send exactly one administrator `Authorization: Bearer <accessToken>` header and a valid resource UUID. Omit the request body and query parameters. `Content-Type` is unnecessary. A successful response is `204 No Content` with an empty body after commit. All responses use `Cache-Control: no-store`.

```http
DELETE /api/v1/bookcases/eedf4e3b-8f06-43bd-9cad-c38fc4efd0c9
Authorization: Bearer <accessToken>
```

```http
DELETE /api/v1/shelves/99d462a7-6c8c-478e-a902-7e64b20a7804
Authorization: Bearer <accessToken>
```

A bookcase must have zero shelves. Delete eligible shelves explicitly before deleting their bookcase. Shelf eligibility is checked in this order:

1. The shelf must have exactly two sections with position 1 left and position 2 right. An incomplete layout returns `SHELF_STRUCTURE_INVALID`.
2. Neither section may have any copies, devices, readings, weight events, registration sessions, or device commands. All lifecycle states count, including archived copies and retired devices. Any of these rows returns `SHELF_NOT_EMPTY`.
3. Both sections must have null measurement and baseline fields and `requiresReconciliation: true`. Audit evidence beyond shelf creation or renumbering and automatic section creation also blocks deletion. Either condition returns `SHELF_NOT_PRISTINE`.

The administrator must verify that the physical shelf is unused. The database only checks recorded evidence of commissioning or use. A stale or missing reading cannot establish physical emptiness. Future device reassignment and inventory corrections must preserve evidence on the original section, including when a dependent record moves away.

The lock order is administrator, shared weight-resolution advisory lock for shelf deletion, Bookcase, Shelf, and Section rows ordered by UUID. The deletion row locks conflict with foreign-key references before eligibility is checked. Existing restrictive foreign keys provide the final check. Bookcase deletion writes one `bookcase.delete` audit row. Shelf deletion explicitly removes the two sections and the shelf and writes one `shelf.delete` and two `section.delete` rows. All deletion rows store the previous persisted snapshot and SQL NULL as the new snapshot. Earlier audit history remains available internally.

| HTTP | Error code | Meaning |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Invalid UUID, unexpected query, or request body. |
| 401 | `ADMIN_AUTH_REQUIRED` | Invalid or absent administrator session. Includes `WWW-Authenticate: Bearer`. |
| 404 | `BOOKCASE_NOT_FOUND`, `SHELF_NOT_FOUND` | Target is absent, including after a prior successful delete. |
| 409 | `BOOKCASE_NOT_EMPTY` | At least one shelf belongs to the bookcase. |
| 409 | `SHELF_STRUCTURE_INVALID`, `SHELF_NOT_EMPTY`, `SHELF_NOT_PRISTINE` | First failing shelf eligibility check in the order above. |
| 503 | `SERVICE_UNAVAILABLE` | Temporary database or transaction contention. |
| 500 | `INTERNAL_ERROR` | Unexpected failure, including deletion or audit failure. |

```json
{
  "error": {
    "code": "SHELF_NOT_EMPTY",
    "message": "The shelf has dependent records.",
    "requestId": "c976576f-c095-4303-8422-f240be18cbcf"
  }
}
```

Refresh affected REST resources after success. No SSE notification is emitted. Deleted bookcases and sections return 404 through their existing public detail reads. Shelf entries disappear from public bookcase projections.

The public bookcase list uses the hierarchy in section 9 with `items` and `nextCursor`. It provisionally accepts `limit` (default 20, maximum 100) and a cursor issued for the bookcase list. Bookcases sort by ascending `bookcaseId`, shelves by `shelfNumber`, sections by `position`, and non-archived copy summaries by `copyId`. Bookcase detail provisionally returns a single item in the same shape. An existing empty bookcase returns `200` with `shelves: []`. Malformed identifiers return `400 VALIDATION_ERROR`, and a well-formed UUID with no bookcase returns `404 BOOKCASE_NOT_FOUND`. Confirm the list pagination and detail shape with the frontend team.

Section detail provisionally returns the section fields from the bookcase hierarchy, plus `bookcase: { bookcaseId, name }`, `shelf: { shelfId, shelfNumber }`, and `devices: { weightSensor, led }`. Each non-retired assignment includes its recorded `status`, nullable `lastSeenAt`, and the additive provisional field `effectiveStatus`. A missing or retired-only assignment is null. Unknown measurements stay null, and copy summaries describe recorded assignments.

`effectiveStatus` is calculated for both device types at the same server time. Missing contact and contact older than 30 seconds give `offline`. At exactly 30 seconds contact is still fresh. A fresh report preserves its recorded `online`, `error`, or `offline` status. This read does not alter recorded health. The frontend can display `effectiveStatus` for current connectivity and `lastSeenAt` for last contact. Bookcase list and detail retain their existing hierarchy without device summaries.

Example device fields in a section response evaluated at `2026-12-10T12:01:00Z`:

```json
{
  "devices": {
    "weightSensor": {
      "status": "online",
      "effectiveStatus": "offline",
      "lastSeenAt": "2026-12-10T12:00:29.000Z"
    },
    "led": {
      "status": "online",
      "effectiveStatus": "online",
      "lastSeenAt": "2026-12-10T12:00:30.000Z"
    }
  }
}
```

Section copies provisionally uses the public copy-list item shape in section 9 with `items` and `nextCursor`. It lists non-archived copies assigned to the section in ascending `copyId` order and accepts `limit` (default 20, maximum 100) and a cursor issued for that section's copy list. An existing section with no active copies returns `200` with `items: []` and `nextCursor: null`. Malformed identifiers or query parameters return `400 VALIDATION_ERROR`. A well-formed UUID with no section returns `404 SECTION_NOT_FOUND`. Confirm the detail shape and copy-list pagination with the frontend team.

### Administrator section reconciliation

Both routes require administrator Bearer authentication and a Section UUID and return `Cache-Control: no-store`. POST accepts no query parameters. GET accepts only the inventory page parameters described below and no body. Its consistent database snapshot returns `sectionId`, `requiresReconciliation`, `sensor` (current `deviceId`, nullable `sensorId`, and effective `status`, or null), `baseline` (reading UUID, weight and verification timestamp, or null), and `reading` (candidate UUID, assignment, weight, sequence, and measurement and receipt timestamps, or null).

The preview returns `expectedWeightGrams`, `differenceGrams` (measured minus expected, or null), `readingsToReview`, `weightEvents`, `eligible`, `blockingReasons`, and `snapshotToken`. Small inventories also return `presentCopies` and `openBorrowings`. Weights and reading sequences are exact decimal strings. Times are UTC strings. The server bounds reviewed reading and event evidence to 32 entries each. A breach of those evidence limits blocks final reconciliation and returns a null token. Assigned copies and open loans use complete inventory verification as described below.

| Projection | JSON fields |
|---|---|
| Baseline | `readingId`, `weightGrams`, `verifiedAt`. |
| Candidate and reviewed reading | `readingId`, `sectionId`, `deviceId`, `sensorId`, `sequence`, `weightGrams`, `stable` (boolean), `processingStatus`, `measuredAt`, `receivedAt`. |
| Present copy | `copyId`, `registeredWeight`. |
| Open loan | `copyId`, `borrowingId`, `lifecycleStatus`. |
| Event evidence | `weightEventId`, `readingId`, `direction`, `resolutionStatus`, `detectedAt`, `resolvedAt` (UTC string or null). |

`expectedWeightGrams` is null when inventory is inconsistent or the evidence limit is exceeded. `snapshotToken` is null whenever `eligible` is false. `blockingReasons` can contain `SECTION_NOT_ON_HOLD`, `SENSOR_UNAVAILABLE`, `ACTIVE_REGISTRATION`, `UNRESOLVED_WEIGHT_EVENT`, `EVIDENCE_LIMIT_EXCEEDED`, `INCONSISTENT_INVENTORY`, `WEIGHT_POLICY_UNAVAILABLE`, `SECTION_WEIGHT_CAPACITY_EXCEEDED`, `STABLE_READING_UNAVAILABLE`, `UNSAFE_READING_EVIDENCE`, or `WEIGHT_MISMATCH`.

For final confirmation, POST accepts uncompressed UTF-8 JSON up to 8 KiB with exactly `readingId` (UUID), `presentCopyIds` and `reviewedReadingIds` (arrays of at most 32 distinct UUIDs, order-independent, empty allowed), `physicalInventoryConfirmed` (literal true), and `snapshotToken` (64 lowercase hexadecimal characters from an eligible preview). The token binds the previewed inventory, loans, sensor, baseline, readings, events and weight policy. It is a change detector. Eligibility and exact sets are checked again under locks.

```json
{
  "readingId": "11111111-1111-4111-8111-111111111111",
  "presentCopyIds": [],
  "reviewedReadingIds": [],
  "physicalInventoryConfirmed": true,
  "snapshotToken": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
}
```

The selected reading must be the newest observation from the current configured, effectively online sensor. It must be stable, queued, fresh within 120 seconds, and safe for its sequence and timestamps. Both measurement and receipt must strictly follow prior verification and all applicable boundaries for the hold, failed registration, borrowing cancellation, event disposition, and latest historical review. Its measured weight must be within the configured noise tolerance of the exact sum of available copies. The operator verifies copy identities. No borrowings, copy assignments, statuses, registered weights or events are changed. Open events must be resolved separately. Review explicitly covers other queued and review-required readings and unanchored processed evidence. Reviewed queued or unsafe readings become `ignored` with individual audits and cannot become trusted ordering references. Reviewed processed readings retain their status and are acknowledged by audit. The selected reading becomes `processed` and the verified baseline. All records remain available. Measurements delayed from before the reconciliation boundary require review.

Success returns 200 with `sectionId`, `requiresReconciliation: false`, `baseline` (reading UUID, exact weight and verification timestamp), `presentCopyIds`, and `reviewedReadingIds`. Invalid inputs return 400, invalid authentication 401 with Bearer challenge, and unknown sections 404 `SECTION_NOT_FOUND`. Under lock, an already verified section returns 409 `SECTION_NOT_ON_HOLD`, a blocked section returns 409 `RECONCILIATION_BLOCKED` with blocking reasons, a changed preview that remains eligible returns 409 `RECONCILIATION_SNAPSHOT_CHANGED`, and a differing selection returns 409 `RECONCILIATION_SELECTION_MISMATCH`. Retry conflicts with a fresh preview. A retry of a successful POST finds the hold cleared and writes nothing. Contention returns sanitized 503. Audit failure rolls back the entire confirmation. Refresh section, hierarchy, inventory, review and dashboard REST views after success. No SSE is emitted.

#### Historical review when the reading limit is exceeded

When a held section exceeds the final reading limit and has eligible historical evidence, GET adds `historicalReview` with `readings` (the same reading projection as above) and its own `snapshotToken`. The top-level final token remains null while final confirmation is blocked. The batch offers up to 32 queued or review-required readings ordered by receipt time and then reading UUID. It excludes the current sensor's newest observation, trusted baseline references, and readings linked to events or registration sessions. Processed readings retain their status. An active registration prevents batch review. An unresolved event stays open and can still block final reconciliation while unlinked historical readings are reviewed.

Send the same authenticated POST with exactly `operation: "review_history"`, `snapshotToken` (the nested 64-character lowercase hexadecimal token), and `reviewedReadingIds` (all 1–32 distinct UUIDs offered by that token, in any order). The exact offered evidence and its section and sensor context are checked again under locks. Newer arrivals beyond the selected prefix do not invalidate it. Changed selections, protected readings, foreign IDs, or a replay of an applied batch while the hold remains return 409 `RECONCILIATION_SNAPSHOT_CHANGED` without changes. Missing or expired authentication returns 401, malformed fields or duplicate IDs return 400 `VALIDATION_ERROR`, an unknown section returns 404 `SECTION_NOT_FOUND`, a cleared hold returns 409 `SECTION_NOT_ON_HOLD`, an active registration returns 409 `RECONCILIATION_BLOCKED`, and contention returns 503 `SERVICE_UNAVAILABLE`. On an uncertain response, GET again before reviewing another batch.

Success returns 200 with `operation: "review_history"`, `sectionId` (UUID), `requiresReconciliation: true`, `reviewedReadingIds` (sorted UUIDs), `reviewedAt` (UTC timestamp), and `remainingPendingReadings` (integer count of queued and review-required rows in the section, including any protected rows or possible anchor). That count reflects the committed operation's view. The batch records the administrator, previous and new dispositions, and review boundary in the audit log. A failure rolls back both dispositions and audits. The review changes only the selected readings' disposition to `ignored` and appends audits. No SSE is emitted. Refetch the reconciliation preview after each batch.

For example, after a hold accumulates 34 stable readings, the preview can offer the oldest 32 while reserving the newest observation. Review those 32 and POST their UUIDs with the nested token. A successful response leaves two pending readings and keeps the hold. Wait for a new stable reading whose measurement and receipt are after `reviewedAt`, then GET again. Independently confirm the physical inventory against `presentCopies`, acknowledge every reading in the final `readingsToReview`, and POST the unchanged final confirmation body with the new top-level token, fresh reading UUID, exact present-copy UUIDs, and `physicalInventoryConfirmed: true`. If an intervening reading changes that final snapshot, obtain a fresh preview. Only successful final confirmation clears the hold and advances the baseline. Refresh the section, inventory, and dashboard after that confirmation.

Historical review cannot reduce overflow made up of protected or processed readings or event evidence. Those collections retain their fail-closed limit. Repeated historical review never substitutes for resolving an event or verifying physical inventory.

Reconciliation inventory is verified in full. GET accepts `inventoryLimit` from 1 to 32 and the previous page's `inventoryCursor`. `inventoryPage` contains `items` and nullable `nextCursor`. Each item carries `copyId`, `status`, exact `registeredWeight`, and nullable `openBorrowingId`. `inventorySnapshotToken` detects changes to the complete assigned-copy and open-loan set. A stale cursor returns 409 `RECONCILIATION_SNAPSHOT_CHANGED`. `assignedCopyCount` and `expectedPresentCopyCount` describe the complete sets. For more than 32 assigned copies, `inventoryConfirmationMode` is `digest` and the normal small-inventory list fields are omitted.

Final confirmation, physical restoration, and borrowing cancellation can replace the explicit present-copy IDs with `inventorySnapshotToken`, `presentCopyCount`, and `presentCopyDigest`. The client computes SHA-256 from independently confirmed present UUIDs, distinct and lowercase, sorted ascending and joined with LF without a trailing LF. Use lowercase hexadecimal. For cancellation, include the loaned target in the physically confirmed set. Final confirmation returns count and digest in place of IDs in digest mode. It still checks the current final snapshot and fresh reading, and audits the complete confirmed set in bounded records. The preview does not supply an expected digest to echo.

## 4. Book-copy location and LED control API

| Method and path | Access | Purpose |
|---|---|---|
| `GET /copies/{copyId}/location` | Public | Return the physical copy's recorded assignment, status, and verification time when known. |
| `POST /copies/{copyId}/locate` | Public | Request the overhead LED for that copy's section. |
| `POST /admin/sections/{sectionId}/led` | Admin | Queue one bounded maintenance pulse. |

Location and LED requests use `copyId` because a title may have physical copies in different sections. Locate enqueues a command for the recorded assignment. Its receipt confirms queue acceptance only.

For the provisional location read, `sectionId` is the recorded assigned section for every visible copy status, including `borrowed` and `awaiting_borrower_name`. A returned assignment does not establish physical presence. `lastVerifiedAt` requires trustworthy copy-specific verification. The current implementation has no such record, so this field is null. Section measurements and device heartbeats do not verify individual copies. Malformed copy IDs return `400 VALIDATION_ERROR`, and missing or archived copies return `404 COPY_NOT_FOUND`.

```json
{
  "copyId": "11111111-1111-4111-8111-111111111111",
  "book": {
    "bookId": "ab66047c-6e25-41a6-a2ed-9f4fbd76e48b",
    "title": "The Left Hand of Darkness",
    "author": "Ursula K. Le Guin",
    "isbn": "9780441478125"
  },
  "sectionId": "44444444-4444-4444-8444-444444444444",
  "status": "available",
  "lastVerifiedAt": null
}
```

`POST /copies/{copyId}/locate` is bodyless and returns `202 Accepted` with `{ "commandId": "33333333-3333-4333-8333-333333333333", "status": "queued" }`. This is a command receipt, including when a retry reuses an existing command.

### Phase 3 Locate implementation

#### Administrator LED maintenance

`POST /api/v1/admin/sections/{sectionId}/led` requires a Section UUID, administrator Bearer authentication, uncompressed UTF-8 JSON up to 8 KiB, and no query parameters. The exact accepted request is `{"state":"on","durationMs":10000}`. Success returns `202 Accepted` and `{"commandId":"33333333-3333-4333-8333-333333333333","status":"queued"}`. The previously proposed `POST /api/v1/sections/{sectionId}/led` was never implemented. Use `POST /api/v1/admin/sections/{sectionId}/led` for the implemented timed ON pulse.

The controller protocol supports this timed pulse with a 30-second command lifetime. Unsupported maintenance payloads yield `400 VALIDATION_ERROR`. Invalid administrator credentials yield `401 ADMIN_AUTH_REQUIRED` with a Bearer challenge. Missing sections yield `404 SECTION_NOT_FOUND`. Missing or unhealthy LED assignments yield `409 LED_NOT_ASSIGNED` or `409 LED_UNAVAILABLE`. An incompatible outstanding command or potentially illuminated Locate lease yields `409 LED_COMMAND_IN_PROGRESS`. An equivalent queued maintenance pulse reuses its command ID without extending the deadline or writing another audit. The body limit yields `413 PAYLOAD_TOO_LARGE`, contention yields `503 SERVICE_UNAVAILABLE`, and unexpected failures yield `500 INTERNAL_ERROR`.

The administrator, section hierarchy and selected device are locked before preparing a command. A new pulse commits with a `device_command.create` audit snapshot. Polling and acknowledgement retain the existing payload and state machine. HTTP acceptance provides no proof of illumination or shutoff. Responses use `Cache-Control: no-store`. No SSE is emitted. Refresh relevant REST views after success.

The public endpoint takes a physical copy UUID and no request body. Only an `available` copy assigned to a section with a non-retired, effectively `online` LED can queue a command. An LED with missing or stale contact, recorded offline status, or a reported fault cannot queue a Locate request. Freshness follows the heartbeat policy in section 6.

```http
POST /api/v1/copies/11111111-1111-4111-8111-111111111111/locate
```

```json
{
  "commandId": "33333333-3333-4333-8333-333333333333",
  "status": "queued"
}
```

For legacy LEDs, the backend persists a `set_led` command with `{"state":"on","durationMs":10000}` and a 30-second delivery lifetime. A sole equivalent queued command is reused without extending its deadline, even when requested for another copy in that section. An accepted or incompatible unexpired command yields a conflict. Upgraded LEDs use the copy-specific lifecycle below.

### Upgraded Locate LED lifecycle

Set `SMART_BOOKSHELF_LOCATE_LEASE_DEVICE_IDS` to a JSON array of distinct logical LED UUIDs. An unset, empty or invalid list enables no leases. Every configured UUID must belong to a provisioned controller in `SMART_BOOKSHELF_DEVICE_CONTROLLERS`, and the selected device must be a non-retired LED. Case is normalized. Heartbeat health and the optional firmware version are not capability evidence. Cut over only after qualified firmware is installed and verified on the listed LEDs and legacy operations have drained. To revert a device, let lease activity drain before removing it from the list.

Locate uses the unchanged response and creates a 30-second delivery window. A retry can reuse a live lease for the same copy without extending any deadline, provided no borrowing has intervened. Another copy, or the same copy after an intervening borrowing, receives a newer positive safe-integer generation. Generation allocation considers completed and expired ON commands. Maintenance remains the separate 10-second pulse with exclusive ownership. A queued legacy ON prevents upgrading that operation. Device retirement and maintenance also account for leases that may still be illuminated after ON completion.

Polling remains read-only. The heartbeat request and success response remain unchanged. After a successful online heartbeat, the backend independently prepares commands from committed borrowing evidence. The qualifying borrowing is the first verified removal of the exact copy, from its original section, with a matching removal association. Its reading must have been measured and received after the ON completion acknowledgement, and its resolved removal must occur inside the initial lease window. Ambiguous or unacknowledged activity falls back to the local timer. Only the newest generation and its highest prepared revision are eligible for delivery.

The existing `set_led` envelope carries these exact wire payloads:

```json
{"state":"on","mode":"locate_lease","copyId":"11111111-1111-4111-8111-111111111111","generation":42,"durationMs":30000}
```

```json
{"mode":"locate_deadline","targetCommandId":"22222222-2222-4222-8222-222222222222","generation":42,"revision":1,"offAt":"2026-12-12T12:02:20.000Z"}
```

```json
{"mode":"locate_deadline","targetCommandId":"22222222-2222-4222-8222-222222222222","generation":42,"revision":2,"offAt":"2026-12-12T12:00:55.000Z"}
```

```json
{"state":"off","mode":"locate_release","targetCommandId":"22222222-2222-4222-8222-222222222222","generation":42,"revision":2}
```

Revision 0 is the ON command. Its local monotonic timer starts at GPIO application and runs for 30 seconds. Revision 1 replaces that deadline with resolved removal time plus 120 seconds. Revision 1 expires at its absolute `offAt`. Revision 2 is exactly one terminal decision: a confirmed borrowing requests immediate release and expires 30 seconds after confirmation; a verified unconfirmed return sets `offAt` to resolved return time plus 10 seconds and is deliverable until `offAt + 30 seconds`. An overdue terminal update turns OFF a still-active matching lease immediately. An expired or superseded lease is never revived. Retries reuse persisted deadlines and revision slots. Unassociated borrowing creates no LED action.

Acknowledgement still accepts `{"status":"accepted"}`, `{"status":"completed"}`, `{"status":"expired"}`, or `{"status":"failed","failureReason":"superseded"}`, with the existing validation, response and error codes. Lease commands require acceptance before actuation, completion or failure, and expire at the exact delivery boundary. For lease profiles, completion reports ON application, deadline installation or overdue shutoff, or immediate OFF, respectively. A superseded first acceptance yields `409 COMMAND_STATE_CONFLICT`. Accepted and terminal retries do not renew delivery. Maintenance retains its original completion-duration checks. Local fallback without an appropriate acknowledgement provides no physical OFF confirmation.

Upgraded firmware heartbeats and polls every 1–2 seconds while a lease is active. It must serialize actuation, persist its generation high-water mark, boot OFF, and reject older generations or revisions before changing GPIO. Deadline updates require trustworthy UTC conversion to a monotonic timer. An uncertain clock, disconnection, missed deadline, or unacknowledged ON falls back to the installed timer. Debug and simulate the protocol before Arduino rollout. Borrowing and return transactions and their SSE stay independent of LED preparation.

| HTTP status | Error code | Meaning |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Malformed UUID, invalid JSON, or a request body was supplied. |
| 404 | `COPY_NOT_FOUND` | The copy is missing or archived. |
| 409 | `COPY_UNAVAILABLE` | The copy is borrowed or awaiting borrower confirmation. |
| 409 | `LED_NOT_ASSIGNED` | The section has no non-retired LED. |
| 409 | `LED_UNAVAILABLE` | The assigned LED is effectively offline or reporting an error. |
| 409 | `LED_COMMAND_IN_PROGRESS` | An accepted or incompatible unexpired command already targets the LED. |
| 413 | `PAYLOAD_TOO_LARGE` | The JSON request body exceeded the parser limit. |
| 500 | `INTERNAL_ERROR` | Unexpected backend failure. |
| 503 | `SERVICE_UNAVAILABLE` | Temporary database unavailability. |

`202` confirms a stored command and the assignment used to target it. It provides no evidence of LED execution or copy presence. Locate targets only the assigned section. Public section toggles, cross-section lights-off behavior, and maintenance controls still require team decisions.

Public Locate assumes a controlled lab network. Legacy timed pulses can reuse an equivalent queued command for the section without extending its deadline. An incompatible unexpired queued or accepted command blocks a new pulse. For an upgraded LED, Locate can reuse the latest eligible command for the same copy without extending a deadline. Locating a different available copy on the same LED, or locating the same copy again after an intervening removal and return, can create a higher generation while older rows are still unexpired. Supersession and expiry affect delivery eligibility. Older rows remain stored. The newest generation and its highest prepared revision govern lease delivery, and the backend and firmware guards protect newer leases from stale commands. These protections impose neither a request-rate limit nor a strict bound on outstanding or retained command records. Command accumulation is a non-blocking limitation in the controlled university lab. Agree on a request-rate or command-creation limit before wider deployment.

**Unapproved proposals.** Current LED output and per-command frontend status are unavailable in the public reads. For live output, consider an optional LED-only report on the authenticated heartbeat, sampled from the controller's output state after local timeout logic. Acknowledgement can corroborate that firmware reported completing a timed operation. Output can change independently afterward. Persist a reported output state, its own server receipt time, and an ordering value only if the team approves a durable live output read. Missing or stale reports should produce `unknown`; connectivity or command state should never supply a substitute.

For frontend Locate progress, consider a read keyed by the command ID returned by Locate. Expose a minimal status and deadline for that command, with an effective expired state for a queued or accepted row past the deadline. Avoid publishing section command history or hardware diagnostics. The same representation could be used after refresh or reconnect and with a future `command.status_changed` event. Both interfaces are proposals and are not implemented.

An additive bookcase device summary, direct public section toggles, cross-section lights-off behavior, administrator all-off controls, and real-time notifications also remain unimplemented pending agreement on scope, access, and client behavior.

## 5. Weight events, borrowing confirmation, and public history

| Method and path | Access | Purpose |
|---|---|---|
| `GET /borrowings/pending` | **Public** | Retrieve outstanding removal detections, including unique pending borrowings and unresolved removal candidates. Persists in the shared database across refresh/reconnect. |
| `POST /weight-events/{weightEventId}/select-copies` | Public | Select one persisted combination of physical copies for an ambiguous removal. Implemented. |
| `POST /borrowings/{borrowingId}/confirm` | Public | Add the mandatory borrower name to the existing pending borrowing. |
| `GET /borrowings/{borrowingId}` | Public | Read a borrowing lifecycle record. |
| `GET /borrowings/history` | Public | Read public borrowing history; supports `copyId`, `from`, `to`, `limit`, and `cursor`. |
| `POST /admin/weight-events/{weightEventId}/resolve` | Admin | Select an offered removal or original-section return, confirm restored inventory, or dismiss an invalid detection. |
| `POST /admin/borrowings/{borrowingId}/cancel` | Admin | Cancel an erroneous borrowing after verifying the copy is physically present. |

### Administrator borrowing cancellation

`POST /api/v1/admin/borrowings/{borrowingId}/cancel` requires an administrator Bearer token, a Borrowing UUID, no query parameters, and uncompressed UTF-8 JSON up to 8 KiB. Responses use `Cache-Control: no-store`. The explicit-ID request accepts exactly these fields:

```json
{
  "reason": "incorrect_borrowing",
  "readingId": "11111111-1111-4111-8111-111111111111",
  "presentCopyIds": ["22222222-2222-4222-8222-222222222222"],
  "physicalInventoryConfirmed": true
}
```

`reason` is the literal `incorrect_borrowing`. Supply a reading UUID and literal true. Confirm either 1–32 distinct `presentCopyIds` or replace that field with `inventorySnapshotToken`, positive `presentCopyCount` and `presentCopyDigest` as specified under administrator section reconciliation. Include the restored target in both the count and the canonical digest. For more than 32 present copies use the digest form. Copy order and UUID letter case do not affect replay. To prepare the request, use the existing Section hold action, then obtain a fresh observation and the existing reconciliation preview. Use its candidate reading and add the target copy to the preview's recorded present-copy set only after physically verifying the exact set. A preview with a weight mismatch can be expected because the open loan still excludes the target copy. The cancellation transaction independently checks the hypothetical inventory with the target included.

The open loan must be pending or confirmed, with a consistent copy in its original removal section and resolved removal evidence. The section must have a current timed administrative hold. An explicit hold request can establish this evidence on an already-held section with an open loan. Repeating an established hold does not move its boundary. The latest candidate must be stable, queued, trustworthy, and fresh within 120 seconds on the current configured online sensor. Its measurement and receipt must follow the hold, removal, and applicable confirmation boundaries. Reconciliation's limits and evidence checks apply, including consistent inventory and loans, a measured total within the configured noise tolerance, and no active registration or unresolved event. An absent copy or a different set of equal weight does not qualify.

Success returns 200 with `borrowingId`, `copyId`, `sectionId`, `removalEventId`, `lifecycleStatus: "cancelled"`, UTC `removedAt`, nullable UTC `confirmedAt`, `returnedAt: null`, `returnEventId: null`, UTC `cancelledAt`, `cancelledByAdminId`, `cancellationReason`, `readingId`, sorted `presentCopyIds`, `copyStatus: "available"`, and `requiresReconciliation: true`. In digest mode the same receipt replaces `presentCopyIds` with integer `presentCopyCount` and lowercase SHA-256 hexadecimal `presentCopyDigest`. The receipt omits `inventorySnapshotToken`. The receipt describes the committed cancellation. The transaction preserves the name and removal history, records an audit with the before and after loan and copy statuses and the verified evidence, and keeps the hold. Reconcile separately using a new observation both measured and received after cancellation. No baseline is advanced and no reading is consumed by cancellation. Refresh borrowing, pending, inventory, section, and reconciliation REST views. No SSE is emitted.

After authentication and body validation, the transaction checks resource existence, then committed replay or loan eligibility, then administrative hold and current evidence. Errors are 400 `VALIDATION_ERROR`, 413 `PAYLOAD_TOO_LARGE`, 401 `ADMIN_AUTH_REQUIRED` with a Bearer challenge, 404 `BORROWING_NOT_FOUND`, 409 `BORROWING_CANCELLATION_CONFLICT` for incompatible loans, evidence or retries, and 503 `SERVICE_UNAVAILABLE` for contention. An identical audited replay returns the same 200 receipt without rechecking live inventory or writing. Keep the original reading, reason and confirmation mode. Digest retries must match the committed count, digest and original inventory snapshot token, even if a newer preview is available. Legacy explicit-ID lists remain replayable. Older digest-only audits lack the count and snapshot and return 409. Audit failure rolls back the cancellation.

Weight events have a separate `resolutionStatus`: `awaiting_candidate_selection`, `unmatched`, `awaiting_admin_resolution`, `resolved`, or `dismissed`. Weight matching evaluates both individual registered weights and combinations of weights for multiple physical copies. A weight event can therefore identify multiple copies. If exactly one combination matches, it can be resolved automatically; if more than one combination matches, the event is ambiguous and the system must not guess. Public users can select the correct candidate combination for an ambiguous **removal**; this is not an inventory correction. Administrative corrections remain admin-only. An open borrowing is one whose `returnedAt` is null and whose lifecycle is `awaiting_borrower_name` or `borrowed`; at most one such record may exist per `copyId`.

For a uniquely matched removal combination, create one pending borrowing record per detected physical copy, all linked to the same `weightEventId` and `removedAt`; change each copy's status to `awaiting_borrower_name`. For an ambiguous removal, the public selects one matching combination; resolving the event then creates one pending borrowing record per selected copy. Each copy can have only one open borrowing at a time. Confirmation requires a non-empty `borrowerName`, updates the existing record, sets `confirmedAt`, and changes that copy's status to `borrowed`. It must not create another borrowing.

`POST /borrowings/{borrowingId}/confirm` is implemented as a public write. Supply a borrowing UUID, no query parameters, and an `application/json` object containing only `borrowerName`. Surrounding whitespace is trimmed. Unicode names are supported. Blank names, control characters, bidi formatting controls, and names above the provisional limit of 120 Unicode code points are rejected with `400 VALIDATION_ERROR`. The development name is self-reported, and public deployment requires privacy approval.

Confirmation takes the same transaction-scoped advisory lock as weight resolution, then the section and sensor locks and deterministic inventory locks. The transaction verifies the original resolved removal and copy association, and commits the server timestamp, name, and both status changes together. A fresh confirmation defers while queued readings, unresolved events, unsafe sensor evidence, active registration, or reconciliation make the ordering uncertain. A return that commits first closes the pending loan as usual. A later valid return closes a confirmed loan as `returned`. The database can enforce ordering against persisted evidence. Readings that have yet to arrive remain a live hardware integration limitation.

Automatically process a return only if the matching copy (or uniquely matched combination of copies) is unambiguous **and** the weight increase is detected in each copy's original assigned section. If a copy appears to return in another section, flag the event for review, leave the borrowing open, and do not change the copy status or assigned `sectionId`. Ambiguous or unmatched returns also require review and must not automatically change copy status.

If a uniquely matched copy returns to its original section before the borrower name is supplied, the backend automatically closes the existing pending borrowing, preserves `removedAt`, leaves `confirmedAt` null, sets `returnedAt`, and changes the copy status to `available`. The lifecycle value for that record is `returned_unconfirmed`. For a confirmed loan, a matching return in the original section sets `returnedAt`, closes the borrowing, and changes the copy to `available`; its `sectionId` remains unchanged. Borrowing lifecycle values are not BookCopy statuses.

`GET /borrowings/pending` is implemented as a public, read-only feed under `/api/v1`. Its response and pagination conventions remain provisional for team review. The feed reads durable PostgreSQL records and works after refresh or reconnect. It includes one `type: "borrowing"` item per open copy awaiting a borrower name, plus `type: "weight_event"` items for removals in `awaiting_candidate_selection`, `unmatched`, or `awaiting_admin_resolution`. Public borrowing history and its borrower-name policy are separate from this feed.

The only query parameters are `limit` (integer from 1 to 100, default 20) and `cursor` (opaque continuation returned by this endpoint). The feed sorts by `removedAt` descending, then places borrowings before weight events for equal timestamps, then sorts by the item UUID ascending. The event time is the persisted reading's measurement time. `nextCursor` is null at the end of the feed. A page reads one database snapshot. Start again from page one on refresh, reconnect, or a relevant mutation because membership can change between requests. Unsupported or repeated query parameters, invalid limits, and malformed cursors return `400 VALIDATION_ERROR` in the shared error envelope.

Only `awaiting_candidate_selection` events with valid persisted evidence expose candidate combinations. Review-only or inconsistent evidence has `candidateCombinations: []`. The client should offer a selection action only when the status and the nonempty list both permit it. Candidate snapshots describe the options persisted at detection. The implemented selection endpoint revalidates eligibility and candidate evidence. This read leaves inventory, readings, events, borrowings, and the processing queue untouched.

`GET /borrowings/{borrowingId}` is implemented as a public, read-only lookup. Supply a borrowing UUID with no query parameters. It returns `200 OK` and `Cache-Control: no-store` for any existing lifecycle, including archived copies. A malformed UUID or unsupported query returns `400 VALIDATION_ERROR`. A valid UUID with no borrowing returns `404 BORROWING_NOT_FOUND`.

The provisional detail response includes the original removal event ID as `weightEventId`, current catalog metadata, and the stored lifecycle values. It includes `awaiting_borrower_name`, `borrowed`, `returned`, `returned_unconfirmed`, and `cancelled`. Missing names and timestamps remain null. The response omits internal cancellation and archive fields, historical location, and the return event ID. The development contract exposes the stored, self-reported borrower name. Obtain team privacy approval before deploying public borrower-name visibility.

`GET /borrowings/history` is implemented as a public, read-only list of borrowing records in all five lifecycle statuses, including archived copies. Unresolved events without loans do not appear. Each item uses the borrowing details projection and current catalog metadata. The development borrower-name policy and deployment privacy requirement also apply here. Responses use `Cache-Control: no-store`.

The provisional filters are `copyId` (physical copy UUID), `from` (inclusive) and `to` (exclusive) on `removedAt`, plus `limit` (1–100, default 20) and `cursor`. Dates require a valid calendar timestamp written as `YYYY-MM-DDTHH:mm:ss[.SSS]Z`, with one to three fractional digits if supplied and uppercase `Z`. When both bounds are present, `from` must precede `to`. Unsupported or repeated query parameters, invalid ranges, and invalid or mismatched cursors return `400 VALIDATION_ERROR`.

History sorts by `removedAt` descending, then `borrowingId` ascending. Continue with the opaque `nextCursor` and the same normalized filters. You may change the page size. Each page reads a single database snapshot, and records can change between requests. Restart at page one after relevant changes. An empty result, including one for an unknown valid copy UUID, returns `200 OK` with `{"items":[],"nextCursor":null}`.

## 6. Hardware weight readings and device commands

Hardware messages go through the shared backend. The implemented HTTP interface authenticates provisioned controller credentials. The production transport choice, live retry policy, and credential provisioning and rotation require team approval. MQTT remains a proposal. Devices never connect directly to the database.

| Implemented operation | Access | Purpose |
|---|---|---|
| `POST /devices/{deviceId}/readings` | Device-authenticated | Persist a weight-sensor submission and report its processing disposition. |
| `POST /devices/{deviceId}/heartbeat` | Device-authenticated | Report device liveness and firmware/device health. |
| `GET /devices/{deviceId}/commands` | Device-authenticated | Poll pending commands if required by the selected transport. |
| `POST /devices/{deviceId}/commands/{commandId}/ack` | Device-authenticated | Acknowledge command result when using HTTP. |

`POST /api/v1/devices/22222222-2222-4222-8222-222222222222/readings` with the controller Bearer credential and `Content-Type: application/json`. The path device in this fixture is a weight sensor. Substitute actual provisioned UUIDs, IDs, and a fresh timestamp when sending a reading.

```json
{
  "readingId": "device-01-1042",
  "deviceId": "22222222-2222-4222-8222-222222222222",
  "sectionId": "44444444-4444-4444-8444-444444444444",
  "sensorId": "sensor-a",
  "weightGrams": 846.2,
  "stable": true,
  "sequence": 1042,
  "measuredAt": "2026-12-10T12:00:00Z"
}
```

Every section reading comes from its one assigned weight sensor. The planned matching workflow compares stable readings to a verified baseline and evaluates individual registered weights and combinations. A reading identifies a possible weight event and provides no copy identity by itself.

### Phase 4 weight-reading ingestion

The HTTP request, bounds, ordering and receipt below are provisional pending hardware-team confirmation. Send the controller bearer token and JSON to `POST /api/v1/devices/{deviceId}/readings`. The path and body UUID must identify the same active logical weight sensor. The submitted `sectionId` and `sensorId` must match its live provisioning. The message and sensor identifiers use 1–128 characters, starting with an ASCII letter or digit and allowing letters, digits, dot, underscore, colon and hyphen thereafter. All fields in the request example above are required. Unknown fields are rejected.

- `weightGrams` is a nonnegative plain JSON decimal literal with up to three fractional digits and nine whole-number digits, without an exponent. The service validates the original literal and persists the exact decimal. Each section's configured capacity governs evidence eligibility. `SMART_BOOKSHELF_WEIGHT_CAPACITY_GRAMS` supplies the legacy fallback and defaults to `20000` grams for local testing. Physical capacity and precision require hardware calibration.
- `readingId` in the request is an opaque hardware message ID and is stored as `deviceMessageId`. The server generates an independent UUID for the persisted reading. `sequence` is a plain nonnegative JSON safe integer, stored as PostgreSQL BigInt. The first accepted reading for a logical device may start at any valid sequence. Later new submissions must be contiguous, including unstable or review-required readings. A gap or reuse of a sequence with a different message is rejected before persistence.
- `measuredAt` uses UTC with a trailing `Z` and up to three fractional-second digits. `receivedAt` is the server receipt time. The provisional window includes reports up to 120 seconds old and 5 seconds ahead. A structurally valid new message outside that window, or older than the last trustworthy sensor timestamp or current section observation, is stored as `review_required`. It consumes its sequence, leaves the last trustworthy observation and baseline intact, and sets `requiresReconciliation`. A later trustworthy observation may refresh the observed weight while reconciliation is still required. Equal timestamps are allowed when sequence advances.
- A timely, ordered stable reading is `queued` and ordinarily updates the latest measured section weight and its timestamp. A timely, ordered unstable reading is `ignored` and leaves that measurement unchanged. During an audited active registration, a timely stable reading is queued for authenticated registration review and leaves the section measurement and baseline unchanged. Stable readings from legacy active registrations without a start audit remain `review_required`. Late observations from a completed registration interval are `review_required` and set a reconciliation hold. Active registration alone does not set that flag.

`201 Created` returns the durable receipt:

```json
{
  "readingId": "55555555-5555-4555-8555-555555555555",
  "deviceMessageId": "device-01-1042",
  "processingStatus": "queued",
  "receivedAt": "2026-12-10T12:00:00.250Z"
}
```

An identical, still-authorized retry returns `200 OK` with the original UUID and receipt timestamp and the current processing status, even after the freshness window. Resend the original payload after a timeout or temporary failure. Persist unacknowledged messages and the sequence counter across reboot, and resend missing messages before newer messages. If continuity cannot be restored, stop the affected stream and contact an administrator. The backend does not automatically reset the stream or its sequence counter. Ingestion leaves the verified baseline, heartbeat, inventory, and borrowing state unchanged and creates no events or confirmed associations.

An administrator uses `GET /api/v1/admin/sections/{sectionId}/reconciliation` to preview evidence and `POST /api/v1/admin/sections/{sectionId}/reconciliation` to review an offered backlog batch or confirm final reconciliation. These routes require an administrator session. Controller credentials only authorize scoped hardware operations. Historical review accepts up to 32 eligible readings per batch, preserves measurements and sequence history, and keeps the section on hold. Ordinary processing can resume only after final confirmation with fresh, trustworthy sensor evidence and verified physical inventory. Protected or processed readings and event evidence retain their [reconciliation review limits](#administrator-section-reconciliation).

A protocol-valid reading above the section's effective safe weight is stored as `review_required`, consumes its next contiguous sequence, and sets or retains the hold. It gets the existing 201 receipt and identical 200 retry. It never advances trusted weight or baseline. Invalid numeric messages consume no sequence. When a sensor is saturated and cannot supply a representative number, report the existing error heartbeat and send no invented measurement. An accepted sensor error holds the section even after an online heartbeat. After unloading, retry any uncertain payload unchanged, then submit fresh trustworthy evidence and complete administrator reconciliation. Cancel an interrupted physical registration with `incorrect_placement` after removing the unregistered item. Configured limits do not establish physical overload protection or verified sensor ratings.

| HTTP status | Error code | Meaning |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Malformed UUID, body, timestamp, weight literal, or sequence. |
| 401 | `DEVICE_UNAUTHENTICATED` | Missing or invalid bearer credential. |
| 403 | `DEVICE_FORBIDDEN`, `DEVICE_TYPE_UNSUPPORTED` | Device outside controller scope or ineligible device type. |
| 404 | `DEVICE_NOT_FOUND` | An authorized device is missing or retired. |
| 409 | `DEVICE_ASSIGNMENT_CHANGED`, `SENSOR_NOT_CONFIGURED` | Section or source ID mismatch, or missing configured sensor ID. |
| 409 | `READING_ID_CONFLICT`, `READING_SEQUENCE_CONFLICT`, `READING_SEQUENCE_GAP` | Conflicting message reuse, sequence already consumed, or missing preceding submission. |
| 413 | `PAYLOAD_TOO_LARGE` | JSON parser size limit exceeded. |
| 500 / 503 | `INTERNAL_ERROR` / `SERVICE_UNAVAILABLE` | Unexpected backend failure, temporary database unavailability, or invalid provisioning/capacity configuration. |

An accepted `review_required` receipt is durable evidence for review. A rejected request creates no reading.

The controlled HTTP integration harness sends the existing authenticated payload through the reading endpoint, restarts the test HTTP backend with PostgreSQL intact, and explicitly invokes the internal queue. For a test-only verified 1,400 g baseline and available 350 g, 450 g and 600 g copies, readings 41–43 at 1,050 g, 600 g and 950 g produce two removals and one return. The 350 g copy ends available with a `returned_unconfirmed` borrowing. The 450 g copy has an open `awaiting_borrower_name` borrowing and the 600 g copy remains available. The final baseline is 950 g. The harness verifies the receipts, database records and inventory reads. See [running the HTTP integration harness](../software/backend/README.md#controlled-http-integration-harness).

The harness simulates discarding an acknowledgement and replaying the original controller payload. It tests HTTP and database behavior. Arduino power-loss durability, calibrated stability and cross-sensor progress remain unverified. A progress marker is a proposal pending team confirmation. Live ingestion does not invoke queue processing.

The [interactive hardware simulator](../software/backend/README.md#interactive-hardware-simulator) serves the same API on loopback with a disposable database. Terminal commands generate simulated total weights and submit the existing authenticated payload without copy identities. The simulator invokes the internal queue after a valid receipt. Simulated physical presence and the database’s matching decision are shown separately. Ordinary server startup and real-hardware ingestion are unchanged.

### Phase 4 internal weight-change classification

The backend has a read-only internal classifier. Ingestion does not call it. It compares a selected persisted stable `queued` reading against the verified baseline, independently of the section's latest observed weight. The baseline must have complete verification metadata, agree with its stable source reading in weight and time, and come from the same currently assigned sensor and section. A `review_required` baseline needs completed registration evidence with a matching after-reading and weight. When the baseline is linked to a weight event, the event must be resolved and have corresponding copy associations and borrowing history.

The classifier returns `no_change`, `possible_removal`, `possible_return`, or `blocked` with an internal reason. It blocks sections with a missing or invalid baseline, reconciliation required, an active registration, or an unresolved weight event. It also checks reading assignment, status, registration linkage, earlier queued or review-required readings, and persisted sequence and timestamp continuity. It does not expire an already-queued reading based on current wall-clock age.

The signed delta is calculated with exact decimal arithmetic. An absolute delta at or below `SMART_BOOKSHELF_WEIGHT_NOISE_GRAMS` is `no_change`; larger negative and positive deltas are `possible_removal` and `possible_return` respectively. The default `5` grams is provisional and separate from the separately configured copy matching tolerance. The classifier preserves the baseline across small changes and does not consume any reading. It identifies no copy and makes no lifecycle updates.

Future processing must evaluate these gates again in the section-first transaction that creates events and applies any changes. The classifier's result is relative to that transaction's view. Registration remains separate and uses `afterWeightGrams - beforeWeightGrams` to determine a new copy's registered weight.

### Phase 4 internal candidate matching

The read-only matcher calls the verified-baseline classifier in the same Prisma transaction. Only `possible_removal` and `possible_return` enter candidate search. No new HTTP route invokes this service. The target is the absolute signed delta from the selected persisted reading.

- Removal candidates are available physical copies assigned to the detecting section, with positive finite registered weights and no open borrowing. Inconsistent copy and loan state blocks the request.
- Return candidates are all physical copies with consistent open pending or confirmed borrowings across the installation. A candidate's copy assignment must agree with the section of its resolved removal event. Section-local, foreign, and mixed-section combinations compete in the same search. A single foreign or mixed combination is a suspected wrong-section return and requires review. A local candidate qualifies for future resolution only if it is the sole match in the complete search.
- `SMART_BOOKSHELF_WEIGHT_MATCH_GRAMS` uses nonnegative plain decimal grams with up to three fractional digits and nine whole-number digits, with a provisional default of 5 g. It is separate from the noise threshold. A combination matches when the absolute difference from the target is at most this tolerance. The search uses exact stored weights without rounding them to the tolerance's precision.
- Copy UUIDs determine search order. Each nonempty subset uses each physical ID at most once. Limits are provisionally 24 eligible copies, 100,000 explored states, and 64 retained combinations. Exceeding any limit yields `search_limit_exceeded` with `searchComplete: false`. Any retained combinations are partial evidence and must not be used for automatic resolution or presented as a complete candidate list.

For an 800 g removal with registered weights of 350, 450, and 600 g, the 350 + 450 g pair is unique. If the third copy weighs 800 g, it competes with the pair and the result is ambiguous. Equal-weight copies remain separate candidates even for the same title. A complete search with no matching combination returns `unmatched`. Weight evidence by itself does not verify physical identity.

The internal result includes candidate copy UUIDs, total registered grams, and absolute difference from the target. For return matches it indicates local, foreign, or mixed-section membership. The atomic resolvers validate inventory and loans again before confirming copy associations and committing a unique removal or a sole local return. A complete ambiguous removal can map to `awaiting_candidate_selection`. Ambiguous returns, suspected wrong-section returns, and incomplete searches require `awaiting_admin_resolution`. A complete unmatched significant change can map to `unmatched`. A blocked gate alone does not establish a weight event.

### Phase 4 internal unique-removal resolution

The internal resolver accepts a section and persisted reading ID. It runs the existing matcher inside one Prisma transaction. A complete, unique removal creates one resolved event, its confirmed copy associations, and one pending borrowing per matched physical copy. Each matched copy moves from `available` to `awaiting_borrower_name`. Borrower names, confirmation timestamps, and return fields start null. The event stores the sole candidate combination as a list of physical copy summaries with `copyId`, `bookId`, and `title`. Confirmed associations are separate rows.

The event records the verified baseline as the previous weight and the selected reading as its current weight. `removedAt` uses that reading's measurement time. The server uses one resolution timestamp for `detectedAt`, `resolvedAt`, and `baselineVerifiedAt`. It defers a future-skewed reading until that timestamp can be at or after both measurement and receipt. The selected reading becomes `processed`, and the verified baseline uses its actual weight and reading ID. A newer stable observation remains intact.

The transaction locks the section, active sensor, selected reading, all copies in the section by UUID, then their borrowing rows by UUID. It runs matching after obtaining those locks and rechecks the winning copies before writing. Busy inventory locks defer resolution without waiting, including when a concurrent Locate request holds a copy lock. Future registration, borrowing, and inventory writers must use the same section-first protocol. Future moves must lock both sections in consistent UUID order before inventory. Required mutation failures roll back the entire transaction.

The reading's unique event relationship and the existing copy and borrowing uniqueness rules prevent duplicate writes. A retry of a consistent resolved removal returns `already_resolved` with its original event and copy IDs. Inconsistent history is blocked. Ambiguous, unmatched, incomplete, and blocked removal results leave records unchanged. The service is internal and live ingestion does not call it.

### Phase 4 internal unique original-section return resolution

The return resolver runs the existing classifier and matcher inside one Prisma transaction. It applies only a complete, unique local combination. Each winning copy must still be assigned to the detecting section and have exactly one eligible open borrowing with the matching lifecycle state. The original removal must be resolved, belong to that same section, and have a confirmed association for the physical copy. The installation-wide lookup also treats missing confirmed removal associations on candidate loans as inconsistent inventory. Foreign-only, mixed-section, ambiguous, unmatched, and incomplete results leave records unchanged. Weight provides candidate evidence and cannot verify physical identity.

The transaction writes one resolved return event and one confirmed copy association per matched copy. It closes the existing confirmed loans as `returned` and pending loans as `returned_unconfirmed`. It preserves borrower names, removal and confirmation times, original removal events, and copy assignments. A combination may contain both loan types. The copies become `available`, the reading becomes `processed`, and the verified baseline advances to the selected measured weight. The latest observed weight and timestamp stay intact.

`returnedAt` uses measurement time and must be at or after removal and, for a confirmed loan, confirmation. An earlier time blocks resolution. Event and baseline verification timestamps use server resolution time. A future-skewed reading defers until verification time can be at or after measurement and receipt. Failure rolls back the full operation. A consistent retry uses the original `returnEventId` relationships and returns `already_resolved` without closing a newer borrowing or changing the baseline.

Both resolvers acquire the same transaction-scoped PostgreSQL advisory lock before section, sensor, reading, and local inventory locks. The lock prevents a removal or return in another section from changing the eligible loan set during matching. For a unique local return, direct and queue-driven resolution both acquire the other section locks without waiting and apply the foreign evidence checks below. Advisory contention is bounded, and busy local copy or borrowing locks defer without waiting, including locks held by Locate. Unrelated inventory reads and ordinary ingestion do not acquire this advisory lock. Borrower confirmation and candidate selection use the same advisory lock before section locks. Future registration and administrative writers that affect detection eligibility must follow that lock protocol.

Serializing these writes does not establish physical sequence across sensors. An unresolved or not-yet-processed removal elsewhere could add a plausible candidate after a return is matched. Keep live processing disabled until that condition is addressed or conservatively handled. The matching limits and calibration thresholds remain provisional.

### Phase 4 internal unresolved event persistence

`recordUnresolvedWeightEvent` runs the classifier and matcher under the same advisory and section-first locks as removal and return resolution. It records a significant eligible reading according to its match result:

| Match result | Stored resolution status |
|---|---|
| Complete ambiguous removal | `awaiting_candidate_selection` |
| Complete unmatched removal or return | `unmatched` |
| Ambiguous return, or a sole foreign or mixed-section return | `awaiting_admin_resolution` |
| Incomplete search in either direction | `awaiting_admin_resolution` |

The event stores the verified baseline, the selected reading's measured weight, and the exact signed delta. `detectedAt` uses server time at or after measurement and receipt. A future-skewed reading defers until then. `resolvedAt` is null. Complete candidate lists retain deterministic nested arrays of physical copy summaries with `copyId`, `bookId`, and `title`. Return summaries add `originalSectionId` for internal review. The event's `sectionId` is the detecting section. Unmatched and incomplete searches record an empty array. Incomplete searches never expose a partial list for selection. The schema has no separate review-reason field. Specific search-limit reasons are not durable.

Recording an event marks its source reading `processed`, meaning detection is complete and the event is durable. Resolution is tracked separately by the event status. No confirmed associations, inventory changes, loan changes, baseline advancement, or observation changes occur. A consistent replay returns `already_recorded` with the original event ID and status. Replays preserve candidate evidence and timestamps. Unique matches, insignificant changes, and blocked conditions leave records unchanged. Baseline, inventory, and continuity problems must be addressed before matching can proceed.

Later readings can still queue and update the latest trustworthy observation. The unresolved event blocks normal matching against the held baseline. Fresh writes through direct resolvers and the queue also reject unanchored processed evidence and queued evidence from another sensor assignment. Public candidate selection is implemented in Phase 5. Administrative resolution and reconciliation remain Phase 6 work.

### Phase 4 internal ordered queue processing

The backend explicitly invokes `processWeightQueue` in controlled runs. It accepts a list of 1–100 section UUIDs and a successful-reading budget of 1–100 (default 20). It visits unique section IDs in UUID order and selects the earliest queued sequence from the active sensor under lock. A queued reading from another assignment blocks the stream. Each processed reading commits independently. The summary contains committed dispositions and per-section blocked, deferred or failed outcomes. `drained` means the selected streams had no eligible queued work left when checked, `stalled` means at least one stream stopped without reaching the budget, and `budget_exhausted` makes no claim about remaining work. Each stopped section gets one attempt per invocation after its last successful reading.

Stable changes within the noise tolerance are marked `processed` without creating events or changing copies, loans, the verified baseline, or the latest observation. A 750 g baseline therefore yields no change at 748 g and 746 g, followed by a −10 g change at 740 g with the provisional 5 g tolerance. Complete unique matches use the existing atomic resolution paths. Ambiguous, unmatched, wrong-section and incomplete results use the existing unresolved event path. An unresolved event stops its section and leaves later readings queued. Active registration and unsafe baseline or sequence provenance block ordinary processing. Safe replay requires an operator-verified anchor covering any earlier meaningful processed reading, current sensor provenance, continuity and no outstanding reconciliation or unresolved event. The processor preserves the reconciliation flag. Keep the noise tolerance fixed for a backlog because no-change history stores the disposition as `processed` without a separate reason.

For a complete unique local return, the resolver holds the shared resolution advisory lock and takes the remaining section locks in UUID order without waiting. It checks for foreign unresolved removals, unreviewed evidence, populated sections without an active sensor, unsafe baselines or registration in active foreign streams, and processed evidence beyond their verified anchors. Foreign queued readings still block unless each affected stream can be proven non-conflicting. The normal classifier must classify the foreign head as unchanged against its verified baseline, or the existing complete global search must prove a unique return to that observation's own section, with eligible loans, valid chronology and no copies in common with the local return.

The proof checks every reading of that sensor from the head through its last queued observation. It requires a contiguous sequence, the same assignment, ordered trustworthy timestamps, and no event or registration links in the tail. Each queued observation must be stable and within the existing noise tolerance of the fixed reference. That reference is the matched return weight when the return is still queued, or the verified baseline for a stream whose head is unchanged. An already ignored unstable observation may bridge the sequence without contributing a weight match. Small successive changes never move the reference. PostgreSQL checks the full tail without copying a list of tail rows into the application or truncating it to a fixed number of readings. The existing matching bounds, at most 24 foreign stream proofs per attempt, and transaction limits still apply.

The proof does not change foreign readings, baselines, or loans. The ordinary queue processes those readings in their own transactions and may need several invocations to exhaust its work budget. If stable traffic exhausts the budget in an earlier section, invoke the controlled queue for the other section explicitly. Gaps, meaningful tail changes, incomplete or ambiguous matches, contention, and other unsafe evidence still defer the return. Retry transient contention. If a tail is genuinely unsafe, stop the affected streams, resolve any recorded events, and verify or physically restore the recorded inventory before using the existing hold and reconciliation workflow. Correctly returned books from still-open loans may need to be removed again to restore the recorded inventory before retrying the physical return. Administrator selection for an ambiguous return still defers on any foreign queued reading. Ingestion shares the section lock and cannot change the proof before commit. Future writers that alter section assignments, loans, inventory or baseline provenance must coordinate with these locks.

The gate covers evidence already in PostgreSQL. Cross-sensor physical order still needs team-approved clock uncertainty, durable sequence and device-restart rules, delayed delivery and gap recovery, and a trustworthy per-sensor progress bound before automatic live processing. Neither the reading endpoint nor a worker invokes this service.

```json
{
  "deviceId": "22222222-2222-4222-8222-222222222222",
  "firmwareVersion": "1.0.0",
  "status": "online",
  "reportedAt": "2026-12-10T12:00:00Z"
}
```

`POST /devices/{deviceId}/heartbeat` responds with `200 OK`, for example `{ "deviceId": "22222222-2222-4222-8222-222222222222", "receivedAt": "2026-12-10T12:00:01Z" }`.

**Phase 3 heartbeat implementation, provisional pending hardware-team confirmation.** Send `Authorization: Bearer <controller-token>` and `Content-Type: application/json`. The path and body use the same logical device UUID. A private credential belongs to one physical controller and authorizes only its provisioned logical device IDs. A controller reports each logical sensor or LED independently. Only `online` and `error` are accepted reports. Unknown fields are rejected. Optional `firmwareVersion` accepts 1–64 ASCII letters, digits, or `.+_-` characters, starting with a letter or digit. It is validated without persistence.

A logical UUID listed under more than one controller credential is authorized under every listed credential. Avoid unintended overlaps. Use a single logical device owner for normal provisioning and confirm any required overlap policy before enforcing exclusivity.

`reportedAt` uses UTC with a trailing `Z` and up to three fractional-second digits. Reports more than 30 seconds old or more than 5 seconds ahead of server receipt return `409 HEARTBEAT_STALE`. PostgreSQL stores the reported status and server-generated `lastSeenAt`. An earlier server receipt cannot overwrite a later one. Reports arriving out of client order within the accepted window can still change recorded status. The suggested interval is 10 seconds. Effective status is offline with no contact or contact older than 30 seconds. At exactly 30 seconds the report is still fresh. Existing inventory responses continue to expose recorded status. A disconnected device need not send an offline message, and connectivity provides no LED output evidence.

Heartbeat errors use the section 10 envelope. Invalid IDs or bodies return `400 VALIDATION_ERROR`, invalid or absent credentials return `401 DEVICE_UNAUTHENTICATED`, out-of-scope device IDs return `403 DEVICE_FORBIDDEN`, and an authorized missing or retired device returns `404 DEVICE_NOT_FOUND`. Oversized JSON returns `413 PAYLOAD_TOO_LARGE`. Temporary database failure or missing/invalid hardware provisioning returns `503 SERVICE_UNAVAILABLE`. Unexpected failures return `500 INTERNAL_ERROR`.

Weight-reading delivery over HTTP or MQTT is unresolved; both are proposed alternatives pending team approval. Hardware messages must be deduplicated by device and reading identity/sequence so retries cannot apply the same weight change twice. Process each reading and its weight event, copy inventory transitions, and related borrowing record changes in one database transaction. Enforce at most one open borrowing per `copyId`. If a section has an unresolved weight event, queue subsequent weight changes in sequence for review; do not match them against a potentially stale baseline or silently discard them. After resolution, process queued changes in order only when the baseline is still valid, otherwise flag them for review.

```json
{
  "commandId": "33333333-3333-4333-8333-333333333333",
  "deviceId": "22222222-2222-4222-8222-222222222222",
  "sectionId": "44444444-4444-4444-8444-444444444444",
  "type": "set_led",
  "payload": { "state": "on", "durationMs": 10000 },
  "issuedAt": "2026-12-10T12:00:01Z",
  "expiresAt": "2026-12-10T12:00:31Z"
}
```

Commands should be idempotent and expire. Device command acknowledgement states (`accepted`, `completed`, `failed`, `expired`) are command states, not copy statuses. The final LED command capabilities and sensor tolerance require hardware-team approval.

### Phase 3 command polling implementation

The HTTP polling envelope and delivery policy are provisional pending hardware-team confirmation. Send the logical LED UUID and the bearer credential of its provisioned controller. The endpoint accepts no query parameters. The polling and acknowledgement examples use a separate LED fixture from the reading example.

```http
GET /api/v1/devices/22222222-2222-4222-8222-222222222222/commands
Authorization: Bearer <provisioned-controller-token>
```

`200 OK`, with `Cache-Control: no-store`:

```json
{
  "items": [
    {
      "commandId": "33333333-3333-4333-8333-333333333333",
      "deviceId": "22222222-2222-4222-8222-222222222222",
      "sectionId": "44444444-4444-4444-8444-444444444444",
      "type": "set_led",
      "payload": { "state": "on", "durationMs": 10000 },
      "issuedAt": "2026-12-10T12:00:00Z",
      "expiresAt": "2026-12-10T12:00:30Z"
    }
  ]
}
```

An eligible empty queue returns `200 OK` with `{"items":[]}`. The server returns at most 20 eligible legacy pulses, ordered by `issuedAt`, then `commandId`, both ascending. An upgraded controller can receive the newest applicable lease command when there is no queued legacy pulse. All commands must target the authorized non-retired LED and its current section, be queued, and have an expiry strictly after server time. Missing or stale heartbeat contact, a recorded offline state, or an error report blocks delivery until a fresh online heartbeat. Polling does not refresh health.

The proposed interval is 1–2 seconds. On network failure or `503`, retry with backoff and jitter. A repeated or concurrent poll can return the same queued `commandId` until acknowledgement or expiry. Firmware must deduplicate by command ID, honor the expiry, and avoid restarting the LED timer on duplicate delivery. This GET neither acknowledges a command nor extends its deadline. Retrieval confirms neither receipt nor execution. Report lifecycle transitions through the acknowledgement endpoint.

| HTTP status | Error code | Meaning |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Invalid UUID or query parameters supplied. |
| 401 | `DEVICE_UNAUTHENTICATED` | Missing or invalid bearer credential. |
| 403 | `DEVICE_FORBIDDEN` | The controller lacks access to the logical device. |
| 403 | `DEVICE_TYPE_UNSUPPORTED` | The logical device is not an LED. |
| 404 | `DEVICE_NOT_FOUND` | An authorized device is missing or retired. |
| 409 | `LED_UNAVAILABLE` | The assigned LED is effectively offline or reporting an error. |
| 500 | `INTERNAL_ERROR` | Unexpected backend failure. |
| 503 | `SERVICE_UNAVAILABLE` | Temporary database unavailability or invalid/missing provisioning. |

### Phase 3 command acknowledgement implementation

The HTTP bodies, lifecycle and retry rules below are provisional pending hardware-team confirmation. Send the controller bearer credential for the active logical LED, and use that LED's UUID and its command UUID.

```http
POST /api/v1/devices/22222222-2222-4222-8222-222222222222/commands/33333333-3333-4333-8333-333333333333/ack
Authorization: Bearer <provisioned-controller-token>
Content-Type: application/json

{"status":"accepted"}
```

Send `{"status":"completed"}`, `{"status":"failed","failureReason":"LED execution failed"}`, or `{"status":"expired"}` for the other outcomes. Only `failed` permits and requires `failureReason`. It must be nonblank printable ASCII, at most 160 characters before trimming. Leading and trailing spaces are trimmed. Use a short generic reason and omit secrets, internal errors and device logs. Unknown JSON fields are rejected. The backend verifies ownership, current section assignment, and the supported Locate command type and payload.

`200 OK` returns the recorded status:

```json
{"commandId":"33333333-3333-4333-8333-333333333333","status":"accepted"}
```

The following matrix applies to legacy timed pulses. Upgraded lease profiles use the lifecycle rules above.

| Stored status | New transitions | Retry behavior |
|---|---|---|
| `queued` | `accepted` before the deadline with more than the LED duration remaining; `expired` at or after the deadline | Completion or failure requires acceptance first. |
| `accepted` | `completed` from `acceptedAt + durationMs` until before the deadline; `failed` before the deadline; `expired` at or after the deadline | Retrying `accepted` succeeds only while more than the LED duration remains. It preserves `acceptedAt`. |
| `completed`, `failed`, `expired` | None | Retrying the identical terminal outcome returns the original status even after the deadline. A failed retry must include the same trimmed reason. A different outcome, including a retry of acceptance, conflicts. |

The legacy pulse profile uses a 10-second LED duration and a 30-second command lifetime. The server checks time after acquiring the LED and command locks. At exactly `expiresAt`, a new execution-related acknowledgement is too late and `expired` is permitted. A rejected request leaves the command unchanged. An expired deadline makes queued work ineligible for delivery even when the row still has its earlier status. Acknowledgements use server-generated transition timestamps and preserve the original deadline. See the upgraded Locate contract for lease delivery and status semantics.

For a legacy pulse, the first completion uses `durationMs` from the validated persisted command. Before `acceptedAt + durationMs` the server returns `409 COMMAND_COMPLETION_TOO_EARLY`. It may accept a failure immediately after acceptance. An identical terminal completion retry preserves the recorded result even after expiry.

Polling evaluates eligibility with PostgreSQL time. Locate and acknowledgement use the Node.js process clock. Synchronize backend and database clocks and verify deadline and heartbeat freshness boundaries before split-host deployment. Clock skew can otherwise make those endpoints disagree near a boundary.

For legacy pulses, firmware confirms acceptance and verifies sufficient time remains for the operation and final acknowledgement before switching on. `completed` reports that the timed operation finished, including automatic shutdown. Firmware owns output timing and deduplicates by `commandId`. A late outcome can be rejected despite actual operation. Acknowledgements describe a controller report for the command, and the API exposes no live LED output or copy-presence claim. Acknowledgement does not refresh heartbeat or change recorded connectivity. A valid completion or failure can still be recorded while recorded heartbeat health is offline or error.

| HTTP status | Error code | Meaning |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Invalid identifier or JSON acknowledgement. |
| 401 | `DEVICE_UNAUTHENTICATED` | Missing or invalid bearer credential. |
| 403 | `DEVICE_FORBIDDEN`, `DEVICE_TYPE_UNSUPPORTED` | Device outside controller scope or not an LED. |
| 404 | `DEVICE_NOT_FOUND`, `COMMAND_NOT_FOUND` | Authorized device missing or retired, or command missing or owned by another device. |
| 409 | `DEVICE_ASSIGNMENT_CHANGED`, `COMMAND_UNSUPPORTED` | Section mismatch or unsupported command type or payload. |
| 409 | `COMMAND_STATE_CONFLICT` | An invalid transition or a conflicting terminal outcome. |
| 409 | `COMMAND_EXPIRED`, `COMMAND_NOT_EXPIRED`, `COMMAND_INSUFFICIENT_TIME` | Deadline passed, expiry reported prematurely, or insufficient time remains to accept execution. |
| 409 | `COMMAND_COMPLETION_TOO_EARLY` | The persisted command duration has not elapsed since acceptance. |
| 413 | `PAYLOAD_TOO_LARGE` | JSON request body exceeded the parser limit. |
| 500 | `INTERNAL_ERROR` | Unexpected backend failure. |
| 503 | `SERVICE_UNAVAILABLE` | Temporary database unavailability or invalid/missing provisioning. |

## 7. Admin authentication, management, and registration

Only the administrator signs in. Readers do not need accounts.

The authentication, device, and inventory rows marked implemented are available. Physical-copy registration is implemented. Other proposed administrative operations remain future work.

| Method and path | Access | Purpose |
|---|---|---|
| `POST /admin/auth/login` | Public | Implemented. Exchange admin credentials for a new opaque access token. |
| `GET /admin/me` | Admin token | Implemented. Return the authenticated admin profile. |
| `POST /admin/auth/logout` | Admin token | Implemented. Revoke the current session. |
| `GET /admin/dashboard` | Admin token | Read the database-backed administrative summary. |
| `GET /admin/devices` | Admin token | Implemented. List registered devices and health. |
| `POST /admin/devices` | Admin token | Implemented. Register a logical device in a section. |
| `PATCH /admin/devices/{deviceId}` | Admin token | Implemented. Correct or reassign an unused, unprovisioned device. |
| `DELETE /admin/devices/{deviceId}` | Admin token | Retire a logical device and retain its history. |
| `GET /admin/weight-events` | Admin token | Review unresolved and historical weight events; filter by `resolutionStatus`, `sectionId`, and time range. |
| `GET /admin/weight-events/{weightEventId}` | Admin token | Review one weight event, its candidate combinations, readings, and resolution history. |
| `POST /admin/sections/{sectionId}/registrations` | Admin token | Implemented. Start physical-copy registration. |
| `POST /admin/registrations/{registrationId}/complete` | Admin token | Implemented. Authenticated capture, placement confirmation, and finalization. |
| `GET /admin/registrations/{registrationId}` | Admin token | Read persisted registration progress and provenance. |
| `POST /admin/registrations/{registrationId}/cancel` | Admin token | Implemented. Close an active session and preserve evidence on hold. |

### Administrator device listing and logical registration

Both routes require `Authorization: Bearer <accessToken>`. Responses use `Cache-Control: no-store`. There are no path parameters.

`GET /api/v1/admin/devices` accepts no body. Optional single-valued query parameters are `sectionId` (UUID), `type` (`weight_sensor` or `led`), `lifecycle` (`active`, `retired`, or `all`, default `active`), `limit` (integer 1–100, default 20), and an opaque `cursor` from this collection. Filters combine. Devices sort by ascending UUID. Continue using the same normalized filters, with the option to change page size. Invalid or repeated parameters and cursors from other filters or collections are rejected. No matches return `{"items":[],"nextCursor":null}`.

Example `200 OK` for a device with fresh contact:

```json
{
  "items": [
    {
      "deviceId": "22222222-2222-4222-8222-222222222222",
      "sectionId": "44444444-4444-4444-8444-444444444444",
      "type": "weight_sensor",
      "hardwareAddress": "arduino-01",
      "sensorId": "sensor-a",
      "status": "online",
      "effectiveStatus": "online",
      "lastSeenAt": "2026-12-11T12:00:00Z",
      "retiredAt": null
    }
  ],
  "nextCursor": null
}
```

Each item exposes recorded status and nullable UTC timestamps. Effective status uses one observation time per response. No contact, contact older than 30 seconds, and retirement yield `offline`. Exactly 30 seconds is fresh, and fresh active devices retain their recorded status. Listing writes no data or audit history.

`POST /api/v1/admin/devices` accepts uncompressed UTF-8 `Content-Type: application/json` up to 8 KiB, with no query parameters. The only supported fields are `sectionId`, `type`, `hardwareAddress`, and `sensorId`. The first three are required. The server trims `hardwareAddress` and requires 1–128 Unicode code points, without malformed Unicode, controls, or bidi formatting. A weight sensor requires a 1–128 character sensor ID that starts with an ASCII letter or digit and continues with ASCII letters, digits, dot, underscore, colon, or hyphen. An LED accepts omitted or null `sensorId`.

```json
{ "sectionId": "44444444-4444-4444-8444-444444444444", "type": "weight_sensor", "hardwareAddress": "arduino-01", "sensorId": "sensor-a" }
```

```json
{ "sectionId": "44444444-4444-4444-8444-444444444444", "type": "led", "hardwareAddress": "arduino-01" }
```

Example `201 Created` for a weight sensor. An LED uses the same fields with `type: "led"` and `sensorId: null`.

```json
{
  "deviceId": "22222222-2222-4222-8222-222222222222",
  "sectionId": "44444444-4444-4444-8444-444444444444",
  "type": "weight_sensor",
  "hardwareAddress": "arduino-01",
  "sensorId": "sensor-a",
  "status": "offline",
  "effectiveStatus": "offline",
  "lastSeenAt": null,
  "retiredAt": null
}
```

The target must belong to a valid two-section shelf. Active physical-copy registration blocks a device registration. PostgreSQL allows at most one active device of each type per section. Retired devices leave the active slot usable. Sensor registration sets the reconciliation flag and preserves measurements, baseline provenance, pending work, and inventory. LED registration preserves the weight and reconciliation state. Registration commits with a `device.create` audit snapshot. A sensor that changes the reconciliation flag also commits a `section.update` audit row. Device snapshots retain assignment history for shelf deletion checks.

Logical registration generates a database UUID only. Hardware addresses are non-secret descriptive identifiers. Multiple logical devices can share a controller address, and neither hardware addresses nor sensor IDs are globally unique. Operators must separately map the new UUID to its controller in `SMART_BOOKSHELF_DEVICE_CONTROLLERS` and restart backend processes before using the hardware API. Agree on physical channel mapping and unique logical ownership during provisioning. Physical installation, heartbeat, calibration, and baseline reconciliation are separate steps. These routes expose no credentials and emit no SSE events. Refresh the device and inventory REST views after registering.

| HTTP | Error code | Meaning |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Invalid query, UUID, body, encoding, or field. |
| 401 | `ADMIN_AUTH_REQUIRED` | Absent or invalid administrator session. Includes `WWW-Authenticate: Bearer`. |
| 404 | `SECTION_NOT_FOUND` | POST target section is absent. |
| 409 | `SHELF_STRUCTURE_INVALID` | POST target belongs to an incomplete or inconsistent shelf. |
| 409 | `SECTION_REGISTRATION_ACTIVE` | Active physical-copy registration blocks the write. |
| 409 | `DEVICE_ASSIGNMENT_CONFLICT` | Active device of this type already occupies the section slot. |
| 413 | `PAYLOAD_TOO_LARGE` | POST body exceeds 8 KiB. |
| 503 | `SERVICE_UNAVAILABLE` | Temporary database or transaction failure. |
| 500 | `INTERNAL_ERROR` | Unexpected failure, including audit insertion failure. |

### Administrator device corrections and reassignment

`PATCH /api/v1/admin/devices/{deviceId}` requires a Device UUID, `Authorization: Bearer <accessToken>`, and uncompressed UTF-8 `Content-Type: application/json` up to 8 KiB. Omit query parameters. All responses use `Cache-Control: no-store`. Supply at least one of `sectionId` (UUID), `hardwareAddress` (same trimmed 1–128 Unicode code-point limit as POST), and `sensorId` (same identifier syntax as POST for sensors, null only for LEDs). Omitted fields keep their values. Device type, health, retirement, credentials, weights, and audit data are server-owned.

```json
{ "sectionId": "55555555-5555-4555-8555-555555555555", "sensorId": "sensor-b" }
```

`200 OK` returns the existing device projection:

```json
{
  "deviceId": "22222222-2222-4222-8222-222222222222",
  "sectionId": "55555555-5555-4555-8555-555555555555",
  "type": "weight_sensor",
  "hardwareAddress": "arduino-01",
  "sensorId": "sensor-b",
  "status": "offline",
  "effectiveStatus": "offline",
  "lastSeenAt": null,
  "retiredAt": null
}
```

After authentication and request validation, precedence is missing device, invalid sensor field for its persisted type, retirement, then a valid unchanged request. A non-retired no-op returns 200 without auditing or requiring an effective-change eligibility check. For effective changes, used devices are rejected first, followed by unavailable provisioning state, provisioned UUIDs, missing sections, invalid shelf structure, active physical-copy registration, and finally the destination assignment conflict. The service revalidates the device and associations after locking. Contention may return 503 before an eligibility decision.

An eligible device is recorded offline with null last contact, no readings or commands in any state, and no other device audit evidence of commissioning or use. Eligibility uses the same immutable startup snapshot as hardware authentication. Missing or invalid provisioning configuration makes effective corrections unavailable. This check covers the current backend instance only. Before reprovisioning, operators must verify previous hardware assignments are no longer in use and coordinate all running instances. Database inactivity provides no proof of physical history. Previously used devices require retirement of the existing logical device and separate registration of an eligible replacement. Operators remain responsible for coordinating physical replacement and controller provisioning.

Lock order is administrator, shared weight-resolution lock, affected Bookcases, Shelves, Sections, then Device. Each hierarchy level locks by ascending UUID. A busy Device lock returns 503 immediately because Locate can already hold that lock while waiting for a Section foreign-key reference. A changed request writes `device.update`. A sensor also places the source and destination on hold and writes `section.update` for actual transitions. Measurements, baselines, streams, and other history are preserved. LED corrections preserve weight state. Device snapshots retain original assignments for safe shelf deletion. Refresh device and inventory REST views after saving. No SSE notification is emitted.

| HTTP | Error code | Meaning |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Invalid path, query, JSON, encoding, or field. |
| 401 | `ADMIN_AUTH_REQUIRED` | Absent or invalid administrator session. Includes `WWW-Authenticate: Bearer`. |
| 404 | `DEVICE_NOT_FOUND`, `SECTION_NOT_FOUND` | Target device or required section is absent. |
| 409 | `DEVICE_RETIRED`, `DEVICE_NOT_PRISTINE`, `DEVICE_PROVISIONED` | Device lifecycle, use evidence, or current controller scope blocks the change. |
| 409 | `SHELF_STRUCTURE_INVALID`, `SECTION_REGISTRATION_ACTIVE`, `DEVICE_ASSIGNMENT_CONFLICT` | Invalid affected shelf, active registration, or occupied destination slot. |
| 413 | `PAYLOAD_TOO_LARGE` | Body exceeds 8 KiB. |
| 503 | `SERVICE_UNAVAILABLE` | Provisioning state unavailable, temporary database failure, or contention. |
| 500 | `INTERNAL_ERROR` | Unexpected failure, including audit insertion failure. |

### Administrator device retirement

`DELETE /api/v1/admin/devices/{deviceId}` requires a Device UUID and administrator Bearer authentication. Omit the query and body. A successful response is an empty `204 No Content` with `Cache-Control: no-store`. Invalid input yields `400 VALIDATION_ERROR`, invalid authentication yields `401 ADMIN_AUTH_REQUIRED` with a Bearer challenge, and a missing device yields `404 DEVICE_NOT_FOUND`. An already-retired device returns 204 without another audit row. Fresh retirement during active registration returns `409 SECTION_REGISTRATION_ACTIVE`. An LED with an unexpired queued or accepted command returns `409 LED_COMMAND_IN_PROGRESS`. Contention returns `503 SERVICE_UNAVAILABLE` and unexpected failures return `500 INTERNAL_ERROR`.

Retirement stores a database timestamp and retains assignment, status, last contact and history. It frees the active type slot and adds `device.update` with reason `device_retired`. Sensor retirement also sets the reconciliation flag and audits an actual transition. Measurements, baselines, inventory and queued evidence are preserved. Retirement does not physically disconnect a controller or switch off an LED. Hardware authorization still checks retirement even if the configured UUID remains in scope. Refresh device and inventory REST views after success. No SSE notification is sent.

### Administrator weight-event evidence and dismissal

These routes require administrator Bearer authentication and use `Cache-Control: no-store`. `GET /api/v1/admin/weight-events` accepts no body. Filters are `resolutionStatus` (one of the five persisted statuses), `sectionId` (UUID), and `from` and `to` (inclusive and exclusive UTC detection timestamps in the same format as borrowing history). The range must increase. `limit` defaults to 20 and is bounded at 100. Pages order by ascending event UUID. Continue using the same normalized filters and the returned opaque cursor.

```json
{"items":[{"weightEventId":"11111111-1111-4111-8111-111111111111","sectionId":"22222222-2222-4222-8222-222222222222","direction":"return","resolutionStatus":"unmatched","previousWeightGrams":"600","currentWeightGrams":"900","deltaWeightGrams":"300","detectedAt":"2026-12-11T12:00:00.000Z","resolvedAt":null}],"nextCursor":null}
```

`GET /api/v1/admin/weight-events/{weightEventId}` takes a UUID and no query or body. It returns the same event fields plus `reading` (ID, logical device ID, section, sensor ID, sequence, weight, stability, processing status, measurement and receipt time), `baseline` (the section's current baseline reference with its weight, verification time and hold flag), `candidateCombinations` (stored candidate copy and book IDs, titles and optional original section IDs), `confirmedCopyIds` and `resolutionHistory` (up to 20 most recent event audit actions, timestamps and reason codes). Decimal weights and reading sequences are exact strings. The current baseline is not a claim about the baseline at the time of detection.

```json
{
  "weightEventId":"11111111-1111-4111-8111-111111111111",
  "sectionId":"22222222-2222-4222-8222-222222222222",
  "direction":"return","resolutionStatus":"unmatched",
  "previousWeightGrams":"600","currentWeightGrams":"900","deltaWeightGrams":"300",
  "detectedAt":"2026-12-11T12:00:00.010Z","resolvedAt":null,
  "reading":{
    "readingId":"33333333-3333-4333-8333-333333333333",
    "deviceId":"44444444-4444-4444-8444-444444444444",
    "sectionId":"22222222-2222-4222-8222-222222222222",
    "sensorId":"scale-a","sequence":"41","weightGrams":"900","stable":true,"processingStatus":"processed",
    "measuredAt":"2026-12-11T11:59:59.000Z","receivedAt":"2026-12-11T12:00:00.000Z"
  },
  "baseline":{
    "baselineReadingId":"55555555-5555-4555-8555-555555555555",
    "baselineWeightGrams":"600","baselineVerifiedAt":"2026-12-11T11:59:00.000Z","requiresReconciliation":false
  },
  "candidateCombinations":[],"confirmedCopyIds":[],"resolutionHistory":[]
}
```

`POST /api/v1/admin/weight-events/{weightEventId}/resolve` accepts uncompressed UTF-8 JSON up to 8 KiB and no query. A dismissal request is `{"action":"dismiss","reason":"invalid_detection"}`. Dismissal requires persisted consistent unresolved evidence without confirmed associations or loans. It returns the event summary with `resolutionStatus: "dismissed"` and a UTC `resolvedAt`. An identical retry returns the committed result. Dismissal preserves existing readings, candidates, loans and inventory and leaves the section on reconciliation hold.

An administrator may explicitly select a complete offered removal candidate with `{"action":"select_removal","copyIds":["11111111-1111-4111-8111-111111111111"]}`. Supply 1–24 distinct copy UUIDs. The backend reuses the ordinary candidate revalidation, atomic transitions and baseline checks and adds a transaction-bound audit row on a fresh decision. The 200 response is the public candidate selection projection, including the event, selected copy IDs and pending borrowings. An identical prior selection returns the stored result. A fresh authorized selection emits the existing `borrowing.pending` event after commit.

#### Advanced administrator weight-event decisions

The same protected endpoint accepts the following exact bodies. Request fields and UUIDs are validated before event lookup. The JSON, query, authentication, and cache rules above apply.

```json
{
  "action": "select_return",
  "copyIds": ["11111111-1111-4111-8111-111111111111"],
  "physicalReturnConfirmed": true
}
```

`select_return` accepts 1–24 distinct copy UUIDs, order-independent, and a literal true confirmation. The event must be an unresolved ambiguous return with a complete persisted offer and documented registered weights. The exact selected combination must belong entirely to the detecting section and each copy's original removal section. The server repeats candidate search, verifies measurements, inventory, loans, ordering and other sections, and checks up to 64 later observations. Conflicting readings or a larger backlog block selection. Stable queued observations consistent with the detected weight remain queued. Older events without recorded candidate weights remain ineligible for selection.

A fresh decision returns 200 with `weightEventId`, `resolutionStatus: "resolved"`, sorted `copyIds` and `borrowings`. Each borrowing contains `borrowingId`, `weightEventId`, `copyId`, `removedAt`, nullable `confirmedAt`, `returnedAt`, and `lifecycleStatus` (`returned` or `returned_unconfirmed`). The original event is resolved with its candidate combinations intact. The transaction closes the original loans, makes the selected copies available, advances the verified baseline, and audits the actual administrator and selected copies. An audited identical retry returns the saved result, even if the section has since advanced. A different selection conflicts. The existing `copy.returned` event is emitted once per closed loan after a fresh commit.

```json
{
  "action": "confirm_restored_inventory",
  "readingId": "11111111-1111-4111-8111-111111111111",
  "presentCopyIds": [],
  "physicalInventoryConfirmed": true
}
```

`confirm_restored_inventory` accepts one reading UUID, literal true confirmation and either 0–32 distinct `presentCopyIds` or the reconciliation digest fields `inventorySnapshotToken`, `presentCopyCount` and `presentCopyDigest`. Both forms support unmatched events and unresolved returns awaiting administrator resolution. Digest mode also supports eligible unresolved removals, including those awaiting candidate selection. The event must have valid unresolved evidence and no committed copy or loan associations. The selected reading must be the current fresh and trustworthy stable observation from the assigned sensor and must have been measured and received after detection. Section reconciliation's bounded evidence, lifecycle, weight and exact inventory checks apply. The selected event is the only unresolved event allowed in that check.

Success returns 200 with the existing administrative event summary (`weightEventId`, `sectionId`, `direction`, `resolutionStatus`, decimal-string weights `previousWeightGrams`, `currentWeightGrams` and `deltaWeightGrams`, plus UTC `detectedAt` and `resolvedAt`). The event becomes `dismissed` with audit reason `physical_inventory_restored`. An identical retry returns the committed result without checking newer inventory. Keep the original reading and confirmation mode. Explicit IDs compare as a set, including legacy lists. Digest retries must match the audited count, digest and original inventory snapshot token. Older digest-only audits cannot establish identity and return 409. Other terminal decisions or different evidence conflict. No reading is reclassified, no baseline is established, and the section remains on hold. Obtain fresh evidence and complete section reconciliation before ordinary matching resumes. For a wrong-section return, remove the misplaced book, restore and reconcile the detecting section, then return the book normally to its original section.

For both actions, malformed bodies return 400 `VALIDATION_ERROR`, authentication returns 401 `ADMIN_AUTH_REQUIRED` with a Bearer challenge, and missing events return 404 `WEIGHT_EVENT_NOT_FOUND`. Under lock, authenticated identical replays take precedence over new evidence checks. Incompatible state, offer or inventory, stale evidence, and conflicting retries return 409 `WEIGHT_EVENT_RESOLUTION_CONFLICT`. Contention returns sanitized 503 `SERVICE_UNAVAILABLE`. An audit failure rolls back the entire decision. Refresh event, section, inventory, and borrowing REST views after selection or restoration. Restoration emits no SSE.

Errors are `400 VALIDATION_ERROR`, `401 ADMIN_AUTH_REQUIRED` with a Bearer challenge, `404 WEIGHT_EVENT_NOT_FOUND`, `409 WEIGHT_EVENT_RESOLUTION_CONFLICT`, `413 PAYLOAD_TOO_LARGE`, `503 SERVICE_UNAVAILABLE`, or `500 INTERNAL_ERROR` as applicable. Listing and detail are read-only. Dismissal emits no SSE. Refresh the event views, pending borrowing feed and relevant section views after success.

### Administrator dashboard

`GET /api/v1/admin/dashboard` requires administrator Bearer authentication. Omit query parameters and body. It returns 200 with a single database observation time and bounded counts from one database statement. All counts are JSON integers. Device health counts cover active devices, and retired devices are counted separately.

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

The response uses `Cache-Control: no-store`. Invalid input yields `400 VALIDATION_ERROR`, invalid session yields `401 ADMIN_AUTH_REQUIRED` with a Bearer challenge, temporary database errors yield `503 SERVICE_UNAVAILABLE`, and unexpected errors yield `500 INTERNAL_ERROR`. The dashboard has no audit writes, SSE side effects or private person or credential details. Refresh on relevant device, inventory, borrowing or event changes.

### Administrator authentication

The approved admin authentication design uses individual email and password credentials, asynchronous Node.js scrypt password hashing, and high-entropy opaque tokens intended for `Authorization: Bearer <token>`. Login issues independent sessions with a 60-minute absolute lifetime. The design has no refresh tokens or reader accounts. Operator-only provisioning, password reset, and deactivation are implemented through the backend CLI. Reset and deactivation revoke existing unrevoked sessions for the affected account in the same transaction. Admin authentication stays separate from device authentication.

Each `AdminSession` belongs to one `Admin` and stores a unique canonical lowercase 64-character hexadecimal SHA-256 token digest, issuance and expiry timestamps, and a nullable revocation timestamp. PostgreSQL requires expiry after issuance and revocation at or after issuance, including revocation after expiry. Session validation combines expiry, revocation, and administrator activity. The migration adds the session table and indexes without changing existing administrator rows.

The CLI stores versioned hashes in the canonical format `scrypt$1$131072$8$1$<32 lowercase hex salt characters>$<128 lowercase hex key characters>`. It uses new random 16-byte salts, 64-byte derived keys, a 256 MiB `maxmem` bound per derivation, and at most two asynchronous derivations per process. Password creation accepts 15–128 Unicode code points and at most 512 UTF-8 bytes. Supported passwords preserve spaces and exact Unicode representation. Malformed Unicode, control characters, bidi controls, and Unicode line and paragraph separators are rejected. Email addresses use trimmed, lowercase ASCII dot-atom local parts and dotted DNS-style domains, at most 254 characters overall and 64 for the local part.

#### Administrator login

`POST /api/v1/admin/auth/login` accepts an uncompressed UTF-8 JSON object containing exactly `email` and `password`, both strings, with no query parameters. The login-specific parser limits the request body to 4,096 bytes. Email normalization and verification input bounds follow the operator policies above. Verification preserves the original password representation and permits safe existing credentials below the 15-code-point creation minimum. Every login response uses `Cache-Control: no-store`, including parser errors.

Success returns `200 OK` after the session commits. The response includes `accessToken`, `tokenType: "Bearer"`, `expiresIn: 3600`, persisted UTC `expiresAt`, and `admin: {adminId, email, isActive}`. Each token is 32 cryptographically random bytes encoded as 43 unpadded base64url characters. PostgreSQL stores only the SHA-256 digest of that encoded token, as lowercase hex. Issuance uses the PostgreSQL clock truncated to milliseconds, sets expiry exactly 3,600 seconds later, and starts with null revocation. Login preserves other sessions and account credentials. Valid sessions can survive a backend restart because authorization uses persisted state. Expired and revoked sessions stay invalid when the process restarts.

Password verification runs outside the transaction. Login locks the same administrator row as reset and deactivation, rechecks canonical identity, activity, and the exact verified hash, then inserts the session. A reset or deactivation that wins the row lock can prevent issuance. A reset or deactivation that follows issuance can revoke the committed session before the client receives or uses the token. Expiry is an absolute upper bound and does not guarantee validity for the full hour.

| HTTP | Error code | Meaning |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Invalid login input, JSON, or unsupported query or encoding |
| 401 | `INVALID_CREDENTIALS` | Generic `Invalid email or password.` for unknown, inactive, incorrect, malformed or conflicting credentials, including stale verification |
| 413 | `PAYLOAD_TOO_LARGE` | Login body exceeds 4,096 bytes |
| 429 | `LOGIN_RATE_LIMITED` | Rolling limit or tracking capacity reached. Respect positive `Retry-After` seconds. |
| 503 | `AUTHENTICATION_BUSY` | Both scrypt slots are busy. `Retry-After: 1`. |
| 503 | `SERVICE_UNAVAILABLE` | Temporary database or transaction contention |
| 500 | `INTERNAL_ERROR` | Unexpected failure, including entropy or session insert failure |

The provisional rolling limits are five admitted attempts per normalized email and 30 per socket peer IP per 15 minutes. A success still counts. Unknown accounts are counted, and blocked attempts do not extend the window. Each dimension tracks at most 4,096 keys. Live entries stay tracked at capacity, so new identities may have to wait for an expiry. Windows are process-local and reset on restart. A shared IP or NAT can throttle several administrators, and someone who knows an email can temporarily consume its allowance. Forwarding headers are ignored. Deployment behind a reverse proxy needs an approved trusted-source configuration or equivalent edge protection. Revisit these controls before using multiple processes or instances.

The server uses a dummy derivation when invalid credentials would otherwise skip scrypt. This uses the same process-wide capacity of two and does not guarantee equal timings. Use HTTPS for the entire deployed administrative session. No authentication activity is written to the administrator-actor `AuditLog` in this step. Future security-event logging needs verified attribution where possible and must exclude credentials and request bodies.

#### Administrator profile and logout

Send exactly one `Authorization: Bearer <accessToken>` header. The scheme is case-insensitive. The token must use its original canonical 43-character unpadded base64url encoding for 32 bytes. Duplicate headers, alternative credential locations, and device credentials are rejected. Each request looks up the token digest in PostgreSQL and checks canonical account identity, active status, null revocation, and `issuedAt <= now < expiresAt`. Time comes from PostgreSQL, truncated to millisecond precision. Expiry is exclusive, and future-issued sessions fail closed. Reads neither renew nor delete sessions.

```http
GET /api/v1/admin/me
Authorization: Bearer <accessToken>
```

`200 OK` returns only `{"adminId":"<uuid>","email":"admin@example.invalid","isActive":true}`. Express's implicit `HEAD` applies the same authentication and validation and returns no payload. Both methods are read-only.

```http
POST /api/v1/admin/auth/logout
Authorization: Bearer <accessToken>
```

Logout returns `204 No Content` after committing revocation of the authenticated session only. It preserves issuance, expiry, an existing revocation timestamp, and unrelated sessions. Both endpoints require an empty body and no query parameters. Authentication precedes request-shape validation. All responses are `Cache-Control: no-store`. Invalid credentials return `401 ADMIN_AUTH_REQUIRED` with `WWW-Authenticate: Bearer` and the generic message `Valid administrator authentication is required.` Authenticated requests with unexpected input return `400 VALIDATION_ERROR`. Temporary database and transaction failures return `503 SERVICE_UNAVAILABLE`. Unexpected failures return a sanitized `500 INTERNAL_ERROR`.

A fresh request with a revoked token returns `401`. Overlapping logout requests can return one `204` and one `401` when the first revokes the session before the second authorizes the operation. Neither repetition nor overlap overwrites the original revocation. Password reset and administrator deactivation are enforced on subsequent authenticated requests without restarting the server. Clients should discard the local token on logout and return to login when authentication is rejected. An uncertain network response provides no confirmation that server-side revocation committed.

For future administrative writes, authenticate through middleware, then acquire the administrator row lock and revalidate the session inside the **same transaction** as the mutation and its eventual audit entry. The authorization point is the session and database-clock read after acquiring the administrator lock. Logout holds that lock until its revocation commits. Operations authorized before a competing revocation can finish before that revocation commits. Operations authorizing afterward must fail. Expiry or logout does not retroactively invalidate committed work.

Keep the administrator lock before session writes. Deactivation acquires its separate advisory lock before taking the administrator lock. For future administrative mutations that also affect inventory or detection, the proposed order is **administrator/session authorization → shared weight-resolution advisory lock → section, sensor, and inventory locks in their existing order**. Existing weight or device flows must avoid taking the administrator lock while holding those domain locks.

#### Internal audit logging

The internal audit writer is implemented. No HTTP endpoint or SSE event was introduced. For every future administrative mutation, define the exact method, path, headers, request and response JSON and field types, validation, error codes, authorization, and audit side effects before implementing the endpoint.

Each authorized mutation must use its existing transaction to lock and recheck the session, acquire any domain locks, read previous persisted state, apply the change, and insert its audit row before commit. The actor comes from transactional authorization. A request cannot choose the audit actor or the snapshot policy. Audit failures fail the mutation and business failures roll back audit evidence. The response and notifications must omit internal audit rows.

Use the operation-specific policy and snapshot rules in the [backend audit documentation](../software/backend/README.md#administrative-audit-logging). Login, logout, and operator commands retain their existing behavior. Security-event attribution requires a separate approved logging mechanism.

#### Frontend authentication sequence

1. Send `POST /api/v1/admin/auth/login` with `Content-Type: application/json` and the email and password JSON from section 9. On `200`, retain the returned `accessToken` for administrator calls and use `expiresAt` as the expiry hint.
2. Verify the session with `GET /api/v1/admin/me`, using `Authorization: Bearer <accessToken>`. Send that same header on protected administrative calls. Use the existing public access rules for inventory, borrowing, Locate, and SSE.
3. On login `401 INVALID_CREDENTIALS`, show a generic sign-in failure. On protected `401 ADMIN_AUTH_REQUIRED`, discard the token and return to login. On `429 LOGIN_RATE_LIMITED` or `503 AUTHENTICATION_BUSY`, wait at least the number of seconds in `Retry-After` before retrying. For `503 SERVICE_UNAVAILABLE`, use bounded backoff when retrying, honoring `Retry-After` if present. Avoid concurrent duplicate submissions.
4. Send `POST /api/v1/admin/auth/logout` with the Bearer header and an empty body. On `204`, discard the local token. Also discard it on `401`, or if the user leaves an unsuccessful logout flow. A network failure or `503` leaves server-side revocation unconfirmed. Keep tokens out of URLs and logs. Deployed browser integration requires HTTPS and an agreed origin or reverse-proxy setup.

#### Physical-copy registration detail

`GET /api/v1/admin/registrations/{registrationId}` requires administrator Bearer authentication, a valid UUID, no body and no query. It returns 200 with the persisted state. Weight snapshots are exact decimal strings or null. UUID references and UTC timestamps are nullable when the corresponding transition has not happened. It returns `400 VALIDATION_ERROR`, `401 ADMIN_AUTH_REQUIRED` with a Bearer challenge, `404 REGISTRATION_NOT_FOUND`, `503 SERVICE_UNAVAILABLE`, or `500 INTERNAL_ERROR`. Responses use `Cache-Control: no-store`. This read advances no state and emits no audit or SSE.

```json
{
  "registrationId":"44444444-4444-4444-8444-444444444444",
  "sectionId":"55555555-5555-4555-8555-555555555555",
  "bookId":"66666666-6666-4666-8666-666666666666",
  "copyId":null,"state":"awaiting_baseline",
  "beforeReadingId":null,"afterReadingId":null,"beforeWeightGrams":null,"afterWeightGrams":null,
  "createdAt":"2026-12-11T12:00:00.000Z","completionRequestedAt":null,"completedAt":null,"failedAt":null
}
```

#### Physical-copy registration writes

All three writes require administrator Bearer authentication, a UUID path parameter, no query parameters, and uncompressed UTF-8 JSON up to 8 KiB. Responses use `Cache-Control: no-store`. Successful responses use the exact GET projection above. UUID and timestamp fields are strings or null where applicable. Weight snapshots are exact decimal strings or null.

Start accepts exactly `{"bookId":"<uuid>","physicalInventoryConfirmed":true}` or new metadata with `title`, `author`, optional nullable `isbn`, and `physicalInventoryConfirmed: true`. The confirmation is an operator assertion. A successful start returns 201 in `awaiting_baseline`. An active registration takes precedence over section eligibility or book lookup and returns 409 `REGISTRATION_ACTIVE` with `details.registrationId`, without creating metadata. An eligible section has a configured, effectively online sensor and either trusted baseline and consistent inventory or pristine empty history. The latter must demonstrate a tared zero before placement. A pristine commissioning hold permits initial registration only without a verification cutoff. A sensor fault during registration blocks further progress even after an online heartbeat. Remove any unregistered item, cancel with `sensor_failure`, restore the recorded inventory and reconcile with a fresh stable reading before starting again. This also applies before the first baseline exists.

Complete accepts exactly one `action`: `capture_before` (200, `awaiting_baseline → awaiting_book`), `placed` (202, `awaiting_book → awaiting_stable_reading`, recording the server placement boundary), or `finalize` (200, `awaiting_stable_reading → completed`). Retrying an action whose transition already succeeded returns the persisted projection and that action's original status without writing. An active session expires 15 minutes after creation. Expiry takes precedence over progression and successful action replay while the session is active.

Cancel accepts exactly one `reason`: `abandoned`, `expired`, `incorrect_placement`, or `sensor_failure`. Cancel changes an active registration to `failed` and places the section on reconciliation hold. The `expired` reason requires the deadline to have passed. An identical cancellation retry returns 200. Other terminal state or reason conflicts return 409. Expiry alone writes nothing and does not release the section. Any currently authenticated administrator can advance or cancel a session, subject to the deadline and evidence checks.

Error order is authentication, input validation, transaction authorization and resource lookup, active registration or terminal/expiry checks, then sensor and evidence checks. Invalid requests return 400 `VALIDATION_ERROR`, missing authentication returns 401 `ADMIN_AUTH_REQUIRED` with a Bearer challenge, and missing resources return 404 `SECTION_NOT_FOUND`, `BOOK_NOT_FOUND`, or `REGISTRATION_NOT_FOUND`. Conflicts return 409 `REGISTRATION_ACTIVE`, `REGISTRATION_EXPIRED`, `REGISTRATION_STATE_CONFLICT`, `REGISTRATION_SECTION_UNSAFE`, `REGISTRATION_SENSOR_UNAVAILABLE`, `REGISTRATION_EVIDENCE_PENDING` (retry after a fresh stable observation), or `REGISTRATION_EVIDENCE_UNSAFE` (cancel and reconcile). Contention returns 503 `SERVICE_UNAVAILABLE`. Unexpected errors remain sanitized.

Stable, timely in-session observations are queued for authenticated review, with ordinary resolution blocked. Unsafe observations retain `review_required`. Finalization validates the contiguous interval, current assignment, chronology, capacity and the pre- and post-placement weight plateaus. Covered queued observations become `ignored`, except the selected after reading becomes `processed` and anchors the completed registration. Unsafe observations are never reclassified. Cancellation leaves observations untouched.

Effective writes record registration create/update audits, plus book creation where applicable, copy creation on finalization, and actual section baseline or hold changes. The current administrator is the audit actor. Refresh registration detail after a write and the catalog after creating new book metadata. Refresh inventory, hierarchy, section and dashboard REST views after finalization or cancellation. No SSE is emitted.

For pristine sections, start before sending readings. The section must have no prior weight readings, registrations, weight events, copies, retired sensors, or stored weight measurements. After start, submit a fresh stable zero reading before the operator places a book. For commissioned sections the captured weight must be within the configured noise tolerance of the trusted baseline. The observation window is bounded to 512 rows. Eligible readings use the current sensor assignment and must be received and measured after start. The before and after readings must be no more than 120 seconds old at selection. Finalization requires a fresh stable latest observation after the placement boundary and a positive change above noise. A reading from the registration interval that arrives after finalization is held for review.

## 8. Real-time events

**Server-Sent Events (SSE) is the selected backend-to-frontend notification transport.** The implemented public stream is `GET /api/v1/events`. It accepts no query parameters and returns `200 OK`, `Content-Type: text/event-stream; charset=utf-8`, and `Cache-Control: no-store, no-transform`. Headers are flushed immediately. The stream starts with `: connected` and `retry: 3000` frames, and sends a `: keep-alive` comment every 15 seconds. Frames use UTF-8 and are followed by a blank line. The initial limits are 32 concurrent subscribers per process and 512 bytes per event frame. Excess connections return `429 EVENT_STREAM_FULL`. During shutdown, new streams return `503 EVENT_STREAM_UNAVAILABLE` while the listener remains available, and existing streams end. Slow clients are disconnected on write backpressure.

Subscribe once at application scope and fetch pending borrowings and relevant inventory on every connection and reconnection. Refresh affected REST resources on `borrowing.pending` and after successful REST mutations. If a notification arrives during a refresh, refresh again after the first request finishes. Treat disconnected data as potentially stale, and close `EventSource` when disposing of the subscription. PostgreSQL and the REST resources are authoritative. Delivery is best effort within one process. Event IDs, `Last-Event-ID` replay, and durable notification history are unavailable.

For the implemented REST workflow, refresh pending borrowings, details or history, and inventory after a mutation or reconnect. The loopback simulator permits the local Vite origins `http://localhost:5173` and `http://127.0.0.1:5173`. Its transport wrapper answers browser `OPTIONS` preflights for selection and confirmation with `204`, allowing `POST` and the `Content-Type` request header. Other origins, preflight methods, and request headers are denied. Preflight does not reach application handlers or touch the database. See the [simulator HTTP walkthrough](../software/backend/README.md#interactive-hardware-simulator).

| Event | When | Minimum data |
|---|---|---|
| `borrowing.pending` | Implemented. One notification per newly created pending borrowing after an automatically resolved unique removal or a fresh public candidate selection commits. | `borrowingId`, `copyId`, `weightEventId` |
| `borrowing.confirmed` | Implemented. One notification after borrower confirmation commits the transition from `awaiting_borrower_name` to `borrowed`. | `borrowingId`, `copyId` |
| `copy.returned` | Implemented. One notification per closed borrowing after an automatic return commits. Multiple-copy returns emit frames in copy ID order. | `borrowingId`, `copyId`, `sectionId` |
| `weight-event.resolution-required` | Implemented. One notification after a new unresolved event and its source reading's processed status commit. | `weightEventId`, `sectionId`, `direction`, `resolutionStatus` |

On `borrowing.pending`, refresh pending borrowings and relevant inventory. On `borrowing.confirmed` and `copy.returned`, refresh pending borrowings, affected borrowing details or history, and relevant book and section inventory. Treat the notifications as invalidation hints and read the current state from REST. `copy.returned` carries the original borrowing ID, copy ID, and validated return section ID. It covers both `returned` and `returned_unconfirmed`, including mixed multi-copy returns.

`weight-event.resolution-required` supports `removal` and `return` with `unmatched` or `awaiting_admin_resolution`, and `removal` with `awaiting_candidate_selection`. Administrator review includes ambiguous returns, suspected wrong-section returns, and incomplete searches. Historical retries, duplicate reading deliveries, rolled-back operations, and operations that stop before recording an event stay silent. A candidate selection that commits emits `borrowing.pending` for the newly created loans.

On an unresolved removal notification, refresh `GET /api/v1/borrowings/pending` and relevant section and inventory resources. Get offered combinations from that pending response and enable selection only when it supplies an eligible choice. SSE carries no candidate evidence. On an unresolved return notification, clients can show a generic review-required message. The public pending feed recovers unresolved removals on reconnect. Administrators can use the protected event list and detail to recover other unresolved evidence.

### Phase 5 frontend refresh matrix

Phase 5 retains the four implemented events. `inventory.updated` is deferred until a separate inventory invalidation requirement is demonstrated. `removal.detected` is outside the Phase 5 implementation.

| Event | Pending feed | Borrowing detail | Borrowing history | Book catalog | Copy details and lists | Section inventory | Bookcase inventory |
|---|---|---|---|---|---|---|---|
| `borrowing.pending` | Refresh | Invalidate the affected loan | Invalidate relevant history | Refresh availability and copy summaries | Refresh affected copy and status-filtered lists | Refresh affected section | Invalidate affected hierarchy |
| `borrowing.confirmed` | Refresh | Refresh affected loan | Invalidate relevant history | Refresh displayed copy status | Refresh affected copy and status-filtered lists | Refresh displayed copy status | Invalidate displayed copy summaries |
| `copy.returned` | Refresh | Refresh the original loan | Invalidate relevant history | Refresh availability and copy summaries | Refresh affected copy and status-filtered lists | Refresh the supplied section | Invalidate affected hierarchy |
| `weight-event.resolution-required` | Refresh for removal. A return can show a generic notice. | No loan invalidation | No loan invalidation | No availability invalidation | Refresh when showing the section measurement | Refresh the supplied section | Invalidate if showing the section measurement |

Use one application-scoped `EventSource`. Attach handlers before taking the REST snapshot on `open`, and repeat that snapshot on reconnect. If the UI fetched before `open`, reconcile again on `open`. Treat each frame as resource invalidation and refresh affected resources after successful REST mutations as well. Deduplicate resource keys within a multi-copy burst, permit one fetch in flight per key, and run a trailing fetch if that key was invalidated during its request. Restart affected paginated collections at page one. Mark disconnected or failed reads as potentially stale. The single-process stream is best effort, and a missed frame during an uninterrupted connection has no guaranteed immediate recovery.

Stable ingestion can update `currentWeightGrams` and `weightMeasuredAt` before resolution, including insignificant changes and readings queued behind an unresolved event. Heartbeats can update recorded device `status` and `lastSeenAt`. Section REST derives `effectiveStatus` at read time, so elapsed time alone can make a device offline. These telemetry changes emit no Phase 5 SSE. A healthy stream can therefore coexist with stale telemetry. Browser EventSource integration and rendering are separate verification work.

Later notification proposals include `removal.detected`, `registration.completed`, `inventory.updated`, `device.status_changed`, and `command.status_changed`. Those payloads and access rules have yet to be implemented.

### Phase 6 administrator refresh

| Successful operation | Refresh |
|---|---|
| Book metadata write | Book catalog, affected copy projections and dashboard. |
| Bookcase or shelf write, including deletion | Hierarchy, affected section and inventory views, and dashboard. Evict deleted resource details. |
| Reconciliation hold | Use the returned hold state. Refresh dashboard and section, event and pending-borrowing views. Public section reads omit the hold flag. |
| Device registration, correction, reassignment or retirement | Device list, source and destination sections, inventory and dashboard. |
| Timed LED maintenance | Show the queued receipt. Refresh device and section reads as needed. The receipt gives no evidence that the hardware executed the command. |
| Copy correction or archive | Catalog, copy details and lists, source and destination sections, hierarchy and dashboard. Evict archived copy details from public views. |
| Administrator event dismissal | Event list and detail, dashboard, section and pending borrowing feed. |
| Administrator offered removal selection | Refresh the same resources as dismissal, plus the affected borrowings and inventory. The existing `borrowing.pending` event is emitted only after commit. |

Other administrative results use REST refresh only. Administrator-specific notifications would require a separately authenticated transport and an approved payload policy. Public frames carry resource IDs and documented status fields, with no administrator attribution, audit snapshots, credentials or borrower names.

Express can dispatch HEAD to a GET handler. `HEAD /api/v1/events` returns `405 Method Not Allowed` with `Allow: GET` and does not allocate a subscription.

Example SSE frames

```text
event: borrowing.pending
data: {"borrowingId":"78fa9201-6a66-45a9-ae55-000000000013","copyId":"11111111-1111-4111-8111-111111111111","weightEventId":"78fa9201-6a66-45a9-ae55-000000000017"}

```

```text
event: borrowing.confirmed
data: {"borrowingId":"78fa9201-6a66-45a9-ae55-000000000013","copyId":"11111111-1111-4111-8111-111111111111"}

```

```text
event: copy.returned
data: {"borrowingId":"78fa9201-6a66-45a9-ae55-000000000013","copyId":"11111111-1111-4111-8111-111111111111","sectionId":"78fa9201-6a66-45a9-ae55-000000000010"}

```

```text
event: weight-event.resolution-required
data: {"weightEventId":"78fa9201-6a66-45a9-ae55-000000000017","sectionId":"78fa9201-6a66-45a9-ae55-000000000010","direction":"removal","resolutionStatus":"awaiting_candidate_selection"}

```

In the simulator, `EventSource` can open `http://127.0.0.1:3000/api/v1/events` from either of the two allowed local Vite origins. Production access remains same-origin pending separate deployment configuration. CORS controls browser access; it does not authenticate callers. Device communication remains separate, and real-hardware automatic weight processing remains disabled.

## 9. Request and response JSON examples

### Public catalog and inventory responses

`GET /api/v1/books?limit=2`

```json
{
  "items": [
    {
      "bookId": "ab66047c-6e25-41a6-a2ed-9f4fbd76e48b",
      "title": "The Left Hand of Darkness",
      "author": "Ursula K. Le Guin",
      "isbn": "9780441478125",
      "availability": { "availableCopies": 1, "activeCopies": 2 },
      "copies": [
        { "copyId": "11111111-1111-4111-8111-111111111111", "sectionId": "44444444-4444-4444-8444-444444444444", "status": "available" },
        { "copyId": "78fa9201-6a66-45a9-ae55-000000000005", "sectionId": "78fa9201-6a66-45a9-ae55-000000000008", "status": "borrowed" }
      ]
    },
    {
      "bookId": "78fa9201-6a66-45a9-ae55-000000000002",
      "title": "A Wizard of Earthsea",
      "author": "Ursula K. Le Guin",
      "isbn": "9780547773742",
      "availability": { "availableCopies": 1, "activeCopies": 1 },
      "copies": [
        { "copyId": "78fa9201-6a66-45a9-ae55-000000000006", "sectionId": "78fa9201-6a66-45a9-ae55-000000000009", "status": "available" }
      ]
    }
  ],
  "nextCursor": null
}
```

`availability.availableCopies` counts copies whose status is `available`; `activeCopies` excludes archived copies. Each listed copy includes its physical ID and assigned section. For complete section details and current measured section weight, use `GET /copies` or `GET /bookcases`.

The optional `q` string is trimmed and matched as a literal, case-insensitive substring of title, author or ISBN. A missing or blank value lists the catalog. A NUL character is invalid. The current backend applies no dedicated search length limit. Results sort by ascending `bookId`. `GET /api/v1/books/{bookId}` returns the metadata object in section 1, with `isbn` either a string or null. Copy summaries and availability appear only in the catalog list.

`GET /api/v1/copies?limit=2`

```json
{
  "items": [
    {
      "copyId": "11111111-1111-4111-8111-111111111111",
      "bookId": "ab66047c-6e25-41a6-a2ed-9f4fbd76e48b",
      "book": { "title": "The Left Hand of Darkness", "author": "Ursula K. Le Guin", "isbn": "9780441478125" },
      "sectionId": "44444444-4444-4444-8444-444444444444",
      "registeredWeight": 312.4,
      "status": "available",
      "archive": { "archivedAt": null, "archivedByAdminId": null, "reason": null },
      "section": {
        "bookcaseId": "eedf4e3b-8f06-43bd-9cad-c38fc4efd0c9",
        "bookcaseName": "Bookcase A",
        "shelfNumber": 1,
        "side": "left",
        "currentWeightGrams": 846.2,
        "weightMeasuredAt": "2026-12-10T12:00:00Z"
      }
    },
    {
      "copyId": "78fa9201-6a66-45a9-ae55-000000000005",
      "bookId": "ab66047c-6e25-41a6-a2ed-9f4fbd76e48b",
      "book": { "title": "The Left Hand of Darkness", "author": "Ursula K. Le Guin", "isbn": "9780441478125" },
      "sectionId": "78fa9201-6a66-45a9-ae55-000000000008",
      "registeredWeight": 315.0,
      "status": "borrowed",
      "archive": { "archivedAt": null, "archivedByAdminId": null, "reason": null },
      "section": {
        "bookcaseId": "eedf4e3b-8f06-43bd-9cad-c38fc4efd0c9",
        "bookcaseName": "Bookcase A",
        "shelfNumber": 1,
        "side": "right",
        "currentWeightGrams": 503.7,
        "weightMeasuredAt": "2026-12-10T12:00:00Z"
      }
    }
  ],
  "nextCursor": null
}
```

`GET /api/v1/bookcases`

```json
{
  "items": [
    {
      "bookcaseId": "eedf4e3b-8f06-43bd-9cad-c38fc4efd0c9",
      "name": "Bookcase A",
      "shelves": [
        {
          "shelfId": "99d462a7-6c8c-478e-a902-7e64b20a7804",
          "shelfNumber": 1,
          "sections": [
            {
              "sectionId": "44444444-4444-4444-8444-444444444444",
              "position": 1,
              "side": "left",
              "currentWeightGrams": 846.2,
              "weightMeasuredAt": "2026-12-10T12:00:00Z",
              "copies": [
                { "copyId": "11111111-1111-4111-8111-111111111111", "bookId": "ab66047c-6e25-41a6-a2ed-9f4fbd76e48b", "title": "The Left Hand of Darkness", "status": "available" }
              ]
            },
            {
              "sectionId": "78fa9201-6a66-45a9-ae55-000000000008",
              "position": 2,
              "side": "right",
              "currentWeightGrams": 503.7,
              "weightMeasuredAt": "2026-12-10T12:00:00Z",
              "copies": [
                { "copyId": "78fa9201-6a66-45a9-ae55-000000000005", "bookId": "ab66047c-6e25-41a6-a2ed-9f4fbd76e48b", "title": "The Left Hand of Darkness", "status": "borrowed" }
              ]
            }
          ]
        }
      ]
    }
  ],
  "nextCursor": null
}
```

The example shows the two designed section sides. The read returns the sections and assigned copies recorded in the database, along with the latest measured section weight and timestamp when available. Unknown measurements stay null.

These requests reuse the complete examples above.

| Request | Successful example projection |
|---|---|
| `GET /api/v1/books/ab66047c-6e25-41a6-a2ed-9f4fbd76e48b` | Section 1 book metadata object. |
| `GET /api/v1/books/ab66047c-6e25-41a6-a2ed-9f4fbd76e48b/copies?limit=2` | Copy page above. Both displayed copies belong to this book. |
| `GET /api/v1/copies/11111111-1111-4111-8111-111111111111` | First copy page item as the entire response object. |
| `GET /api/v1/bookcases/eedf4e3b-8f06-43bd-9cad-c38fc4efd0c9` | First bookcase page item as the entire response object. |
| `GET /api/v1/sections/44444444-4444-4444-8444-444444444444/copies` | Copy page envelope containing only the first copy from the copy example, with `nextCursor: null` for this fixture. |
| `GET /api/v1/copies/11111111-1111-4111-8111-111111111111/location` | Section 4 location object. |

Unknown filter UUIDs on the standalone copy list yield an empty result. Inventory titles, authors, names, sides, and statuses are strings. An ISBN can be null. Shelf number, position, and availability counts are integers. Weight values are JSON numbers. Measurement timestamps are UTC strings. Unknown measurements and timestamps are null. The public active-copy archive object always contains three null fields. The location response always contains `lastVerifiedAt: null` at this phase.

`GET /api/v1/sections/44444444-4444-4444-8444-444444444444` returns the following projection. Either device can independently be null.

```json
{
  "sectionId": "44444444-4444-4444-8444-444444444444",
  "position": 1,
  "side": "left",
  "currentWeightGrams": null,
  "weightMeasuredAt": null,
  "copies": [
    {
      "copyId": "11111111-1111-4111-8111-111111111111",
      "bookId": "ab66047c-6e25-41a6-a2ed-9f4fbd76e48b",
      "title": "The Left Hand of Darkness",
      "status": "available"
    }
  ],
  "bookcase": { "bookcaseId": "eedf4e3b-8f06-43bd-9cad-c38fc4efd0c9", "name": "Bookcase A" },
  "shelf": { "shelfId": "99d462a7-6c8c-478e-a902-7e64b20a7804", "shelfNumber": 1 },
  "devices": {
    "weightSensor": { "status": "online", "effectiveStatus": "offline", "lastSeenAt": "2026-12-10T12:00:29.000Z" },
    "led": null
  }
}
```

### Physical-copy registration example

`POST /api/v1/admin/sections/44444444-4444-4444-8444-444444444444/registrations`

```json
{
  "title": "The Left Hand of Darkness",
  "author": "Ursula K. Le Guin",
  "isbn": "9780441478125",
  "physicalInventoryConfirmed": true
}
```

Use the returned `registrationId` for all three calls to `POST /api/v1/admin/registrations/{registrationId}/complete`. After a stable pre-add reading, send `{"action":"capture_before"}`. Place one book, then send `{"action":"placed"}`. After another stable reading measured after placement confirmation, send `{"action":"finalize"}`. Use the `copyId` from the final registration projection to look up the copy and its registered weight.

### Retrieve pending removals after page load/reconnect (public)

`GET /api/v1/borrowings/pending`

The pending and selection examples below use a separate fixture from the inventory examples above.

```json
{
  "items": [
    {
      "type": "borrowing",
      "borrowingId": "78fa9201-6a66-45a9-ae55-000000000013",
      "copyId": "11111111-1111-4111-8111-111111111111",
      "weightEventId": "78fa9201-6a66-45a9-ae55-000000000019",
      "book": { "bookId": "ab66047c-6e25-41a6-a2ed-9f4fbd76e48b", "title": "The Left Hand of Darkness", "author": "Ursula K. Le Guin", "isbn": "9780441478125" },
      "removedAt": "2026-12-10T12:01:02.000Z",
      "confirmedAt": null,
      "returnedAt": null,
      "lifecycleStatus": "awaiting_borrower_name"
    },
    {
      "type": "weight_event",
      "weightEventId": "78fa9201-6a66-45a9-ae55-000000000017",
      "sectionId": "78fa9201-6a66-45a9-ae55-000000000008",
      "direction": "removal",
      "removedAt": "2026-12-10T12:01:00.000Z",
      "resolutionStatus": "awaiting_candidate_selection",
      "candidateCombinations": [
        [
          { "copyId": "78fa9201-6a66-45a9-ae55-000000000005", "bookId": "78fa9201-6a66-45a9-ae55-000000000002", "title": "Example Title" },
          { "copyId": "78fa9201-6a66-45a9-ae55-000000000006", "bookId": "78fa9201-6a66-45a9-ae55-000000000003", "title": "Another Title" }
        ],
        [
          { "copyId": "78fa9201-6a66-45a9-ae55-000000000023", "bookId": "78fa9201-6a66-45a9-ae55-000000000024", "title": "A heavier title" }
        ]
      ]
    }
  ],
  "nextCursor": null
}
```

The response above illustrates the item fields. With no outstanding records the endpoint returns `200 OK` and `{"items":[],"nextCursor":null}`.

### Select a candidate copy for an ambiguous removal (public)

`POST /api/v1/weight-events/78fa9201-6a66-45a9-ae55-000000000017/select-copies` with `Content-Type: application/json`.

Supply an event UUID, no query parameters, and an `application/json` object containing only `copyIds`. The array accepts 1–24 UUIDs, up to the existing matching candidate cap. IDs are compared case-insensitively as an unordered set, and duplicates are invalid.

```json
{ "copyIds": ["78fa9201-6a66-45a9-ae55-000000000005", "78fa9201-6a66-45a9-ae55-000000000006"] }
```

`201 Created` after validating that the selected set is one of the offered candidate combinations:

```json
{
  "weightEventId": "78fa9201-6a66-45a9-ae55-000000000017",
  "resolutionStatus": "resolved",
  "copyIds": ["78fa9201-6a66-45a9-ae55-000000000005", "78fa9201-6a66-45a9-ae55-000000000006"],
  "borrowings": [
    {
      "borrowingId": "78fa9201-6a66-45a9-ae55-000000000014",
      "weightEventId": "78fa9201-6a66-45a9-ae55-000000000017",
      "copyId": "78fa9201-6a66-45a9-ae55-000000000005",
      "removedAt": "2026-12-10T12:01:00Z",
      "confirmedAt": null,
      "returnedAt": null,
      "lifecycleStatus": "awaiting_borrower_name"
    },
    {
      "borrowingId": "78fa9201-6a66-45a9-ae55-000000000015",
      "weightEventId": "78fa9201-6a66-45a9-ae55-000000000017",
      "copyId": "78fa9201-6a66-45a9-ae55-000000000006",
      "removedAt": "2026-12-10T12:01:00Z",
      "confirmedAt": null,
      "returnedAt": null,
      "lifecycleStatus": "awaiting_borrower_name"
    }
  ]
}
```

Each selected copy becomes `awaiting_borrower_name` and receives its own pending borrowing record linked to the shared weight event; selection does not supply or imply a borrower name. Confirm each borrowing with a mandatory name.

The selection transaction uses the shared resolution advisory lock, section and sensor locks, source reading and event locks, and deterministic inventory locks. The accepted set must be one complete stored choice for an `awaiting_candidate_selection` removal. Under lock the backend revalidates the baseline and stream, compares the stored sets with a complete bounded search using current registered weights and tolerances, and checks current selected copy and book identities. It rejects incomplete searches and evidence that has changed. Detection-time tolerances and per-candidate weights are not separately persisted. Keep tolerances stable while events are unresolved. If changes produce the same complete choices, the current evidence check cannot establish which settings were used at detection.

The transaction writes the confirmed associations, pending loans, copy statuses, resolved event timestamp, and verified baseline together. It preserves the full candidate list, the processed source reading, and newer observations. Copy IDs and borrowing summaries sort by copy UUID. Responses use `Cache-Control: no-store`. The same set retried after selection returns `200 OK` with the original loan IDs and their current persisted lifecycle values, even after return. A different set conflicts. Automatic unique resolutions remain ineligible for public selection.

After success, refresh the pending feed, borrowing details or history, and affected inventory. To resume later queued readings in the controlled simulator, use its existing `process` command. The HTTP handler does not drain the queue. Failed follow-up processing leaves the selection committed. Live recovery still requires an approved hardware progress and retry policy. The response and retry conventions remain provisional for team review.

| HTTP status | Error code | Meaning |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Invalid event UUID, query parameters, or JSON payload. |
| 404 | `WEIGHT_EVENT_NOT_FOUND` | A valid UUID does not identify a weight event. |
| 409 | `WEIGHT_EVENT_NOT_SELECTABLE` | The event is ineligible for public selection. |
| 409 | `WEIGHT_EVENT_INCONSISTENT` | Stored event, reading, or historical resolution evidence is inconsistent. |
| 409 | `SELECTION_NOT_OFFERED` | The requested set is not a complete stored option. |
| 409 | `SELECTION_CONFLICT` | A different option already resolved the event. |
| 409 | `SELECTION_UNSAFE` | Current section or stream evidence blocks safe resolution. |
| 409 | `CANDIDATE_EVIDENCE_CHANGED` | Stored choices no longer agree with current matching or inventory evidence. |
| 503 | `SELECTION_LOCK_BUSY` | A required lock is busy. Retry the same request. |

### Confirm an existing pending borrowing (public)

`POST /api/v1/borrowings/78fa9201-6a66-45a9-ae55-000000000013/confirm` with `Content-Type: application/json`.

```json
{ "borrowerName": "Alex Morgan" }
```

`200 OK` (updates the existing record):

```json
{
  "borrowingId": "78fa9201-6a66-45a9-ae55-000000000013",
  "copyId": "11111111-1111-4111-8111-111111111111",
  "removedAt": "2026-12-10T12:00:02Z",
  "borrowerName": "Alex Morgan",
  "confirmedAt": "2026-12-10T12:05:00Z",
  "returnedAt": null,
  "lifecycleStatus": "borrowed"
}
```

This response uses `Cache-Control: no-store`. Repeating the same trimmed name for an open confirmed loan returns `200` with its original `confirmedAt`. Refresh the pending feed, borrowing detail or history, and affected inventory after success. These retry and conflict conventions remain provisional for team review.

| HTTP status | Error code | Meaning |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Invalid UUID, query parameters, or JSON payload. |
| 404 | `BORROWING_NOT_FOUND` | A valid UUID does not identify a borrowing. |
| 409 | `BORROWER_NAME_CONFLICT` | The open confirmed loan already has a different name. |
| 409 | `BORROWING_NOT_CONFIRMABLE` | The borrowing has already been returned or cancelled. |
| 409 | `BORROWING_INCONSISTENT` | The borrowing, original removal, or copy is inconsistent. |
| 409 | `CONFIRMATION_DEFERRED` | Section evidence needs processing or review before confirmation can safely commit. |
| 503 | `BORROWING_LOCK_BUSY` | A required lock is busy. Retry the same request. |

### Return before name confirmation / return after confirmation

No public request is required for an automatically resolved return. After a successful queue transaction, the stream emits this frame. The final blank line terminates it.

```text
event: copy.returned
data: {"borrowingId":"264f2817-cc39-4ee5-803f-28dff35d4c95","copyId":"11111111-1111-4111-8111-111111111111","sectionId":"44444444-4444-4444-8444-444444444444"}

```

The REST borrowing detail below illustrates a return before name confirmation. A previously confirmed loan instead ends as `returned`. An unambiguous original-section return sets the copy to `available` and preserves its assigned section. A suspected wrong-section return leaves the loan open and the assignment unchanged. If processing records the corresponding unresolved event, the SSE payload has the detecting section and no candidate identities.

```text
event: weight-event.resolution-required
data: {"weightEventId":"9e26064e-27b2-43fa-9801-eec7836a1a46","sectionId":"44444444-4444-4444-8444-444444444444","direction":"return","resolutionStatus":"awaiting_admin_resolution"}

```

### Public borrowing details

`GET /api/v1/borrowings/264f2817-cc39-4ee5-803f-28dff35d4c95`

```json
{
  "borrowingId": "264f2817-cc39-4ee5-803f-28dff35d4c95",
  "copyId": "ec47e078-bc22-4bf8-a0ee-436579a2b331",
  "weightEventId": "9e26064e-27b2-43fa-9801-eec7836a1a46",
  "book": {
    "bookId": "ab66047c-6e25-41a6-a2ed-9f4fbd76e48b",
    "title": "The Left Hand of Darkness",
    "author": "Ursula K. Le Guin",
    "isbn": "9780441478125"
  },
  "borrowerName": null,
  "removedAt": "2026-12-10T12:00:02.000Z",
  "confirmedAt": null,
  "returnedAt": "2026-12-10T12:10:00.000Z",
  "lifecycleStatus": "returned_unconfirmed"
}
```

### Public borrowing history

`GET /api/v1/borrowings/history?copyId=ec47e078-bc22-4bf8-a0ee-436579a2b331&from=2026-12-10T00:00:00Z&to=2026-12-11T00:00:00Z&limit=1`

```json
{
  "items": [
    {
      "borrowingId": "78fa9201-6a66-45a9-ae55-000000000013",
      "copyId": "ec47e078-bc22-4bf8-a0ee-436579a2b331",
      "weightEventId": "78fa9201-6a66-45a9-ae55-000000000020",
      "book": { "bookId": "ab66047c-6e25-41a6-a2ed-9f4fbd76e48b", "title": "The Left Hand of Darkness", "author": "Ursula K. Le Guin", "isbn": "9780441478125" },
      "borrowerName": "Alex Morgan",
      "removedAt": "2026-12-10T12:00:02.000Z",
      "confirmedAt": "2026-12-10T12:05:00.000Z",
      "returnedAt": null,
      "lifecycleStatus": "borrowed"
    }
  ],
  "nextCursor": null
}
```

### Admin authentication

`POST /api/v1/admin/auth/login` with `Content-Type: application/json`.

```json
{ "email": "admin@example.test", "password": "<secret>" }
```

```json
{
  "accessToken": "<token>",
  "tokenType": "Bearer",
  "expiresIn": 3600,
  "expiresAt": "2026-12-11T19:00:00.000Z",
  "admin": { "adminId": "78fa9201-6a66-45a9-ae55-000000000021", "email": "admin@example.test", "isActive": true }
}
```

This example shows the implemented login response with placeholders. Never include real credentials or tokens in examples or source control.

## 10. HTTP status codes and error responses

| Code | Meaning |
|---|---|
| `200 OK` | Successful read or update, including confirmation of an existing borrowing. |
| `201 Created` | New device reading persisted or candidate selection creates pending borrowings. |
| `202 Accepted` | Locate command stored or equivalent queued command reused. |
| `204 No Content` | Successful operation with no response body. |
| `400 Bad Request` | Invalid JSON, missing borrower name, or malformed parameters. |
| `401 Unauthorized` | Missing/invalid admin or device credentials. |
| `403 Forbidden` | Device outside controller scope, unsupported device type, or disallowed SSE origin. |
| `404 Not Found` | Resource does not exist, or the method and path do not match an implemented `/api/v1` route (`ROUTE_NOT_FOUND`). |
| `405 Method Not Allowed` | HEAD on the GET-only SSE stream. |
| `409 Conflict` | Domain conflict. See the endpoint error table for the code. |
| `413 Content Too Large` | The JSON request body exceeded the parser limit (`PAYLOAD_TOO_LARGE`). |
| `429 Too Many Requests` | Rate limit exceeded. |
| `500 Internal Server Error` | Unexpected backend failure. |
| `503 Service Unavailable` | Database or required service temporarily unavailable. |

API errors before response headers are sent use the JSON envelope below. On versioned routes, malformed URL parameter encoding or malformed JSON can yield `400 VALIDATION_ERROR`. JSON parsing outside login uses the shared Express limit of 100 KiB and can return `413 PAYLOAD_TOO_LARGE` before the route handler. Unexpected errors return `500 INTERNAL_ERROR` and recognized temporary database failures return `503 SERVICE_UNAVAILABLE`. After an SSE connection opens, transport failure closes the connection. In the envelope, `details` is optional and `requestId` is a UUID.

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "borrowerName is required.",
    "details": [
      { "field": "borrowerName", "issue": "must be a non-empty string" }
    ],
    "requestId": "78fa9201-6a66-45a9-ae55-000000000022"
  }
}
```

Clients branch on HTTP status and stable `error.code`, not the human-readable message. Do not return stack traces, admin credentials, or device secrets.
