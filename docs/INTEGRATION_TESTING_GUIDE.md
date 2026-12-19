# Smart Bookshelf integration testing guide

> **Starting the standard Express backend does not automatically activate continuous weight-queue processing.** A reading receipt proves persistence. To test a physical removal through to a loan, first arrange approved processing for the isolated fixture. See [processing prerequisites](#controlled-processing).

## Contents

1. [Scope and ownership](#scope-and-ownership)
2. [Verification levels](#verification-levels)
3. [Recorded baseline](#recorded-baseline)
4. [Environment isolation](#environment-isolation)
5. [Database safety](#database-safety)
6. [Prepare a disposable run](#prepare-a-disposable-run)
7. [Automated inventory](#automated-inventory)
8. [Full regression](#full-regression)
9. [Focused runs](#focused-runs)
10. [API verification](#api-verification)
11. [Database integrity](#database-integrity)
12. [Interactive simulator](#interactive-simulator)
13. [Controlled HTTP harness](#controlled-http-harness)
14. [Connected backend scenario](#connected-backend-scenario)
15. [Browser plan](#browser-plan)
16. [Public event synchronization](#public-event-synchronization)
17. [Arduino bench plan](#arduino-bench-plan)
18. [Controlled processing](#controlled-processing)
19. [LED test matrices](#led-test-matrices)
20. [End-to-end matrix](#end-to-end-matrix)
21. [Failure injection and recovery](#failure-injection-and-recovery)
22. [Audit regression record](#audit-regression-record)
23. [Evidence templates](#evidence-templates)
24. [Defect triage](#defect-triage)
25. [Acceptance gates](#acceptance-gates)
26. [Cleanup and restoration](#cleanup-and-restoration)
27. [Related documentation](#related-documentation)

## Scope and ownership

Use this guide to reproduce the Phase 6 backend checks and plan the first integrated shelf trial. Backend code was merged through PR #7 at `76dad3201d8575b01aa18e883b724131f1f2aa00`. The documentation baseline is `docs/backend-handoff` at `2098ab81d70256bdecc9fc03338b7a17b819694b`. Record the actual revisions under test separately.

- **Backend (B)** owns disposable environments, API, database assertions, audit evidence and coordination of controlled processing.
- **Frontend (F)** owns origin configuration, browser requests, session isolation, views and refresh evidence.
- **Hardware (H)** owns wiring and mechanical safety, calibration, controller identity, durable delivery, clocks and observed GPIO behavior.
- **Operator (O)** manages authorized test accounts, credentials, physical inventory and recovery clearance. All teams compare the same timeline before accepting integrated results.

**Recorded** refers to historical evidence for the merged backend. **Pending** identifies planned checks without execution evidence. **Blocked** identifies a missing prerequisite. No runs were performed to prepare this guide. Neither Phase 7 nor deployment is authorized here.

## Verification levels

```mermaid
flowchart TD
    U[Unit logic] --> D[PostgreSQL constraints and transactions]
    D --> A[HTTP API and simulated controllers]
    A --> F[Pending browser checks]
    A --> H[Pending Arduino bench checks]
    F --> E[Blocked integrated shelf trial]
    H --> E
    Q[Approved processing arrangement] --> E
    E --> P[Future deployment verification]
```

Unit tests isolate logic. Database tests exercise real constraints, contention and rollback. HTTP tests use actual routing and response serialization. Simulated controllers add ordered sensor input or LED acknowledgements. Browser tests must show the rendered state. Bench tests require measured sensor and output traces. End-to-end tests correlate all layers. Future deployment checks address transport, routing and service configuration. Regression testing repeats affected levels and the full applicable suite after changes.

## Recorded baseline

The [Phase 6 evidence](PHASE_6_COMPLETION_REPORT.md#final-merged-checkpoint) records **436 passes across 33 files** with zero failures, skips or cancellations. The 431 host tests and five container seed tests sum to 436. The 15 final focused tests, earlier affected runs, API and database smoke tests and connected case overlap the full suite. Count each test once, including seed.

The final Phase 6 and post-merge records together cover four migrations on clean disposable PostgreSQL 17, successful Prisma schema validation and HTTP health, 52 route definitions, 62 parsed API contract JSON examples and 100 JavaScript syntax checks. These are separate verification measures. Parsing examples and counting routes cannot establish HTTP behavior. Static inventory can confirm file and definition counts. Historical runner totals come from recorded runs because loops and nested subtests expand at runtime.

## Environment isolation

```mermaid
flowchart LR
    Dev[Ordinary development] --> V[Development volume]
    Host[Serial host suites] --> T[Test project temporary PostgreSQL]
    Seed[Seed container on test network] --> T
    Sim[Loopback simulator] --> S[Separate simulator temporary PostgreSQL]
    Bench[Future authorized bench] --> I[Isolated synthetic inventory]
    Remote[Future deployed checks] --> R[Approved staging environment]
```

| Environment | Boundary and use |
|---|---|
| Development | PostgreSQL 17 on loopback 5432, named volume `postgres_data`. Keep out of all test procedures |
| Automated | Project `smart-bookshelf-db-tests`, temporary PostgreSQL storage, dynamic host loopback port. Host targets `smart_bookshelf_test`. Seed targets a different database inside that project |
| Simulator | Project `smart-bookshelf-simulator`, independent temporary cluster, database `smart_bookshelf_test_simulator`. Dedicated shell and app process |
| Physical bench | Pending isolated backend and synthetic database with approved device mapping and limited network access. The Arduino reaches only the API. Never redirect guarded suites to this populated fixture |
| Deployment | Future authorized staging origin and segregated data. No production fault injection or automated fixture writes |

Use the [verified toolchain](../README.md#verified-development-toolchain) and [backend prerequisites](../software/backend/README.md#prerequisites). Reference versions include Node.js 24.24.0, npm 11.21.3, Prisma CLI, Client and PostgreSQL adapter 7.10.1, pg 8.23.1, Docker Engine 29.8.1 and Compose 5.5.1. Use locked backend dependencies and a generated Prisma Client before testing. Docker must support the PostgreSQL 17 and Node 24 slim containers. Reserve different projects and ports for independent runs.

## Database safety

**Stop on any identity or guard failure.** Never aim automated tests at development, production or an arbitrary populated cluster. Never bypass guards, reset an unverified target, delete the development volume or use broad Docker cleanup. Run one write suite at a time per disposable database.

- [Host guard](../software/backend/tests/integration/test-database.js) requires `SMART_BOOKSHELF_DB_TEST=1`, non-production mode and `SMART_BOOKSHELF_TEST_DATABASE_URL`. The [disposable helper](../software/backend/tests/integration/disposable-database.js) checks `postgresql:`, host `127.0.0.1`, explicit port other than 5432, user `bookshelf_test`, no query overrides and case-insensitive database pattern `^smart_bookshelf_test(?:_[a-z0-9_]+)?$`.
- The guard connection fixes read-only startup options. It verifies database, session user, PostgreSQL major 17 and server setting `smart_bookshelf.disposable_seed_test=on`. The session holds database-scoped advisory lock `pg_try_advisory_lock(170024, 2)` through cleanup. Expect exactly the 15 application tables, 11 public enums, four ordered finished migrations without rollback and zero application rows. Tests write through their own connections.
- The [test Compose file](../software/database/docker-compose.test.yml) sets the marker and uses tmpfs. The [development configuration](../software/database/docker-compose.yml) uses persistent storage. The test marker is a safeguard, never permission to repurpose a cluster. **Prisma migration deployment precedes suite guards**. Verify the Compose project, URL and binding before deploying.
- The [seed suite](../software/backend/tests/integration/seed.test.js) runs inside the disposable PostgreSQL network namespace. Its own loopback 5432 and `smart_bookshelf` satisfy the [seed entry point](../software/backend/prisma/seed.js). It checks test opt-in, password, identity, marker, lock and fixture emptiness. The child controls `SMART_BOOKSHELF_ALLOW_DEV_SEED` to test refusal and authorized transactions. Never enable the development seed on the host for regression. This entry point does not use the host port rule.
- The simulator requires its own opt-in and URL plus the empty disposable verifier. It never falls back to development. Standalone unit tests and the HTTP audit refusal checks need no live PostgreSQL.
- Inventory tests compare application snapshots. Database cases roll back ordinary transactions and explicitly remove owned concurrency fixtures. Other suites commit real workflow state and clean their own fixtures. Seed tests check fixture IDs and remove owned rows. A failed cleanup requires investigation or disposal of the verified dedicated project. Do not truncate tables to force a pass.

## Prepare a disposable run

Use the complete [PowerShell setup and smoke block](../software/backend/README.md#database-integration-tests) once from the repository root in a fresh shell with no development URL override. Keep that shell open. The block already executes smoke and seed checks. Do not copy just the migration line.

1. Verify prerequisites, unused project name and non-production shell. Generate a fresh GUID password in `SMART_BOOKSHELF_TEST_PASSWORD` as shown. Keep it private.
2. Check `$composeTest` points to the test Compose file and dedicated project. Wait for healthy PostgreSQL. Inspect the returned binding and reject anything except a separate dynamic loopback port.
3. Compose creates the isolated seed database. Create the separate host database as `bookshelf_test`. Derive the URL using the encoded password and verified port. Set the test URL and opt-in above.
4. Save the original `DATABASE_URL`. From `software/backend` the block temporarily selects each disposable database and runs `npx.cmd prisma migrate deploy` against both. Confirm the four migrations before fixture writes. It selects the host test URL for smoke checks and restores the previous value and directory in `finally`.
5. Require exit code zero immediately after every external command. Stop on failure, retain the first output and inspect the target before retrying. Run seed only from the root using the setup block's Compose service. Keep the two database identities distinct.

## Automated inventory

Paths are repository-relative. Each row describes assertions in the existing source and belongs to the [recorded baseline](#recorded-baseline). **U** = unit, backend dependencies only. **A** = standalone HTTP and guard checks with local process access. **D** = integration with guarded empty disposable PostgreSQL and generated client, including local HTTP or child processes as needed. **S** = separately migrated disposable seed database and Compose container. U and A require no live database. U, A and D form the host run. No per-file runtime totals are inferred.

| Test file | Class | Subsystem | Evidence checked |
|---|---|---|---|
| [`software/backend/tests/unit/admin-cli.test.js`](../software/backend/tests/unit/admin-cli.test.js) | U | Operator CLI | Prompt handling, refusal codes and sanitized failures |
| [`software/backend/tests/unit/admin-token.test.js`](../software/backend/tests/unit/admin-token.test.js) | U | Bearer parser | Canonical unpadded tokens, missing and repeated headers |
| [`software/backend/tests/unit/login-rate-limit.test.js`](../software/backend/tests/unit/login-rate-limit.test.js) | U | Login throttle | Independent account and source windows, waiting time and tracking capacity |
| [`software/backend/tests/unit/password-security.test.js`](../software/backend/tests/unit/password-security.test.js) | U | Password handling | Hash verification, malformed profiles and invalid inputs |
| [`software/backend/tests/unit/weight-matching.test.js`](../software/backend/tests/unit/weight-matching.test.js) | U | Combination search | Reference comparisons, invalid tolerances, repeated IDs and incomplete search |
| [`software/backend/tests/integration/audit.test.js`](../software/backend/tests/integration/audit.test.js) | A | HTTP infrastructure | Redacted 413, JSON 404, health, SSE shutdown and unsafe target refusal |
| [`software/backend/tests/integration/database.test.js`](../software/backend/tests/integration/database.test.js) | D | Database | Foreign keys, registration checks, three concurrent partial-index conflicts, rollback and disconnect |
| [`software/backend/tests/integration/inventory.test.js`](../software/backend/tests/integration/inventory.test.js) | D | Public API | List and detail shapes, paging, errors and before/after row snapshots |
| [`software/backend/tests/integration/admin-accounts.test.js`](../software/backend/tests/integration/admin-accounts.test.js) | D | Operator accounts | Provisioning, reset, revocation and rollback on failure |
| [`software/backend/tests/integration/admin-audit.test.js`](../software/backend/tests/integration/admin-audit.test.js) | D | Audit transactions | Authorization proof, snapshots, rollback and revoked session |
| [`software/backend/tests/integration/admin-book.test.js`](../software/backend/tests/integration/admin-book.test.js) | D | Book metadata | Create and edit, authorization and preserved records after rejection |
| [`software/backend/tests/integration/admin-bookcase.test.js`](../software/backend/tests/integration/admin-bookcase.test.js) | D | Bookcase metadata | Persisted updates, public detail, validation and body limits |
| [`software/backend/tests/integration/admin-shelf.test.js`](../software/backend/tests/integration/admin-shelf.test.js) | D | Hierarchy | Section creation and renumbering without replacing populated sections |
| [`software/backend/tests/integration/admin-hierarchy-deletion.test.js`](../software/backend/tests/integration/admin-hierarchy-deletion.test.js) | D | Deletion | Eligibility, audit failure rollback and lock contention |
| [`software/backend/tests/integration/admin-login.test.js`](../software/backend/tests/integration/admin-login.test.js) | D | Login HTTP | Independent concurrent sessions, password handling, busy and retry responses |
| [`software/backend/tests/integration/admin-sessions.test.js`](../software/backend/tests/integration/admin-sessions.test.js) | D | Session HTTP | Profile, expiry, selective logout and overlapping revocation |
| [`software/backend/tests/integration/admin-section.test.js`](../software/backend/tests/integration/admin-section.test.js) | D | Section hold | Timed audit evidence and deferred confirmation, selection and resolution |
| [`software/backend/tests/integration/admin-device.test.js`](../software/backend/tests/integration/admin-device.test.js) | D | Connected workflows | Provisioning, registration, capacity, fault boundaries, leases, event decisions, cancellation and reconciliation |
| [`software/backend/tests/integration/device.test.js`](../software/backend/tests/integration/device.test.js) | D | Device authentication | Scope, retirement, stale input and concurrent contact ordering |
| [`software/backend/tests/integration/section-status.test.js`](../software/backend/tests/integration/section-status.test.js) | D | Connectivity | Effective offline boundary, reconnection, public shape and unchanged rows |
| [`software/backend/tests/integration/locate.test.js`](../software/backend/tests/integration/locate.test.js) | D | Locate HTTP | Issued command, concurrent reuse and unchanged inventory |
| [`software/backend/tests/integration/polling.test.js`](../software/backend/tests/integration/polling.test.js) | D | LED protocol | Health gating, ACK deadlines, terminal replay, assignment and rollback |
| [`software/backend/tests/integration/weight-reading.test.js`](../software/backend/tests/integration/weight-reading.test.js) | D | Ingestion | 201 and 200, gaps, concurrent retry, ignored and overload evidence |
| [`software/backend/tests/integration/weight-detection.test.js`](../software/backend/tests/integration/weight-detection.test.js) | D | Classification | Noise boundary, baseline validity, ordered observations and registration blocks |
| [`software/backend/tests/integration/weight-matching.test.js`](../software/backend/tests/integration/weight-matching.test.js) | D | Candidate eligibility | Eligible copies and loans, foreign candidates and bounded search |
| [`software/backend/tests/integration/weight-resolution.test.js`](../software/backend/tests/integration/weight-resolution.test.js) | D | Removal | Unique atomic removal, pending inventory, invalid candidates and late rollback |
| [`software/backend/tests/integration/weight-return.test.js`](../software/backend/tests/integration/weight-return.test.js) | D | Return | Confirmed and unconfirmed returns, mixed sets, foreign evidence, rollback and SSE |
| [`software/backend/tests/integration/unresolved-weight-event.test.js`](../software/backend/tests/integration/unresolved-weight-event.test.js) | D | Unresolved evidence | Status mapping, retained evidence, silent retry and blocked matching |
| [`software/backend/tests/integration/weight-queue.test.js`](../software/backend/tests/integration/weight-queue.test.js) | D | Queue | Ordered processing, foreign tails, drift, direct writer guards and replay |
| [`software/backend/tests/integration/pending-borrowings.test.js`](../software/backend/tests/integration/pending-borrowings.test.js) | D | Public borrowing | Confirmation replay and contention, selection, SSE and REST recovery |
| [`software/backend/tests/integration/hardware-simulator.test.js`](../software/backend/tests/integration/hardware-simulator.test.js) | D | Simulator process | Startup refusal, ambiguous moves, replay and unconfirmed history |
| [`software/backend/tests/integration/weight-http-harness.test.js`](../software/backend/tests/integration/weight-http-harness.test.js) | D | Controlled HTTP | Restart and replay, processor failure, committed receipts and baseline |
| [`software/backend/tests/integration/seed.test.js`](../software/backend/tests/integration/seed.test.js) | S | Container seed | Missing opt-in, 15 linked fixtures, unchanged rerun, modified fixture and late rollback |

The three integration helpers for disposable identity, guarded test setup and [SSE frame handling](../software/backend/tests/integration/event-stream.js) are support modules. They do not add test files to the count.

## Full regression

Follow [Full regression](../software/backend/README.md#full-regression) from the root in the prepared test shell. There is no aggregate `npm test` script in [package.json](../software/backend/package.json).

```mermaid
flowchart TD
    A[Verify dedicated project and migrations] --> B[API and database smoke]
    B --> C[Container seed suite once]
    C --> D[Enumerate 32 host files excluding seed]
    D --> E[Serial host execution]
    E --> F[Record both totals and warnings]
    F --> G[Verify cleanup and restore environment]
    A -->|Guard failure| H[Stop and preserve original evidence]
    E -->|Failure| H
```

The authoritative block checks opt-in and URL, saves `DATABASE_URL`, enters `software/backend`, assigns the guarded URL, enumerates `(Get-ChildItem tests -Recurse -Filter *.test.js -Exclude seed.test.js).FullName` and runs `node --test --test-concurrency=1 @files`. Verify 32 paths and no seed file before execution. Preserve exit code and output. Restore the URL and directory even after errors. Use the same run's separately recorded `docker @composeTest run --rm seed-tests` result from the root. If repeated, keep attempt records separate.

Record date, tested commit, actual paths, total, pass, fail, skipped, cancelled, warnings and exit code for each runner. Compare their disjoint sums with the baseline. Count Node's reported tests, including nested seed results, once. Record missing files, skips, cancellations or count drift for investigation even with a zero exit code.

## Focused runs

Use [individual suite instructions](../software/backend/README.md#individual-suites) in the prepared shell. The following PowerShell block runs only the final audit subset from the repository root after verifying the dedicated setup above. Each database suite still performs its own guard.

```powershell
if ($env:SMART_BOOKSHELF_DB_TEST -ne '1' -or -not $env:SMART_BOOKSHELF_TEST_DATABASE_URL) {
    throw 'Prepare the disposable test environment first.'
}
$previousDatabaseUrl = $env:DATABASE_URL
Push-Location software\backend -ErrorAction Stop
try {
    $env:DATABASE_URL = $env:SMART_BOOKSHELF_TEST_DATABASE_URL
    node --test --test-concurrency=1 --test-name-pattern='Final audit' tests/integration/admin-device.test.js
    if ($LASTEXITCODE -ne 0) { throw 'Final audit regressions failed.' }
} finally {
    $env:DATABASE_URL = $previousDatabaseUrl
    Pop-Location
}
```

Expect eight registration cases (four interruption stages on initial and commissioned sections), three standalone boundary, compatibility and capacity cases, and four cancellation/restoration digest cases (3 and 33 copies). Confirm all 15 matched. Filtered runs can omit unrelated cases.

For a single investigation substitute **one** command below for the Node line inside that block, preserving exit handling. The catalogue also gives the exact file for every other suite. Use `node --test --test-concurrency=1` followed by its backend-relative test path for an individual host file. Never include seed in host selection.

| Focus | Command from software/backend |
|---|---|
| API smoke | `npm.cmd run test:api` |
| Database smoke | `npm.cmd run test:db` |
| Authentication and session | `node --test --test-concurrency=1 tests/integration/admin-login.test.js tests/integration/admin-sessions.test.js` |
| Administrative audit | `node --test --test-concurrency=1 tests/integration/admin-audit.test.js` |
| Heartbeats | `node --test tests/integration/device.test.js` |
| Ingestion | `node --test tests/integration/weight-reading.test.js` |
| Classification | `node --test tests/integration/weight-detection.test.js` |
| Matching | `node --test --test-concurrency=1 tests/unit/weight-matching.test.js tests/integration/weight-matching.test.js` |
| Removal | `node --test tests/integration/weight-resolution.test.js` |
| Return | `node --test tests/integration/weight-return.test.js` |
| Unresolved events | `node --test tests/integration/unresolved-weight-event.test.js` |
| Queue | `node --test tests/integration/weight-queue.test.js` |
| Locate and polling | `node --test --test-concurrency=1 tests/integration/locate.test.js tests/integration/polling.test.js` |
| Borrowing | `node --test tests/integration/pending-borrowings.test.js` |
| Reconciliation, registration and leases | `node --test --test-concurrency=1 tests/integration/admin-device.test.js` |
| Simulator regressions | `node --test --test-concurrency=1 tests/integration/hardware-simulator.test.js` |
| Connected case | `node --test --test-concurrency=1 --test-name-pattern='Phase 6 connected HTTP' tests/integration/admin-device.test.js` |

Use focused checks to isolate a failure or verify an approved correction. Retain the full regression as a separate gate.

## API verification

Use the [contract operation table](API_CONTRACT.md) as a checklist. Expand [app mounts](../software/backend/src/app.js) and router paths, normalize parameter notation and compare unique method/path pairs both ways. Inventory 11 + borrowing 5 + administrator workflows 30 (19 on the admin router including public login, 11 metadata writes) + public SSE 1 = **47 frontend**. Add four [controller routes](../software/backend/src/routes/device.routes.js) and one public health check = **52**. Use only the 52 operation rows. Exclude automatic HEAD behavior and concrete URLs in later worked examples. No queue trigger exists.

For each pair record route source, role, allowed query and body, required fields and types, success schema and status, invalid input, wrong credentials, wrong ownership, side effects, repeat and cleanup. Follow the contract's distinction between ignored and prohibited parameters. Inspect JSON errors under `error` for code, safe message and request ID, plus details when present. Compare persisted rows, timestamps, audit count and notifications before and after each request. Link the matching assertion or mark behavior untested.

| Probe in an authorized fixture | Positive evidence | Negative or repeat probe |
|---|---|---|
| GET /api/health | 200 with body below, process alive | Separately require GET /api/v1/books?limit=1 to return 200 with items and nullable nextCursor. Invalid limit 0 gives 400 |
| POST /api/v1/admin/auth/login and GET /api/v1/admin/me | 200 opaque session then active profile | Invalid login 401 INVALID_CREDENTIALS. Missing protected token 401 ADMIN_AUTH_REQUIRED |
| POST /api/v1/devices/{deviceId}/heartbeat | 200 deviceId and receivedAt | Missing credential 401, valid token outside scope 403, stale 409 |
| POST /api/v1/devices/{deviceId}/readings | 201 durable receipt | Identical replay 200 same UUID, changed evidence under same ID 409 |
| GET /api/v1/devices/{deviceId}/commands | 200 items for online LED | Query 400, sensor 403. Repeated poll leaves status unchanged |
| POST /api/v1/devices/{deviceId}/commands/{commandId}/ack | 200 commandId and status | Wrong owner 404, premature completion 409. No new heartbeat |
| POST /api/v1/borrowings/{borrowingId}/confirm | Fictional request below returns 200 with borrowed state for eligible pending loan | Blank name 400, incompatible changed name 409. No duplicate audit or success event |

Health response:

```json
{"status":"ok","message":"Backend is running"}
```

Name confirmation request:

```json
{"borrowerName":"Alex Example"}
```

For a sensor probe use the assigned UUID in path and body, a scoped controller Bearer credential and current UTC. Synthetic heartbeat request and corresponding HTTP 200 response:

```json
{"deviceId":"22222222-2222-4222-8222-222222222222","status":"online","reportedAt":"2026-12-10T12:00:00.000Z"}
```

```json
{"deviceId":"22222222-2222-4222-8222-222222222222","receivedAt":"2026-12-10T12:00:00.250Z"}
```

Replace the example time for a new report. Confirm effective contact separately because an older receipt can lose the update race. Use actual assigned fixture IDs and [controller request examples](HARDWARE_INTEGRATION_GUIDE.md#controller-endpoint-reference). Never send real borrower information, operator tokens as device credentials or controller secrets to the browser.

## Database integrity

Compare [Prisma schema](../software/backend/prisma/schema.prisma), [migration SQL](../software/backend/prisma/migrations) and the [database design](DATABASE_DESIGN.md). Check these groups before interpreting HTTP results.

| Models | Evidence to inspect |
|---|---|
| Admin, AdminSession, AuditLog | Account ownership, token hash uniqueness, expiry and revocation ordering, transaction-bound audit snapshots |
| Bookcase, Shelf, Section | Foreign keys, shelf number uniqueness within case, section position and side, measured versus verified baseline and nullable capacity |
| Book, BookCopy, Borrowing | Metadata links, archive evidence, registered weight, one open loan per copy and consistent lifecycle |
| Device, DeviceCommand, WeightReading | Active type slot per section, assignment, command times, database-enforced per-device message ID uniqueness and application-enforced sequence continuity, exact decimal grams |
| WeightEvent, WeightEventCopy, RegistrationSession | Reading links, signed change, copy associations, before/after dependencies and one active registration per section |

Check all 11 enums against migration history: `SectionSide`, `BookCopyStatus`, `DeviceType`, `DeviceStatus`, `DeviceCommandType`, `DeviceCommandStatus`, `WeightReadingProcessingStatus`, `WeightEventDirection`, `WeightEventResolutionStatus`, `BorrowingLifecycleStatus`, `RegistrationState`.

Verify four migrations in order: `20261210172756_init_database`, `20261210190000_registration_reading_dependencies`, `20261211172301_admin_session_foundation`, `20261213090000_section_weight_capacity`. Inspect finished timestamps and absence of rollback. Use database tests for foreign keys, checks, composite uniqueness and competing writes on the three partial unique indexes (open borrowing, active device and active registration). Verify slot release on lifecycle transition.

Compare decimals as exact values including fractional grams. SQL numeric storage is distinct from HTTP lexical checks (no exponent, at most three fractional digits). Applications additionally enforce contiguous sequence, matching evidence, two-section creation, reserved mass, consistent loan/copy transitions and authorization. Force failures only through existing disposable test fixtures. Compare snapshots for zero partial inventory, loan, baseline or audit effects. Previously committed readings should survive later processor rollback. Retain historical associations and original receipts through replay and retirement.

## Interactive simulator

Follow [the complete simulator block](../software/backend/README.md#interactive-hardware-simulator) in a separate fresh root PowerShell session. Check the project and temporary loopback binding, generated `SMART_BOOKSHELF_TEST_PASSWORD`, private `SMART_BOOKSHELF_SIM_DATABASE_URL`, `SMART_BOOKSHELF_SIMULATOR=1` and non-production mode. Deploy all four migrations only on that verified simulator target and restore the temporary URL. `SMART_BOOKSHELF_SIM_PORT` defaults to 3000, accepts 0 for an ephemeral port and must be an integer through 65535. Avoid collisions. The block launches `node scripts/hardware-simulator.js` from `software/backend`. Check startup output and use the printed loopback address, including its actual port.

The [simulator](../software/backend/scripts/hardware-simulator.js) creates a synthetic sensor and copies A 350 g, B 450 g and C 600 g. Start with all present, verified 1400 g, sequence 40. Compare `status` with REST and SSE from a second terminal. Physical simulation, sensor total and inferred inventory can differ. The simulator explicitly processes queued work. It has **no LED fixture**, no provisioned administrator workflow and no durable controller storage.

Start each row from a fresh isolated session unless continuing steps within a row. Record status before and after, message and receipt IDs, copy and borrowing IDs, events and final baseline. Use the linked setup guide's second-terminal HTTP examples.

| Scenario | Actions and expected observations |
|---|---|
| Ordered movement | `help`, `status`, `remove A`, `remove B`, `return A`, `status`. Totals 1050, 600, 950 g. A returned unconfirmed, B pending, C unchanged |
| Confirmed return | Open GET /api/v1/events first. `remove A`, find the pending ID using GET /api/v1/borrowings/pending, POST the name above to its confirmation route, verify borrowed detail and history, then `return A`. Expect available and 1400 g |
| Multiple copies | `remove A B` leaves 600 g. `return A B` restores 1400 g. Use one or more distinct labels A, B, C currently eligible for that movement. Reject repeated or impossible selections |
| Ambiguity | In a separate simulator shell set SMART_BOOKSHELF_WEIGHT_MATCH_GRAMS to 100 before launch. `remove B` offers A or B. POST the complete B selection as copyIds to /api/v1/weight-events/{weightEventId}/select-copies. Expect 201 then 200 on identical replay. Confirm and return B. Clear the override after exit |
| Deferred return | Repeat the ambiguity setup. `return B` before selection, select B, then `process` to retry eligible queued work. Check returned_unconfirmed. Processing alone cannot decide an unresolved event |
| Independent total | `weight 950` with all books present creates an offset of −450 g. Verify the virtual set is unchanged even if the backend infers removal. The offset persists through moves. Set weight to the present sum to clear it. Use a nonnegative plain decimal within reading precision |
| Uncertain delivery | When delivery is pending use `retry` for the same in-memory payload. Observe one durable row and no advance to a new move until receipt. Use the harness for deliberate loss. `process` adds no reading |

Exit with `quit` or Ctrl+C. After a forced termination dispose of that dedicated project before restarting. No calibration or Arduino restart conclusion follows from this terminal.

## Controlled HTTP harness

After disposable test preparation use the [harness instructions](../software/backend/README.md#controlled-http-integration-harness). The exact command from `software/backend` in the same guarded shell is `node --test --test-reporter=tap --test-concurrency=1 tests/integration/weight-http-harness.test.js`. Require zero exit status and save sanitized TAP diagnostics.

One shelf has an instrumented section with A/B/C as above and an empty uninstrumented section. Express runs as a child on ephemeral loopback. Keep the same disposable PostgreSQL state across child restart.

```mermaid
sequenceDiagram
    participant H as HTTP test harness
    participant E as Express child
    participant D as Disposable PostgreSQL
    H->>E: Authenticated sequence 41 at 1050 g
    E->>D: Persist queued reading
    E-->>H: 201, harness discards body
    H->>E: Restart child with same database
    H->>E: Replay identical journal entry
    E-->>H: 200 original receipt
    H->>E: Sequence 42 at 600 g and 43 at 950 g
    H->>D: Explicit internal queue processing and state checks
    H->>E: Read inventory snapshots
```

Compare HTTP receipts, duplicate snapshots and persisted associations. The first queue call has a budget of two and processes both removals. The next processes the return. Replay sequence 41 again after processing and verify the same UUID with processed status and a drained queue. From the 1400 g baseline expect three resolved events. A is available with a returned-unconfirmed loan, B has an open pending loan, C remains available. The final verified baseline is 950 g. Separate cases exercise stale buffered evidence, resolver rollback and retry, active registration and unresolved head blocking. This is a controlled process restart with simulated delivery loss.

## Connected backend scenario

The recorded [connected HTTP test](../software/backend/tests/integration/admin-device.test.js#L2801) exercises real backend operations with synthetic devices and a simulated LED. Reproduce using the connected filter above.

1. Provision an administrator through the service, log in over HTTP, create a bookcase and shelves 1 and 2. Assert left and right positions on both. Configure synthetic 5000 g limits and register one scale and LED per section.
2. With fixture credentials heartbeat each channel, submit zero, preview and confirm reconciliation. Assert all eight devices effectively online.
3. In the main section register two copies from 0 → 123.456 → 345.679 g. Check derived masses 123.456 and 222.223 g, registration audits and one copy creation audit each.
4. Search the first title, verify assigned section and availability. Repeat Locate and compare receipts. Poll, accept, simulate application and complete ON.
5. Connect SSE, submit 222.223 g and explicitly process the queued observation. Match the pending event to REST and the copy. Heartbeat and apply revision 1. Check pending REST state around the stream change.
6. Connect the second stream, confirm the name and replay it. Check the confirmation frame, borrowed copy and history. Heartbeat, poll and apply the targeted terminal release. Assert simulated OFF.
7. Submit 345.679 g, process return, verify the returned frame, availability, same historical borrowing ID, returned reading as baseline, one return association and three completed commands.

These assertions establish connected backend behavior. Browser rendering, real load cells, network failures on a board and observed light remain separate acceptance tasks.

## Browser plan

**Pending.** The documentation branch has a [React shell](../software/frontend/src/App.jsx). The separate locally available `origin/A/frontend-` reference at `9fc7eaecd5a61003e83036c0ccc5b8fe2e351e78` selects mock mode unless `VITE_API_MODE=backend`. Its inspected adapter requests relative `/api/v1` paths and includes paged reads, Locate, confirmation, login/logout and registration calls. Vite proxies `/api` using `API_PROXY_TARGET` or `http://127.0.0.1:3000`. These source observations do not verify a browser run or imply merged feature coverage. Record the actual chosen build and mark absent controls blocked.

Use the [frontend guide](FRONTEND_INTEGRATION_GUIDE.md) and a private browser profile. Capture redacted network traffic, before/after screenshots and REST comparisons for each row. Clear the profile and close streams afterward.

| Area | Exercise and pass condition |
|---|---|
| Origin | Verify health and catalogue through the intended origin. Check actual backend requests, no mock fallback, correct prefix, SSE origin acceptance and unbuffered streaming. Standard Express has no general browser CORS allowance. Use same-origin operation or an approved configuration |
| Simulator boundary | Only HTTP localhost and 127.0.0.1 on port 5173 have the documented local browser access. JSON POST preflights support Content-Type for confirmation and selection only. Use a separate approved setup for administrator Bearer requests and LEDs |
| Inventory | Search title, author and ISBN, open book, copy, section and hierarchy. Follow scoped cursors to null, change filters mid-request and reject stale responses. Compare archived visibility, measured weight and recorded versus effective device health |
| Public workflow | Locate an available copy, show queued feedback without promising light. Select one complete offered removal set, confirm a fictional name and inspect pending, detail and history before and after return |
| Session | Verify opaque login and /admin/me, absolute 60-minute expiry, revocation and empty 204 logout. Clear private data and cancel reads immediately. Delay login, profile, logout and protected 401 from A until B is active. Only current generation may commit or clear state. Preserve public SSE |
| Retry and errors | Distinguish invalid credentials, protected 401, validation, 409 and transport failures. Check login 429 and busy 503 delays, including non-JSON errors. Accept positive safe integer Retry-After seconds, ignore malformed values and wait at least the supplied delay before an appropriate retry. Never blindly repeat writes. Show safe messages and request IDs |
| Administrator | Compare dashboard and REST after creating, editing and safely retiring or deleting eligible records. Evict deleted and archived resources. Exercise registration, capacity refusal, event resolution, erroneous loan cancellation and reconciliation using the paired workflows below. Verify failed writes preserve state |

## Public event synchronization

The [publisher](../software/backend/src/services/event-stream.service.js) emits exactly these public events on `GET /api/v1/events`. Verify exact keys, no names or credentials, one app subscription, 200 event-stream handshake, initial comment, 3000 ms retry hint and 15-second keep-alives. Delivery is process-local without durable replay.

| Event | Payload fields | Refresh through REST |
|---|---|---|
| borrowing.pending | borrowingId, copyId, weightEventId | Pending feed, loan, copy, availability and section |
| borrowing.confirmed | borrowingId, copyId | Pending, detail, history, copy and visible inventory |
| copy.returned | borrowingId, copyId, sectionId | Inventory, location, section, availability, pending and history |
| weight-event.resolution-required | weightEventId, sectionId, direction, resolutionStatus | Pending choices, section, current administrator review and dashboard when authorized |

```mermaid
sequenceDiagram
    participant F as Browser
    participant S as SSE
    participant R as REST
    F->>S: Subscribe with handlers installed
    S-->>F: Open
    F->>R: Fetch active resources from page one
    S-->>F: Post-commit invalidation
    F->>R: Refresh affected keys
    Note over F,S: Disconnect, mark stale, commit a change while offline
    F->>S: Reconnect
    S-->>F: Open without history
    F->>R: Rebuild active snapshots and compare IDs
```

Pending browser checks: delay a REST response, send rapid duplicate invalidations and another during the trailing fetch. Expect one in-flight request per key and a trailing refresh whenever needed. Change filter or session and reconnect before the old read finishes. Prevent obsolete commits and keep stale state until current recovery succeeds. Fail one read and exercise manual REST recovery. Roll back a disposable mutation and check for no success event. Unmount and verify stream closure and cancellation. Refresh administrator writes explicitly. Heartbeat and stable telemetry may change silently. Existing HTTP frame assertions do not validate React coordination.

## Arduino bench plan

**Pending physical execution.** Local `origin/firmware-bookstructs` at `90935fee4b1d92908a2b1aba3e350b3f4dcd3c7e` contains menu, movement and weight-change sketches. The documentation branch has a firmware placeholder. Neither source establishes a qualified HTTP controller. Use [all 13 hardware stages](HARDWARE_INTEGRATION_GUIDE.md#physical-qualification-checklist) with a recorded build, mapped channels, approved isolation and hardware operator.

1. **Stages 1–3.** Verify authorized Wi-Fi, reachable host address, liveness and catalogue. Check scoped credentials against correct and wrong UUIDs. Heartbeat each sensor and LED independently. Verify effective freshness at 30 seconds and offline beyond 30 seconds. Record server receipt and status separately.
2. **Stages 4–6.** Calibrate locally using tare, known masses, repeatability, drift and neighboring-section checks. Agree physical limits before loading. Use a separate commissioning fixture for delivery tests. Send stable and unstable totals, drop a response and restart. Compare journal, receipt UUID, contiguous sequence and measured state. No invented measurements on saturation.
3. **Stages 7–9.** Run both LED matrices below in separate qualified configurations. Record GPIO edges independently of ACKs. Disconnect and reboot with pending work. Check local OFF and no replayed actuation.
4. **Stages 10–11.** On a pristine fixture start registration before the first reading. Capture tared zero or, on a commissioned section, the trusted before mass. After placement confirmation obtain a fresh stable observation and compare derived mass. Run a removal and return only with the approved processor arrangement.
5. **Stage 12.** Lower a software limit safely on a separate fixture. Exercise genuine overload, sensor error, lost request, lost response, superseded heartbeat, disconnection and reboot. Follow [fault recovery](HARDWARE_INTEGRATION_GUIDE.md#recovering-a-sensor-after-a-fault). Simulate a failed marker write leaving a valid old NORMAL record. Interrupt power before intervention. Prove ordinary sampling and delivery remain suspended. Fail if evidence disappears or old state alone opens the gate.
6. **Stage 13.** Compare both sections concurrently. Trace physical positions, controller channels, command targets, SSE, inventory and baselines. Reject cross-actuation and loss of sequence continuity.

On every reboot close each sensor gate and boot LEDs OFF. Quarantine unreliable storage. Require operator verification unless a separately qualified crash-consistent mechanism proves safe restart. Check health, possible faults, journal, pending messages, sequence continuity and backend state. A safe restart need not trigger needless reconciliation. For possible unresolved faults, keep the marker and ordinary work suspended. An error heartbeat 200 can lose the update race. Verify protection independently. Cancel interrupted registration after physical restoration with `sensor_failure`. Establish a protected hold if necessary. A manual hold need not advance the sensor cutoff. Permit coordinated fresh online contact, exact ordered pending delivery and controlled stable recovery measurements. Reconcile verified inventory, check the intended baseline and cleared hold, obtain explicit clearance for this fault and durably clear the marker before opening the gate. New faults invalidate old clearance. Keep independent timers running throughout.

## Controlled processing

> **Starting the standard Express backend does not automatically activate continuous weight-queue processing.**

A queued 201 can update observed weight without changing a verified baseline, loan or copy. A matching 200 replay returns the current disposition. Registration can reserve stable evidence for its own actions. Holds and unresolved events block ordinary progress. Check sensor assignment, sequence, verified anchor, noise, matching limits and foreign evidence before diagnosing missing loans.

The simulator and harness explicitly invoke [processWeightQueue](../software/backend/src/services/weight-queue.service.js). The connected case calls the internal single-reading resolver. Only the simulator's own terminal supports `process`. There is no controller endpoint or general operator CLI to drain the queue. **Physical event-dependent tests are blocked** until the team approves a controlled invocation arrangement for that fixture or qualified live processing, including multi-sensor progress and delayed-evidence handling. Record the responsible operator, selected sections, invocation order, stop reasons and resulting baseline. Do not infer completion from elapsed time or a healthy SSE connection.

## LED test matrices

Recorded simulation is in [polling tests](../software/backend/tests/integration/polling.test.js) and [lease tests](../software/backend/tests/integration/admin-device.test.js#L2594). Physical rows below remain pending. Use an available copy with assigned online LED. Serialize per output, record UTC request and receipt times, monotonic edges and physical GPIO trace. An ACK records a report and cannot independently establish illumination.

### Legacy pulses

| Stimulus | Pass condition |
|---|---|
| Locate, poll twice before ACK | 202 queued ID, same queued pulse, read-only polls. Duplicate delivery causes no second actuation |
| Accept with sufficient margin | More than 10 s remain in the 30 s lifetime. Confirm 200 before GPIO. Observe 10 s local pulse then OFF despite network loss |
| Early completion and truthful completion | Before acceptedAt + 10 s expect 409 COMMAND_COMPLETION_TOO_EARLY. After shutdown, from that boundary until strictly before expiry expect 200 |
| Exactly 10 s remaining or exactly expired | First acceptance fails with COMMAND_INSUFFICIENT_TIME at 10 s. At expiry new execution ACK fails with COMMAND_EXPIRED and eligible expired report succeeds |
| Lost acceptance or completion | Retry same report within transition rules, withhold actuation without confirmed acceptance. Identical terminal replay preserves result after expiry. Conflicting outcome fails. Never repeat GPIO to repair a receipt |

### Upgraded leases

Use `SMART_BOOKSHELF_LOCATE_LEASE_DEVICE_IDS` only with separately provisioned LEDs in an isolated candidate test. Drain previous work before cutover or rollback. Leave ordinary rollout disabled until qualification. Heartbeat and poll every 1–2 seconds during active tests. Compare with [wire profiles](HARDWARE_INTEGRATION_GUIDE.md#wire-profiles).

| Stimulus | Pass condition |
|---|---|
| No capability then explicitly enabled | Default legacy. After coordinated configuration, current queued generation delivered only when no eligible legacy pulse takes priority |
| Locate twice, then accept ON | Same eligible copy can reuse queued, accepted or completed ID without renewed deadline or another delivery opportunity. Positive safe generation, implicit revision 0. Delivery 30 s from issue. Complete on application. Local OFF 30 s from GPIO application absent update |
| Remove exact copy after ON completion C | Process stable matching association from original section measured and received strictly after C, resolved strictly between C and C + 30 s. Next eligible online heartbeat prepares revision 1. Poll targets original ON. Complete on installing offAt = resolution + 120 s. Delivery expires at offAt |
| No valid association or no confirmation | Unacknowledged ON or ambiguous movement yields no extension. Installed pending deadline expires locally without cancelling loan |
| Confirm before pending deadline | Next eligible heartbeat and poll can deliver revision 2 release until confirmation + 30 s. Accept, turn OFF immediately and complete. Preparation failure cannot undo the loan |
| Return unconfirmed before pending deadline | Alternative revision 2 sets offAt to resolved return + 10 s. Delivery lasts until offAt + 30 s. Apply overdue OFF immediately to a matching active lease. No revival |
| Supersede or reorder | New generation protects new ON. Reject older generation, lower revision, duplicate action or wrong target. Superseded first acceptance conflicts. Highest prepared revision may be terminal without prior revision 1 delivery |
| Interrupt clock, network or storage | Use trustworthy UTC to derive monotonic deadlines. Refuse uncertain extensions. Keep independent cutoff, boot OFF, persist generation before actuation and lock out on persistence failure. Record no stale reactivation |

## End-to-end matrix

**Future physical trials only.** Each row uses environment **Bench** (isolated synthetic backend, recorded browser and controller builds, dedicated operators and instrumentation). **P** = pending integration, **B** in the status column = blocked by approved processing in addition to bench readiness. Missing UI, firmware or fixture capability also blocks an individual run. No row has been executed as a physical system test.

Define a test bookcase with shelf 1, left L and right R. Map independent sensors and LEDs. Use qualified materials representing A 350 g, B 450 g and C 600 g on L, total 1400 g, and R at verified zero unless overridden. Use a verified safe capacity above expected loads, default 5 g software tolerances and distinct metadata such as “Atlas A”. Record actual calibrated masses. Do not force physical measurements to match synthetic numbers. For ambiguity add D with the same registered mass as A in a separate safe fixture. Use fictional Alex Example. Prepare each starting state independently using approved workflows. Cases 01–10 can also run as one sequence with cleanup deferred until 10.

**Common evidence and verdict for every row:** capture the result template below, sanitized HTTP and timestamps, pre/post database or authorized REST evidence, view and relevant physical trace plus the row's evidence. Require every stated observation and absence of unintended effects to pass. Record deviations as failures. Stop on unsafe or uncertain outcomes. **Restore** means apply the [cleanup procedure](#cleanup-and-restoration) to the isolated fixture, preserving evidence first. The last column specifies additional cleanup before restoration. For UI-only rows keep hardware unchanged.

| ID | Owner | Status | Objective, prerequisite and action | Expected HTTP and durable result | Expected view and hardware | Evidence / cleanup |
|---|---|---|---|---|---|---|
| E01 | O F B | P | With test account and empty hierarchy, login, verify profile, create case and shelf | 200 login/profile, 201 writes, two linked sections | Private dashboard shows L/R, outputs OFF | Redacted profile and UUIDs / logout, restore |
| E02 | O H B | P | E01 hierarchy, configure capacities, add sensor and LED per section, scope credentials and heartbeat | PATCH 200, creation 201, heartbeats 200, distinct assignments | Four online channels mapped correctly, no light | Mapping and receipt times / revoke test scope, restore |
| E03 | H O B | P | E02 held empty sections, tare, submit zero, preview and confirm reconciliation | 201 evidence, GET and POST 200, zero anchors and cleared holds | Eligible preview then zero sections, stable sensors | Reading and baseline IDs / restore |
| E04 | H O F | P | Commissioned empty L, register A then B then C one at a time | Start 201, capture 200, placed 202, finalize 200. Three measured copies and 1400 g baseline | Operator sees each new copy, sensor traces each gain | Before/after IDs and audits / unload safely, restore |
| E05 | F B | P | Full L, search Atlas A and open copy location | GET 200, correct ID and section, no write | One intended result, L available, GPIO unchanged | Query and screen / clear filter, restore |
| E06 | F H B | P | Available A, qualified upgraded LED, Locate and ACK ON | 202 then poll and ACK 200, one current ON completed | UI shows queued receipt, observe only L illuminated | Command ID and GPIO edge / allow OFF, restore |
| E07 | H B F | B | E06 active ON, remove A inside qualifying window, process and heartbeat | 201 reading, one pending loan and resolved removal, baseline 1050 g, revision 1 on eligible poll | Pending feed shows A, install deadline on L | Event ID, targeted ACK and total / return A, restore |
| E08 | F B | B | E07 pending, confirm Alex before timeout and repeat | 200 twice, same borrowed loan and confirmation time | Pending clears, history updates, no second removal | Confirmation frame and timestamps / return A, restore |
| E09 | H B F | B | E08 before release expiry, heartbeat, poll, accept and apply | 200 responses, matching terminal release completed once | Observe L OFF, UI retains borrowed state without GPIO claim | Target ID and OFF edge / restore |
| E10 | H B F | B | A borrowed, return to L and process | 201 reading, same loan returned, A available, verified 1400 g | History and availability refresh, correct load | Return association and frame / restore |
| E11 | H B F | B | Pending A on active lease, replace before name, process | 201, returned_unconfirmed, no borrower name, eligible terminal deadline | Pending disappears, verify timed OFF | History and deadline trace / restore |
| E12 | H B F | B | Full L, remove A and B together | 201, unique 800 g loss, two associations and pending loans | Two entries, total 600 g | Shared event and two IDs / return both, restore |
| E13 | H F B | B | A and D equal, remove D, choose its complete offered set | 201 reading, no guessed loan, selection 201 then 200 replay, D pending | Choice UI then D only, correct measured loss | Offered IDs and selection / return D, restore |
| E14 | H O B | B | A borrowed from L, place on empty R | 201, review required for foreign return, original assignment and open loan retained | Review visible, R gains mass without relocation | Event and loan / remove from R, restore and reconcile R, return to L |
| E15 | H O B | B | Full L, lift A and substitute a safe 250 g reference in one settled change (100 g net loss) | 201, significant unmatched event, no guessed copy or baseline advance | Review indicator, retain total trace | Delta and unchanged loans / restore physical set and resolve |
| E16 | O H F B | B | E15 unresolved without associations, remove reference, restore A, submit new stable evidence and POST confirm_restored_inventory to /api/v1/admin/weight-events/{weightEventId}/resolve | Resolve POST 200, dismissed event and retained hold | Admin sees decision and recovery requirement, restored mass | Audit and reading ID / fresh reconciliation, restore |
| E17 | O H B | B | Eligible erroneous pending A loan, physically verify A present, establish timed hold and fresh evidence, POST incorrect_borrowing proof to /api/v1/admin/borrowings/{borrowingId}/cancel | POST 200, cancelled history, A available, hold retained | UI removes pending item, physical set matches | Audit and receipt / new post-cancellation reading, reconcile, restore |
| E18 | O H F B | P | Held full L with no active registration or unresolved event, submit fresh evidence and confirm inventory | Preview and final POST 200, current reading anchors baseline and hold clears | Section and dashboard refresh, stable 1400 g | Snapshot and anchor IDs / restore |
| E19 | H O B | P | Separate empty safe fixture, configure 300 g software limit, apply representative 350 g reference within physical rating | 201 review_required, hold, no trusted advance, identical retry 200 | Overload visible on refresh, truthful total | Receipt and prior baseline / unload, reconcile, restore |
| E20 | H O B | P | Healthy L, inject isolated sensor fault and recover under DOC-06 | Error heartbeat may return 200. Verify protection independently, reconcile with fresh evidence | Gate closed until clearance, view shows actual health and hold | Marker and recovery log / verify safe resume, restore |
| E21 | H B | P | Stable L, interrupt receipt delivery after commit and reconnect | Identical replay 200, one reading UUID, no duplicate transition | View converges on refresh, board retains sequence | Journal and row count / drain pending delivery, restore |
| E22 | H B O | P | Pending entry and active LED, restart isolated backend preserving DB, reboot board | Health and catalogue 200 after recovery, committed entry replays 200 | Boot OFF, no revived command, sensor gate verified before normal | Restart log, receipt and GPIO / verify clearance, restore |
| E23 | F B H | B | Disconnect browser SSE during A removal and processing, reconnect | Stream 200, REST pending 200 reflects committed loan even without replay | Stale indicator then one current entry, L 1050 g | Frame gap and REST snapshot / close stream, return A, restore |
| E24 | All | B | Add distinct 275 g copy on R, remove A and right copy, resolve and return in both processing orders | Independent receipts, correct local associations, consistent final anchors after eligible processing | Correct sections, no cross-light or duplicate loans | Per-sensor timeline and final inventory / restore both |

```mermaid
sequenceDiagram
    participant U as Browser
    participant B as Backend
    participant H as Qualified controller
    participant Q as Approved processor
    U->>B: Locate A
    H->>B: Poll and accept ON
    H->>H: Apply and time GPIO
    H->>B: Complete ON then send removal evidence
    Q->>B: Resolve verified removal
    B-->>U: Pending event then REST refresh
    H->>B: Heartbeat, poll and apply pending update
    U->>B: Confirm name
    H->>B: Heartbeat and poll for release
    H->>H: After acceptance switch OFF
    H->>B: Complete release and later submit return
    Q->>B: Resolve original-section return
    B-->>U: Returned event then REST refresh
```

## Failure injection and recovery

**Disposable fixtures only.** A = existing automated assertion area, identified by suite shorthand from the inventory. P = proposed physical or browser exercise, unexecuted. Apply the same processing prerequisites as the main matrix. Use existing test injections for database faults. Never interrupt shared infrastructure, damage hardware or remove a real safety limit. Capture the original failure before recovery and restore each isolated fixture.

| ID and source | Stimulus | Expected protection and recovery | Retain |
|---|---|---|---|
| X01 A device, admin-login | Missing or invalid credentials | 401, no privileged mutation. Correct credential through operator | Status, error code and unchanged snapshot |
| X02 A device | Valid controller outside scope | 403, correct mapping before retry | Redacted scope and UUID |
| X03 A admin-device | Retired UUID still in scope | 404, preserve history and replace through operator | Retirement and response |
| X04 A weight-reading | Wrong section or channel | 409 assignment conflict. Quarantine journal and verify current assignment | Payload and stored mapping |
| X05 A device | Heartbeat outside −30 to +5 s | 409 stale. Synchronize and report current health | Both clocks |
| X06 A device | Older receipt loses update race | Success can preserve newer health. Verify persisted status and protection | Ordered receipts and row |
| X07 P bench | Drop sensor-error request or response | Suspend ordinary work. Preserve marker, verify hold, coordinate recovery | Contact and hold timeline |
| X08 P bench | Fail marker write, cut power with valid old NORMAL record | Lock out, reboot gate closed, verify storage and fault history before clearance | Old record and first authorized sample |
| X09 A weight-reading | Exponent, excess precision or wrong shape | 400, no sequence consumed. Correct known rejection | Original literal and counts |
| X10 A weight-reading | Changed evidence under same ID | 409 READING_ID_CONFLICT. Freeze and compare original | ID and both bodies |
| X11 A weight-reading | Reuse sequence or skip one | 409 conflict or gap. Recover missing originals first, never reset | Journal and last accepted number |
| X12 A weight-http-harness | Lose response after commit, replay identical entry | 200 current disposition, one row. Retire only matching entry | Both receipts or lost-response trace |
| X13 A weight-detection | Missing or invalid baseline | Classification blocked. Restore trusted anchor through eligible recovery | Block reason and provenance |
| X14 A unresolved-weight-event | New reading behind unresolved event | Preserve order, resolve and run controlled processing again | Head ID and tail status |
| X15 A weight-resolution, weight-return | Concurrent resolution attempts | One valid transition per movement. Re-read state on contention | Transactions, associations and loan count |
| X16 A weight-queue | Simultaneous independent returns and conflicting foreign tails | Resolve proven independent cases, defer unsafe evidence. Review competing changes | Both processing orders and anchors |
| X17 A weight-matching, weight-queue | Incomplete combination search | No automatic unique resolution. Inspect limits and route to review | Completeness flag and unchanged inventory |
| X18 A admin-device | Fault during registration | Online alone cannot finalize. Remove item, cancel with sensor_failure, restore and reconcile | 409, unchanged baseline and absent new copy |
| X19 A admin-device | Change evidence after preview | Reject stale confirmation. Refresh and verify physical set again | Old and new evidence IDs |
| X20 A admin-audit, admin-hierarchy-deletion | Force late audit failure | Roll back business write and audit together. Verify clean retry fixture | Before/after rows |
| X21 A weight-http-harness | Inject resolver failure after receipt | Preserve accepted evidence, no partial processing. Explicitly retry processor | Receipt, rollback and final baseline |
| X22 A admin-sessions | Database availability failure during session lookup | Fail closed with sanitized service error. Recover dependency and verify state | Status and sanitized diagnostic |
| X23 A pending-borrowings, P browser | Discard confirmation response | Refetch. Same trimmed name on eligible open loan replays without another transition | Original confirmation time and event count |
| X24 A polling, P bench | Drop ACK response | Repeat identical eligible report only. Never reactuate | Command status, timestamps and GPIO |
| X25 A polling | Reach exact expiry | No new execution. Only permitted expiry or matching terminal replay | Server clock and persisted command |
| X26 A admin-device, P bench | Supersede queued command | Old first acceptance conflicts. Poll current generation, reject stale physical effects | Generations, target and edge trace |
| X27 A pending-borrowings, P browser | Disconnect SSE during commit | No durable replay. Reconnect and refresh REST | Event timeline and final view |

## Audit regression record

Use the [Phase 6 report](PHASE_6_COMPLETION_REPORT.md) to retain the original findings and evidence across retests.

| Record | Protection or limitation to retain |
|---|---|
| P6-01 | Independent simultaneous returns must make progress under safe foreign evidence |
| P6-02 | Review eligible historical reading backlogs in bounded audited batches. Require fresh evidence afterward. Separate evidence limits remain |
| P6-03 | Supersession protects actuation but retained command rows can accumulate. Agree a request-rate or command-creation limit before wider deployment |
| P6-04 | Recovery documentation directs operators to administrator-only review and reconciliation. No automatic stream reset |
| F01 | Inspect full foreign tails against a fixed reference, including ignored unstable bridges, long tails, cumulative drift and both processing orders |
| F02 | Per-section capacity, reservation for absent copies, overload and sensor fault holds, verification cutoff and fresh recovery |
| Final registration | Faults at all four stages on initial and commissioned sections block completion on old evidence. Verify no copy or anchor change |
| Final capacity | Both measurement and receipt must follow the cutoff. Rejected reductions preserve state. Fresh eligible evidence permits a valid change |
| Final digest | Restoration and erroneous-loan cancellation preserve committed proof on identical replay. Reject changed count, digest, snapshot, reading or mode. Retain explicit-ID compatibility and reject incomplete legacy digest proof |

Before merge the initial final focused run passed **11/15**. Four recovery previews returned `UNSAFE_READING_EVIDENCE`. Preserve the first failure output, clock values, sensor and reading IDs, cutoffs, preview blockers, fixture and processing order before any rerun. Four subsequent consecutive focused reruns passed, the full regression passed and the post-merge focused run passed on its first attempt without recurrence. **Root cause remains unresolved.** Later passes do not demonstrate a fix. Retain the PostgreSQL driver concurrent-query deprecation warning and unverified dependency advisory status.

## Evidence templates

Copy these proposed templates into the team's approved evidence store. Use fictional names and private test IDs. Remove Authorization headers, cookies, passwords, token digests, Wi-Fi secrets, database URLs, private addresses and personal data from shared output, traces and screenshots. Keep original sanitized failures separately from reruns.

```text
Case ID / attempt / date UTC / tester / responsible teams =
Branch / tested commit / backend package version / Node / Prisma / PostgreSQL =
Environment and isolated fixture or project / migration state =
Frontend revision and browser / firmware revision and board =
Sensor and LED mapping / calibration reference / safe capacity / clock offsets =
Fixture IDs / initial rows / expected outcome / procedure =
Actual outcome / pass, fail, blocked or not-run / missing prerequisite =
Sanitized method, path, body, status, response and request ID =
DB evidence before and after / audit IDs / baseline and sequence =
Browser screenshots / REST snapshots / ordered SSE frames =
Physical mass trace / GPIO edges / UTC and monotonic ordering =
Warnings / original failure evidence / defect ID / rerun link =
Cleanup, safe output, inventory restoration and verifier =
```

```text
Regression record / checkpoint / UTC / operator =
Guarded environment verified / setup exits / selected paths and filters =
Host files / tests / passed / failed / skipped / cancelled / exit =
Container seed files / tests / passed / failed / skipped / cancelled / exit =
Disjoint total / excluded overlapping runs / warnings / artifacts =
Acceptance gate / evidence reviewer / decision / outstanding blockers =
Teardown and previous environment restored =
```

**Recorded example, backend only.** PR #7 merge `76dad3201d8575b01aa18e883b724131f1f2aa00`, disposable PostgreSQL 17, full regression PASS, 431 host + 5 container seed = 436 across 33 files, zero failed, skipped or cancelled. See [recorded verification](PHASE_6_COMPLETION_REPORT.md#final-merged-checkpoint). No browser or physical verdict follows.

## Defect triage

```mermaid
flowchart TD
    F[Unexpected result] --> P[Preserve original evidence and checkpoint]
    P --> C[Classify and assign owner]
    C --> M{Prerequisites available}
    M -->|No| B[Record blocker and obtain prerequisite]
    B --> C
    M -->|Yes| R[Reproduce safely on isolated fixture]
    R --> A[Obtain approval for any change]
    A --> T[Separate correction and regression coverage]
    T --> V[Repeat affected and full applicable checks]
    V --> D[Update result with original and rerun evidence]
```

1. Preserve the first failure, tested revisions, commands and environment before retrying. Record frequency as failures per attempts and retain intermittent results.
2. Identify the first divergence. Backend rule or transaction failure goes to B, UI mismatch to F, journal or GPIO failure to H. Compare the authoritative contract with implementation before calling a discrepancy an API defect. Route inaccurate instructions to documentation owners.
3. Distinguish broken test infrastructure from environmental failures such as DNS or power. Record missing integration prerequisites as blocked. Physical behavior without measurement remains unverified. Do not infer a product defect from a documentation issue.
4. Proposed severity: critical for immediate safety danger or serious data loss, high for core corruption or access failure, medium for reproducible workflow failure with recovery, low for limited presentation issues. Stop unsafe trials immediately.
5. Assign an owner and reproduce only when safe. Obtain approval before implementation changes. Add or update regression coverage in a separate authorized task. Rerun affected checks and appropriate full regression, link all attempts and update the decision after review.

## Acceptance gates

These are proposed team decisions. They confer no deployment permission, performance SLA or physical accuracy certification.

| Gate | Current evidence or dependency | Proposed exit evidence |
|---|---|---|
| Backend | Historically passed at merge | Reproduce clean setup, complete regression, health, schema and contract checks for candidate revision |
| Data integrity | Historical database and rollback coverage | No unexplained duplicates, lost evidence, partial audits or baseline drift across tested paths |
| Browser | Pending agreed build and origin | Browser plan and SSE recovery pass with no stale private state |
| Controller | Pending firmware and mapped bench | Scoped identities, independent health and durable ordered recovery demonstrated |
| Sensor | Pending physical ratings and approved tolerances | Known-mass and drift records meet team-approved policy, overload protection verified |
| Legacy LED | Pending GPIO observation | Physical timing, deduplication and shutdown evidence for every legacy row |
| Upgraded lease | Pending capability qualification | Correct deadlines, supersession, outage and reboot traces before enabling rollout |
| Cross-team | Blocked on integrated builds and approved queue processing | All applicable E cases pass with correlated HTTP, database, UI and hardware evidence |
| Fault recovery | Pending injection and operator sign-off | No premature restart or lost history, current baseline and explicit clearance demonstrated |
| Deployment | Blocked pending separate authorization and staging | Verify DNS, HTTPS, credentials, proxy streaming, database readiness, recovery and agreed command creation limits |

Before joint acceptance, B, F, H and O review failures, blocked rows, privacy, clock and sampling policy, storage durability, processor ownership and residual risks. Keep unexecuted cases visible. Record any exception with its owner and approval. No Phase 7 decision is made here.

## Cleanup and restoration

1. Preserve sanitized evidence. Close browser EventSource subscriptions, private sessions and clients. Stop only processes started for this run. Wait for child exits and fixture cleanup. Verify no test connection remains before disposing its cluster.
2. In the test shell at repository root verify `$composeTest` still names `smart-bookshelf-db-tests` and the test file. Follow [test cleanup](../software/backend/README.md#test-cleanup) using `docker @composeTest down`. Stop on nonzero exit. Remove the test URL, DB test opt-in and temporary password using that block.
3. In the separate simulator shell use `quit` or Ctrl+C, wait for fixture cleanup and verify `$simCompose` names `smart-bookshelf-simulator` with the test file. From root use the [simulator cleanup](../software/backend/README.md#subscribe-to-simulator-notifications) command `docker @simCompose down`. Check its exit immediately. Clear simulator opt-in, simulator URL and port, test password and any temporary matching override. Restore saved values and close isolated shells to discard local credentials.
4. For Bench, coordinate safe shutdown with H. Verify actual LEDs OFF independently of HTTP. Isolate unsafe channels, restore labeled books and safe loads, resolve pending synthetic work under supervision and compare recorded inventory with physical contents. Retain uncertain journals and fault markers until recovery. Revoke temporary credentials, sign out, release only owned isolated fixtures and record inventory and teardown confirmation. Never delete audit history to make a run appear clean.

## Related documentation

- [API contract](API_CONTRACT.md)
- [Backend architecture](BACKEND_ARCHITECTURE.md)
- [Database design and ERD](DATABASE_DESIGN.md)
- [Frontend integration](FRONTEND_INTEGRATION_GUIDE.md)
- [Hardware integration](HARDWARE_INTEGRATION_GUIDE.md)
- [Backend setup and testing](../software/backend/README.md)
- [Database operations](../software/database/README.md)
- [Phase 6 completion report](PHASE_6_COMPLETION_REPORT.md)
- [Repository overview](../README.md)
