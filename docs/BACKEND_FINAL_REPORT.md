# Smart Bookshelf backend final report

**DOC-08 · Technical assessment and handover · Approved and committed**

| Record | Checkpoint |
|---|---|
| Repository | Alloush95/Smart-bookshelf |
| Backend implementation | `main` at `76dad3201d8575b01aa18e883b724131f1f2aa00`, merged through PR #7 from `c41a3dd` |
| Documentation baseline | `docs/backend-handoff` at `85a92b580fdc850a015d12a0cace90d29d3b3762`, through DOC-08 |
| Evidence boundary | Repository inspection and previously recorded results. DOC-08 involved no runtime testing. |

**Contents**

1. [Executive summary](#executive-summary)
2. [Project background and objectives](#project-background-and-objectives)
3. [Backend scope and responsibilities](#backend-scope-and-responsibilities)
4. [Requirements traceability](#requirements-traceability)
5. [Technology stack](#technology-stack)
6. [Development phases and milestones](#development-phases-and-milestones)
7. [Final system architecture](#final-system-architecture)
8. [API implementation summary](#api-implementation-summary)
9. [Database implementation summary](#database-implementation-summary)
10. [Core implemented functionality](#core-implemented-functionality)
11. [Weight processing design](#weight-processing-design)
12. [Registration and borrowing lifecycle](#registration-and-borrowing-lifecycle)
13. [Hardware communication and LED lifecycle](#hardware-communication-and-led-lifecycle)
14. [Frontend synchronization](#frontend-synchronization)
15. [Security and access control](#security-and-access-control)
16. [Integrity, capacity and recovery](#integrity-capacity-and-recovery)
17. [Architectural decisions and trade-offs](#architectural-decisions-and-trade-offs)
18. [Technical challenges and solutions](#technical-challenges-and-solutions)
19. [Testing methodology and results](#testing-methodology-and-results)
20. [Connected backend evidence](#connected-backend-evidence)
21. [Independent audit dispositions](#independent-audit-dispositions)
22. [Known limitations and unresolved observations](#known-limitations-and-unresolved-observations)
23. [Documentation and handover](#documentation-and-handover)
24. [Remaining integration responsibilities](#remaining-integration-responsibilities)
25. [Backend acceptance and final status](#backend-acceptance-and-final-status)
26. [Lessons learned and future considerations](#lessons-learned-and-future-considerations)
27. [Conclusion and references](#conclusion-and-references)

## Executive summary

Smart Bookshelf connects a searchable catalogue to objects on a shelf. A reader can request a light at a copy's assigned section, remove a book and confirm a name. The backend interprets changes in section weight, tracks loans and preserves evidence when a movement cannot be identified safely.

**Backend Phases 1–6 are implemented and merged.** One Express service exposes 52 operations and maintains a PostgreSQL record of copies, observations, decisions and recovery actions. Its most important safeguard is the separation of a received measurement from a verified inventory change. That separation allows a controller to retry a lost response without creating a second loan.

The [merged verification record](PHASE_6_COMPLETION_REPORT.md#final-merged-checkpoint) reports 436 passing tests across 33 files. Direct HTTP clients and simulated controllers exercised connected workflows. Acceptance of the physical system still requires a working browser build, qualified controllers, a controlled processing arrangement and joint trials. Production deployment remains unapproved.

## Project background and objectives

The [V4.2 design](Smart_Bookshelf_V4_2_System_Design_Project_Plan_Arduino_EN.docx) addresses two practical problems. Readers need to find an individual copy among books sharing a shelf. Administrators need inventory and borrowing history to reflect physical movements even when a reader skips search or returns a book before entering a name.

The design places one load sensor below each shared section and an overhead LED above it. A light narrows the search to a section. A change in the combined load provides evidence of removal or replacement. The design calls the sections A and B. The delivered schema uses `left` and `right`. A physical installation must verify that mapping.

The [parallel development plan](Smart_Bookshelf_Parallel_Development_Plan_EN%20%281%29.docx) assigns the interface, backend and electronics to independent workstreams sharing one contract. V4.2 proposed FastAPI and MQTT. The parallel plan identified Node.js and discussed HTTP and Socket.IO. The delivered service uses Express, controller HTTP and browser SSE. The plans explain intent. Neither establishes physical performance or user acceptance.

## Backend scope and responsibilities

React requests resources and submits decisions. Arduino Nano RP2040 Connect controllers are intended to report health and weight, poll for commands and report execution. Neither client accesses PostgreSQL directly.

The backend authenticates privileged callers, validates HTTP input, owns inventory and loan rules, interprets persisted readings, manages registration and LED commands, and records audits and recovery decisions. It publishes committed changes for clients to refresh. Administrators supply physical judgments such as whether the shelf matches a proposed inventory. Software cannot establish that fact from a name or an acknowledgement.

The browser team owns interaction, privacy during session changes and snapshot freshness. The hardware team owns calibration, stable observation, durable delivery, physical actuation and local shutdown. The [architecture](BACKEND_ARCHITECTURE.md) defines the boundaries between them.

## Requirements traceability

The matrix connects plan objectives and later backend safeguards to delivered behavior. **Verified** means covered by recorded backend verification. **Controlled** means that the evidence depends on explicit processing or synthetic devices. Neither label grants system acceptance. Evidence names below identify files in the [integration test directory](../software/backend/tests/integration) with the suffix `.test.js`. The [test inventory](INTEGRATION_TESTING_GUIDE.md#automated-inventory) gives exact paths and coverage.

| Objective | Component or interface | Assertion evidence | Backend status | Remaining dependency |
|---|---|---|---|---|
| Find a title | GET /api/v1/books and inventory service | inventory | Verified | Browser search and paging |
| Find a copy | Copy location and hierarchy reads | inventory | Verified | Check physical labels |
| Illuminate its section | Locate and command service | locate, polling, admin-device | Controlled | Observe GPIO and correct LED |
| Exchange device messages | Device auth, heartbeat and polling | device, polling | Verified | Wi-Fi, credentials and clock |
| Record section load | Reading ingestion | weight-reading, weight-http-harness | Verified | Sensor stability and persistent journal |
| Register a physical copy | Admin registration service | admin-device | Controlled | Tare and measured placement |
| Detect removal | Detection, matching and queue | weight-detection, weight-resolution | Controlled | Approved processor |
| Confirm borrower | Borrowing confirmation | pending-borrowings | Verified | Name form and privacy approval |
| Resolve return | Return resolver | weight-return, weight-queue | Controlled | Correct placement and processing |
| Handle ambiguous movement | Candidate selection and admin resolution | unresolved-weight-event, pending-borrowings | Controlled | Choice UI and operator inspection |
| Manage inventory | Administrative metadata and hierarchy writes | admin-book, admin-shelf, admin-hierarchy-deletion | Verified | Admin interface |
| Maintain device assignments | Device provisioning, reassignment and retirement | admin-device | Verified | Map actual channels |
| Protect section capacity | Section limit and ingestion checks | admin-device, weight-reading | Verified | Approved physical ratings |
| Reconcile inventory | Preview, history review and confirmation | admin-device | Verified | Operator verification |
| Preserve change history | Transactional audit records | admin-audit | Verified | Authorized operational review |
| Synchronize frontend | Public event stream and REST reads | pending-borrowings | Controlled | Browser interruption trials |

## Technology stack

The [setup record](../software/backend/README.md) identifies the verified development environment. The [package manifest](../software/backend/package.json) declares dependencies and JavaScript ES modules. The [lockfile](../software/backend/package-lock.json) resolves the exact packages. These are distinct from minimum supported versions. The relevance column gives a retrospective technical assessment.

| Technology | Evidence | Relevance |
|---|---|---|
| Node.js and npm | Recorded 24.24.0 and 11.21.3 | ES modules share domain code across server, simulator and native Node test runner |
| Express | Locked 5.3.0 | Routes HTTP requests through validation and access checks |
| Prisma CLI and Client | Both locked 7.10.1 | Schema, migrations and typed data access |
| @prisma/adapter-pg and pg | Locked 7.10.1 and 8.23.1 | Connect Prisma to PostgreSQL and support database-specific operations |
| dotenv | Locked 18.0.10 | Loads local configuration |
| PostgreSQL | Recorded major 17 | Durable relationships, exact numeric values, constraints and locks |
| Docker Engine and Compose | Recorded 29.8.1 and 5.5.1 | Separate persistent development storage from disposable verification |
| HTTP REST and SSE | Implemented application interfaces | Explicit request outcomes and one-way change notifications |
| React and Arduino Nano RP2040 Connect | Integration targets in the plans | Present user workflows and connect physical sections respectively |

## Development phases and milestones

The parallel plan supplies the backend phase names. The original system plan numbers whole-project work differently, including physical validation. The table pairs each merge with relevant tests from the final recorded suite. It does not assign those test results to earlier phases.

| Backend phase | Objective and delivered milestone | Completion evidence | Relevant verification |
|---|---|---|---|
| 1 Foundation | Shared contract, health service and relational foundation | PR #1 `3ad406e` and database PR #2 `cf6265a` | Health response, migrations and database constraints |
| 2 Inventory | Search, copy detail, hierarchy and location | PR #3 `69f9932` | Inventory paging and read-only snapshots |
| 3 Locate | Authenticated heartbeat, command polling, acknowledgement and effective status | PR #4 `456be03` | Device, Locate and polling tests |
| 4 Detection | Ingestion, baseline checks, matching, removal and return resolution, queue and simulator | PR #5 `d5e10c5` | Resolution, queue and restart harness |
| 5 Borrow / return | Public pending, selection, confirmation, history and live updates | PR #6 `46a8b6e` | Borrowing lifecycle and SSE recovery |
| 6 Management | Sessions, administration, physical registration, reconciliation and safety corrections | PR #7 `76dad32` | Connected case, audit regressions and full suite |

Automatic return resolution appears in detection history at `c85bcab`. The public borrowing workflow followed. This overlap matters when interpreting the planned phase boundaries.

```mermaid
flowchart LR
    A[Foundation] --> B[Inventory] --> C[Locate]
    C --> D[Detection and resolution] --> E[Borrowing and SSE]
    E --> F[Management]
    F --> G[Connected test and audit corrections]
    G --> H[PR 7 merged]
```

The [Phase 6 record](PHASE_6_COMPLETION_REPORT.md) starts its partial checkpoint at **46 routes**. Registration (`518b684`) brought the count to 49 and reconciliation (`84d3755`) to 51. Advanced event resolution (`3b11697`) reused existing operations. Cancellation (`c433b20`) brought the count to **52**. Upgraded leases (`064cc58`) reused controller operations. The connected case (`e4e1bcb`) preceded independent corrections through `c41a3dd` and the merge. DOC-01 through DOC-08 subsequently changed documentation only.

## Final system architecture

```mermaid
flowchart LR
    R[React target] -->|REST| E[Express application]
    H[Arduino controllers] -->|HTTP reports and polls| E
    E --> M[Routes and applicable authentication]
    M --> C[Controllers and validation] --> S[Business services]
    S --> P[Prisma and pg] --> D[(PostgreSQL)]
    D --- T[Stored readings and commands]
    S -->|After commit| N[Public SSE stream] --> R
    E -->|Poll response| H
```

[Application mounts](../software/backend/src/app.js) separate public reads and actions, administrator workflows and device traffic. Services coordinate changes that must succeed together. Keeping these rules in one process lets a single database transaction cover a movement, its associations, the loan and the baseline. This reduces coordination work for a lab system. The live subscriber list remains process-local and any future multi-instance operation would require separate planning. See the [internal architecture](BACKEND_ARCHITECTURE.md#backend-internal-architecture).

## API implementation summary

The [authoritative contract](API_CONTRACT.md#implemented-route-reference) defines payloads, errors, authentication and retries. The inventory counts distinct mounted method and path pairs.

| Group | Operations | Purpose |
|---|---:|---|
| Public inventory | 11 | Catalogue, copies, hierarchy, location and Locate |
| Public borrowing | 5 | Pending work, selection, confirmation, detail and history |
| Administrator workflows | 30 | Authentication, metadata, device management and recovery, including login |
| Public SSE | 1 | GET /api/v1/events |
| **Frontend subtotal** | **47** | Browser-facing operations |
| Controller | 4 | Authenticated device exchange |
| Public health | 1 | GET /api/health |
| **Total** | **52** | 51 versioned operations plus health |

The [device router](../software/backend/src/routes/device.routes.js) exposes exactly these operations.

- `POST /api/v1/devices/{deviceId}/heartbeat` reports contact and status.
- `POST /api/v1/devices/{deviceId}/readings` persists sensor evidence.
- `GET /api/v1/devices/{deviceId}/commands` retrieves eligible LED work.
- `POST /api/v1/devices/{deviceId}/commands/{commandId}/ack` records a command transition.

A route comparison establishes interface coverage. Tests demonstrate selected outcomes under specified inputs. Neither verifies a physical actuator.

## Database implementation summary

The [Prisma schema](../software/backend/prisma/schema.prisma) defines **15 models and 11 enums**. The [four migrations](../software/backend/prisma/migrations) establish the initial database, registration reading dependencies, administrator sessions and section capacity.

```mermaid
flowchart LR
    Bookcase --> Shelf --> Section
    Book --> BookCopy
    Section --> BookCopy --> Borrowing
    Section --> Device
    Device --> WeightReading --> WeightEvent --> WeightEventCopy
    BookCopy --> WeightEventCopy
    Device --> DeviceCommand
    Section --> RegistrationSession
    Admin --> AdminSession
    Admin --> AuditLog
```

Arrows group related records from parent to dependent. The [full ERD](DATABASE_DESIGN.md#complete-entity-relationship-diagram) supplies cardinalities and additional links. One title can have several copies with different weights, locations, availability and histories. The section groups copies and logical devices. Registration links before and after evidence to the creation of a copy. Reading-derived events can involve multiple copies through the association table. A borrowing records the removal and any subsequent return. Commands retain delivery state independently of readings. Administrator sessions and attributed audit entries support accountability.

Foreign keys protect references. A composite unique index prevents duplicate device and message ID pairs. The device and sequence index is non-unique. For new readings after the first, the ingestion service enforces sequence continuity and rejects repeated or decreasing sequences and sequence gaps. Partial unique indexes restrict a copy to one open loan, a section to one active device per type and a section to one active registration. Checks constrain values and lifecycle combinations. Exact decimals preserve fractional grams. Services additionally enforce ordered processing, matching, authorization and cross-record consistency. Archival and retirement preserve historical references.

## Core implemented functionality

The [service directory](../software/backend/src/services) implements the following responsibilities. Test names follow the traceability matrix convention.

| Domain | Implemented behavior and component | Evidence | Integration work |
|---|---|---|---|
| Catalogue | Inventory service searches metadata and locates individual copies | inventory | Render and page results |
| Hierarchy | Admin shelf workflows create paired sections and guard deletion | admin-shelf, admin-hierarchy-deletion | Map labels |
| Devices | Admin device operations maintain assignments and retire identities | admin-device | Provision boards |
| Contact | Device middleware checks scope and heartbeat records effective contact inputs | device, section-status | Maintain independent reports |
| Ingestion | Reading service stores ordered evidence and recognizes replay | weight-reading | Persist outbox |
| Interpretation | Detection and matching services compare eligible changes with candidate sets | weight-matching, weight-detection | Qualify tolerances |
| Registration | Admin registration derives a copy weight from two plateaus | admin-device | Supervise placement |
| Loans | Resolution and borrowing services open, confirm and close loans | weight-resolution, weight-return | Process movements and collect names |
| Uncertain movement | Selection or administrator review preserves uncertain evidence | unresolved-weight-event, pending-borrowings | Present complete choices |
| LEDs | Command service handles Locate and exclusive maintenance pulses | polling, admin-device | Verify physical timing |
| Admin access | Login and session services restrict protected actions | admin-login, admin-sessions | Handle expiry in browser |
| Capacity | Section management reserves weight and rejects unsafe reductions | admin-device | Establish ratings |
| Reconciliation | Admin preview and confirmation establish a verified anchor | admin-device | Check physical inventory |
| Cancellation | Audited correction closes eligible erroneous loans and retains a hold | admin-device | Verify restoration |
| Oversight | Dashboard summarizes operational state and audits accompany effective changes | admin-device, admin-audit | Refresh operator views |
| Notifications | Event stream publishes committed invalidations | pending-borrowings | Recover browser snapshots |

## Weight processing design

> **Starting the standard Express backend does not automatically activate continuous weight-queue processing.**

The [simulator](../software/backend/scripts/hardware-simulator.js) and [HTTP harness](../software/backend/tests/integration/weight-http-harness.test.js) explicitly invoke [internal queue processing](../software/backend/src/services/weight-queue.service.js). The connected case calls the single-reading processor. No general HTTP queue trigger exists. Physical event-dependent trials remain blocked until an approved arrangement defines invocation, ordering, cross-sensor progress and recovery.

```mermaid
flowchart TD
    A[Observed section total] --> B[Authenticate and validate assignment and identity]
    B -->|New contiguous message| C[Persist reading and disposition]
    B -->|Identical replay| D[Return existing receipt]
    B -->|Invalid or conflicting| X[Reject without new reading]
    C -->|Unsafe| E[Review and protect section]
    C -->|Ordinary unstable| F[Ignore for movement]
    C -->|Registration evidence| G[Registration review]
    C -->|Ordinary stable| H[Queued observation]
    H -->|Explicit processing when eligible| I[Compare with verified baseline]
    I -->|Within noise| J[Process without moving baseline]
    I -->|Significant| K[Bounded candidate search]
    K -->|Proven movement| L[Commit event and inventory transaction]
    K -->|Unresolved movement| M[Record choice or review when eligible]
    L --> N[Notify after commit]
    M --> N
```

[Ingestion](../software/backend/src/services/weight-reading.service.js) checks the authenticated device, sensor channel, section, message identity and next sequence. A valid new reading receives 201. An identical retry receives 200 with the same row identity and current disposition. Conflicting identity or sequence cannot silently replace evidence. A structurally valid but late or out-of-order observation can consume its sequence as `review_required`. The provisional time window permits up to 120 seconds of age and 5 seconds ahead.

A timely ordinary stable reading updates the latest measured load. A normal unstable observation is `ignored`. The verified baseline remains the anchor for business decisions. The processor checks provenance and works in order. A hold, unsafe anchor or unresolved earlier event can stop progress. Registration reserves its own evidence.

The [noise threshold](../software/backend/src/services/weight-detection.service.js) and [matching tolerance](../software/backend/src/services/weight-matching.service.js) both default to **5 g**. They serve different purposes and express no measured sensor accuracy. A baseline of 750 g remains 750 after samples of 748 and 746 g. A later 740 g sample therefore represents a 10 g loss. Comparing each step only with its predecessor could hide cumulative drift.

The search considers single copies and combinations. Two 350 g copies produce indistinguishable individual losses. A 350 g loss could also match a 150 g and a 200 g pair. Only a complete unique eligible match supports automatic action. Returns compete against open loans across sections. A matching foreign or mixed set requires review. The resolver also checks competing sensor evidence. It commits associations, copy and loan transitions and baseline changes together before publishing. Incomplete searches cannot establish uniqueness.

## Registration and borrowing lifecycle

A catalogue record supplies metadata. A physical copy acquires identity and weight through [registration](../software/backend/src/services/admin-registration.service.js). On a pristine section, start before the first reading and establish a stable tared zero. On a commissioned section, verify the existing inventory and baseline. Capture the before plateau, confirm placement and obtain fresh stable after evidence. The positive difference gives the registered grams. Successful finalization creates the available copy and advances the anchor together.

```mermaid
flowchart TD
    A[awaiting_baseline] -->|Capture before| B[awaiting_book]
    B -->|Confirm placement| C[awaiting_stable_reading]
    C -->|Validate after| D[completed]
    D --> E[Copy available]
    E -->|Resolved removal| F[Copy and loan awaiting_borrower_name]
    F -->|Confirm name| G[Copy and loan borrowed]
    G -->|Verified original section return| H[Loan returned]
    F -->|Return before confirmation| I[Loan returned_unconfirmed]
    H --> E
    I --> E
    E -->|Eligible archive| J[Copy archived]
```

The diagram shows ordinary transitions. Cancelling an active registration records `failed` and requires recovery. A removal opens an `awaiting_borrower_name` loan before any name is supplied. Confirmation changes the loan and copy to `borrowed`. Both return paths restore `available` while preserving history. Administrative correction can close an erroneous loan as `cancelled`. An `archived` copy retains historical identity outside active circulation.

An unresolved **event** can be `awaiting_candidate_selection`, `unmatched` or `awaiting_admin_resolution`. These belong to WeightEvent. A complete offered removal set can be selected explicitly. Wrong-section placement leaves the assignment and loan intact. The operator must restore the detecting section before the ordinary return to the original location. See [resolution logic](../software/backend/src/services/weight-resolution.service.js).

## Hardware communication and LED lifecycle

Each section can have a logical `weight_sensor` and `led` with distinct UUIDs. A physical board may hold scope for several identities. Provision the credential privately and heartbeat each identity independently. Stored status and effective connectivity differ. An online report loses effective freshness after 30 seconds. A heartbeat receipt alone cannot prove current health when a newer update wins a race.

The controller must retain each original payload until it receives a matching receipt, recover gaps in order and preserve sequences across reboot. It polls for LED work and acknowledges transitions such as `accepted` and `completed`. A Locate 202 with `queued` reports a command ID. Eligible upgraded retries can reuse queued, accepted or completed IDs without extending deadlines or creating another delivery opportunity.

| Profile | Backend timing and eligibility | Required controller behavior |
|---|---|---|
| Legacy and maintenance | 30 s lifetime. First acceptance requires more than 10 s remaining. Completion at least 10 s after acceptance and strictly before expiry | Apply one 10 s pulse after acceptance, shut off locally and avoid duplicate actuation. Maintenance remains exclusive even on upgraded devices |
| Upgraded ON | Explicit `SMART_BOOKSHELF_LOCATE_LEASE_DEVICE_IDS` capability. Generation with implicit revision 0 and 30 s delivery window | Persist generation, apply the targeted ON, start a 30 s local timer from GPIO application and report completion |
| Pending revision 1 | Exact copy and section, evidence measured and received after ON completion, removal resolved strictly within the following 30 s. Deadline and delivery expiry are removal resolution plus 120 s | On eligible heartbeat and poll install the matching absolute deadline |
| Terminal revision 2 | Confirmation before pending deadline permits release until confirmation plus 30 s. An eligible unconfirmed return instead sets OFF at return resolution plus 10 s with a further 30 s delivery window | Release immediately on accepted confirmation update. Apply overdue matching OFF immediately. Never revive an ended lease |

[Lease preparation](../software/backend/src/services/locate-lease.service.js) and [command handling](../software/backend/src/services/device-command.service.js) protect generations and target IDs. A terminal revision can arrive before revision 1. Reject stale generations, revisions and wrong targets. Firmware must maintain independent local shutdown, refuse uncertain extensions, boot OFF and lock out on failed persistence. A database acknowledgement provides no physical GPIO measurement.

Follow [DOC-06 fault recovery](HARDWARE_INTEGRATION_GUIDE.md#recovering-a-sensor-after-a-fault). Suspend ordinary sampling and delivery on fault. Even a valid old NORMAL record can survive a failed marker write. Require operator verification on restart unless a separately qualified mechanism proves safe resumption. Allow coordinated health checks, ordered pending delivery and controlled recovery measurements under protection. Verify the intended baseline and clearance before durably clearing fault state and reopening the gate. These are outstanding controller qualification requirements.

## Frontend synchronization

The [frontend guide](FRONTEND_INTEGRATION_GUIDE.md) treats REST as authoritative. Install stream handlers, obtain a fresh snapshot on open and refresh affected resources after committed notifications. The [event publisher](../software/backend/src/services/event-stream.service.js) exposes exactly four public events.

| Event | Information and refresh |
|---|---|
| `borrowing.pending` | Loan, copy and event IDs identify pending work and affected inventory |
| `borrowing.confirmed` | Loan and copy IDs trigger pending, detail and history refresh |
| `copy.returned` | Loan, copy and section IDs identify restored availability |
| `weight-event.resolution-required` | Event ID, section ID, direction and resolution status identify review or selection work |

After interruption mark views stale and rebuild current REST snapshots on reconnect. SSE provides no durable replay. Coalesce invalidations and schedule a trailing refresh if a request is already in flight. Discard obsolete results after filter, page or session changes. Refresh administrator views explicitly after writes. Clear private data on logout and use an authentication generation so a delayed login, logout or protected 401 from an earlier session cannot affect its successor. Preserve public subscriptions across private session changes.

Ordinary Express supplies no general browser CORS allowance. Use same-origin operation or an approved configuration. The simulator restricts browser access to HTTP localhost and 127.0.0.1 on port 5173 with limited JSON preflights for confirmation and selection. Its fixture lacks administrator and LED workflows. The separate local frontend reference `9fc7eae` includes a mock/backend switch and relative API calls. Its presence does not establish merged browser integration.

## Security and access control

The [backend setup and security guide](../software/backend/README.md) describes salted asynchronous scrypt password hashing and bounded derivation work. Login rate limiting restricts repeated attempts. Successful login issues a random opaque administrator token once. Only its [SHA-256 digest](../software/backend/src/services/admin-token.js) is stored. Sessions have an absolute 60-minute expiry and support revocation. Protected changes recheck authority inside the transaction so a stale preliminary check cannot authorize a later write.

[Controller authentication](../software/backend/src/middleware/device-auth.js) uses separate Bearer credentials. Private configuration maps SHA-256 token digests to permitted device UUIDs. Administrator sessions grant no controller scope. A valid credential outside scope is forbidden and a retired device cannot continue operating through an old mapping. Input validation constrains bodies, identifiers, numeric precision and allowed parameters. Sanitized failures carry request identifiers where applicable. Audit entries associate protected changes with the acting administrator.

Deployment still requires HTTPS and trusted certificates, restricted network exposure, approved rotation procedures, proxy-aware origin and rate-limit configuration, dependency advisory checks and approval for public borrower-name visibility. This record supplies no penetration-test or security certification claim.

## Integrity, capacity and recovery

[Transactional resolution](../software/backend/src/services/weight-resolution.service.js) combines locks, current-state checks and database constraints to prevent competing writers from opening duplicate loans. Reading identities make retries comparable. A failed business transaction rolls back its changes and associated audit work while earlier committed ingestion remains available for retry.

Capacity includes the weight of assigned active copies even while borrowed. Otherwise an apparently empty shelf could be filled beyond its ability to accept returns. An over-limit representative reading consumes its sequence, enters review and protects the section without advancing trusted weight. Software limits cannot protect a mechanical assembly from damage.

A manual administrative hold blocks ordinary processing without necessarily advancing `weightEvidenceAfter`. A sensor error establishes a verification cutoff. Healthy contact alone cannot validate old observations or clear the hold. Reducing a commissioned limit requires a fresh trustworthy reading with both measurement and receipt strictly after the applicable cutoff. An effective commissioned change itself requires fresh verification. Identical retries avoid duplicate boundaries and audits.

[Reconciliation](../software/backend/src/services/admin-reconciliation.service.js) checks current inventory, open-loan consistency, observations and unresolved events. Operators can review eligible old backlogs in bounded audited batches before collecting fresh evidence. Inventory spans pages. Separate reading and event limits still apply. Explicit copy IDs or a count, digest and inventory snapshot token bind confirmation to the reviewed set. Cancellation and physical restoration preserve the hold until fresh reconciliation. Changed replay evidence conflicts and insufficient legacy digest records fail conservatively. Consult the [database design](DATABASE_DESIGN.md) and [API contract](API_CONTRACT.md) before recovery.

## Architectural decisions and trade-offs

This is retrospective analysis of implemented choices. It makes no claim that alternatives were benchmarked or that every rationale was recorded at the time.

| Selected approach | Problem and benefit | Cost or implication |
|---|---|---|
| One Express service | Keeps shared rules and transactions together | Process availability affects every client |
| Controller HTTP REST | Explicit request outcomes simplify inspection | Outages require durable retries |
| PostgreSQL | Relational constraints preserve history | Requires migration and recovery discipline |
| Prisma | Shared model access reduces mapping duplication | Partial indexes and specialized locks still require SQL |
| Separate device identities | Isolates health and scope per channel | Provisioning must match wiring |
| Aggregate weight | One sensor can cover several books | Equal sums cannot identify a copy |
| Persisted sequences | Detects gaps and duplicates | Controller must retain its journal |
| Explicit ambiguity handling | Avoids assigning the wrong copy | Operators or readers may need to intervene |
| Transactional borrowing | Keeps event, loan and copy consistent | Contending writers may need a fresh read |
| SSE with REST recovery | Lightweight change notification | Reconnection costs additional reads |
| LED polling | Controller initiates communication | Delivery depends on polling and expiry |
| Capability-gated leases | Preserves legacy operation during upgrades | Each profile needs separate qualification |
| Per-section capacity | Models unequal load limits | Real limits require physical evidence |
| Controlled queue activation | Makes processing order reproducible | Live progress requires an approved arrangement |
| Disposable database tests | Exercises real constraints without development writes | Requires guarded setup and cleanup |
| Audited reconciliation | Preserves why the baseline changed | Operators must supply fresh verified evidence |

## Technical challenges and solutions

The following cases connect failure mechanisms to existing regression evidence. The [testing guide](INTEGRATION_TESTING_GUIDE.md#failure-injection-and-recovery) identifies additional browser and physical trials.

| Challenge | Implemented protection | Evidence |
|---|---|---|
| Lost response and duplicate delivery | Reuse the same message identity and compare immutable evidence across restart | weight-http-harness, weight-reading |
| Concurrent confirmation or resolution | Recheck lifecycle under transaction protection and return eligible replay | pending-borrowings, weight-resolution |
| Incomplete combination search and equal masses | Preserve uncertainty and expose only complete eligible selection sets | weight-matching, unresolved-weight-event |
| Wrong-section and simultaneous returns | Compare global loan candidates while permitting independently proven local changes | weight-return, weight-queue |
| Foreign streams and drift | Inspect intervening evidence against a fixed reference across the tail | weight-queue |
| Interrupted placement or sensor fault | Reject pre-fault evidence and require restoration and fresh verification | admin-device |
| Overload and stale preview | Retain unsafe observations, protect the section and revalidate the snapshot | admin-device, weight-reading |
| Large inventories and replay | Page inventory and compare committed digest evidence on retries | admin-device |
| Superseded LED work | Scope updates by generation, revision and target, with controller enforcement still to qualify | polling, admin-device |
| Late transaction failure | Roll back partial effects and retain previously committed receipts | admin-audit, weight-http-harness |
| Interrupted SSE | Recover missed changes from REST without historical frame replay | pending-borrowings |

## Testing methodology and results

The [reproduction guide](INTEGRATION_TESTING_GUIDE.md#full-regression) separates five unit files, one standalone HTTP and guard file, 26 host integration files requiring disposable PostgreSQL and one separate container seed file. Unit tests isolate algorithms and credential behavior. Database cases exercise constraints, rollback and competition. HTTP cases exercise mounted interfaces. Simulated controllers and the restart harness test interactions over time. Real browser and physical trials remain pending.

The [final focused record](PHASE_6_COMPLETION_REPORT.md#final-focused-audit-corrections) and [post-merge record](PHASE_6_COMPLETION_REPORT.md#final-merged-checkpoint) support these historical results.

| Check | Recorded result |
|---|---|
| Host runner | 431 passing tests in 32 files |
| Container seed | Five passing tests in one file |
| Combined regression | **436 passing tests in 33 files**, zero failures, skips or cancellations |
| Final focused subset | 15 cases already included in the complete suite |
| Database | Prisma validation passed and four migrations deployed on clean disposable PostgreSQL 17 |
| Interface | 52 route definitions compared and 62 contract JSON examples validated |
| Syntax | 100 JavaScript files checked successfully |
| Post-merge health | GET /api/health returned HTTP 200 |

Only the two disjoint runners are added. Smoke, affected and focused runs overlap existing coverage. These numbers describe earlier verification. DOC-08 performed static inspection only.

## Connected backend evidence

**Connected administration and circulation.** The [connected HTTP case](../software/backend/tests/integration/admin-device.test.js#L2801) provisions an administrator through the service, logs in over HTTP and creates one bookcase, two shelves and four sections. It configures eight logical devices, authenticates controller messages and reconciles empty baselines. Two placements take one section from zero to 123.456 g and then 345.679 g. The registered weights are **123.456 g and 222.223 g**.

The client searches for the first title and repeats Locate. A simulated upgraded LED accepts and completes ON. A 222.223 g observation and explicit processing open the first copy's pending loan. The test compares SSE with REST, changes subscriptions, exercises the pending deadline, confirms and repeats the name, and applies the targeted terminal release. A final return restores availability. Assertions check the same historical loan as `returned`, one return association, the returned reading as the **345.679 g** verified baseline and three completed commands for the LED.

This connects authentication, measurement, inventory, live notifications and command eligibility through real backend state. Direct HTTP clients and simulated controllers leave React rendering, actual light and load-cell behavior untested.

**Separate restart harness.** The [controlled HTTP case](../software/backend/tests/integration/weight-http-harness.test.js#L186) starts with 350, 450 and 600 g copies totaling **1400 g**. Sequence 41 reports 1050 g. The harness discards the response, restarts Express with PostgreSQL preserved and resends the same reading. Sequences 42 and 43 report 600 and 950 g. Explicit queue processing resolves two removals and a return. The first copy is available with a `returned_unconfirmed` loan, the second is pending and the third remains available. The final verified baseline is **950 g**. This demonstrates recovery from delivery uncertainty independently of the LED fixture.

## Independent audit dispositions

The [audit record](PHASE_6_COMPLETION_REPORT.md#independent-audit-finding-dispositions) distinguishes source corrections, documentation changes and accepted residual risk. Commit identifiers refer to local history.

| Finding and concern | Disposition and protection | Evidence and remaining dependency |
|---|---|---|
| P6-01 Independent returns could block one another | Corrected. Accept independently proven returns in either processing order | `0ee1f0f`, weight-queue. Qualify multi-sensor progress |
| P6-02 Historical evidence could exceed review size | Corrected. Bounded audited history review precedes fresh reconciliation | `8f770b4`, admin-device. Separate evidence bounds remain |
| P6-03 Superseded commands accumulate | Accepted controlled-lab limitation. Generation control protects current delivery without removing old records | `10db27c`, disposition record. Approve a rate or command-creation limit before wider deployment |
| P6-04 Recovery guidance was incomplete | Documentation corrected. Administrators review evidence and confirm reconciliation | `10db27c`, controller guidance. No automatic stream reset |
| F01 Foreign observation tails could obstruct or mislead resolution | Corrected. Check full tails, unstable bridges and cumulative drift against a fixed reference | `4e0a083`, queue regressions. Confirm actual timing on the bench |
| F02 Capacity lacked per-section protection | Corrected. Configure limits, reserve assigned mass and require post-fault evidence | `38202ee`, capacity regressions. Obtain hardware ratings |
| Final registration fault stages | Corrected. Old evidence cannot complete initial or commissioned registration after fault | `c41a3dd`, eight stage cases. Restore, cancel and reconcile |
| Final capacity freshness | Corrected. Check measurement and receipt after cutoff and preserve state on rejection | `c41a3dd`, boundary and reduction cases. Obtain a fresh sample |
| Final cancellation and restoration replay | Corrected. Bind retries to committed evidence, preserve explicit-ID compatibility and refuse incomplete legacy proofs | `c41a3dd`, compatibility and digest cases with 3 and 33 copies. Preserve original proof |

The [focused assertions](../software/backend/tests/integration/admin-device.test.js#L2124) exercise changed evidence, identical and competing retries, committed receipts and protection against repeated effects. Browser session safeguards and controller restart procedures in DOC-05 and DOC-06 remain integration guidance.

## Known limitations and unresolved observations

**Unresolved historical observation.** The [pre-merge record](PHASE_6_COMPLETION_REPORT.md#final-merged-checkpoint) reports an initial focused result of **11 of 15**. Four recovery previews returned `UNSAFE_READING_EVIDENCE`. Four subsequent consecutive focused reruns passed. The full regression passed. Post-merge focused verification passed on its first attempt with no recorded recurrence. **The root cause remains unresolved.** Successful reruns do not demonstrate a fix. Preserve first-failure evidence, clocks, cutoff and processing order if reproduced.

**Implementation and operating limits.** Continuous processing remains inactive at standard startup. Cross-sensor progress policy and command accumulation controls remain open. The PostgreSQL driver concurrent-query deprecation warning remains recorded. Dependency advisory status is unverified.

**Pending qualification.** Real sensor accuracy, calibration, safe loads, Arduino storage and timing, physical LED behavior and integrated React operation require measurements or browser evidence. Production configuration, privacy approval and deployment verification remain outstanding. Mermaid diagrams received structural review only. Parser-level compatibility and rendered layout remain unverified.

## Documentation and handover

| Deliverable | Purpose | Status |
|---|---|---|
| Original design and parallel plan | Historical objectives and workstream allocation, linked in the background section | Planning evidence |
| [API contract](API_CONTRACT.md) | Authoritative request, response and retry reference | Retained |
| DOC-01 [Project overview](../README.md), [database operations](../software/database/README.md) and [completion evidence](PHASE_6_COMPLETION_REPORT.md) | Corrected references and historical context alongside backend README updates | Completed |
| DOC-02 [Backend setup](../software/backend/README.md) | Local configuration, safeguards and reproducible commands | Completed |
| DOC-03 [Architecture](BACKEND_ARCHITECTURE.md) | Runtime boundaries and internal interactions | Completed |
| DOC-04 [Database design and ERD](DATABASE_DESIGN.md) | Relationships, constraints and migration history | Completed |
| DOC-05 [Frontend integration](FRONTEND_INTEGRATION_GUIDE.md) | Browser workflows, sessions and synchronization | Completed |
| DOC-06 [Hardware integration](HARDWARE_INTEGRATION_GUIDE.md) | Controller protocol, recovery and qualification | Completed |
| DOC-07 [Integration testing](INTEGRATION_TESTING_GUIDE.md) | Procedures, proposed cases, evidence and acceptance gates | Completed |
| DOC-08 This report | Technical assessment and handover synthesis | Approved and committed |
| DOC-09 [Final documentation consolidation](../README.md#documentation-index) | Navigation, operational guide consolidation and consistency review | Awaiting independent review and owner commit |

## Remaining integration responsibilities

The workstreams below describe dependencies for future acceptance. They assign no personal deadlines or authorization.

| Workstream | Remaining responsibility | Evidence needed |
|---|---|---|
| Backend | Agree queue invocation and multi-sensor progress, support integration, investigate reproduced defects, verify advisories, agree command limits and configure deployment only when authorized | Processing timelines, regression records, reviewed configuration and limits |
| Frontend | Connect the actual browser build, implement REST and SSE synchronization, complete administrator workflows, session handling and errors | Browser traces, current snapshots and stale-session tests |
| Hardware | Implement Arduino HTTP and Wi-Fi, calibrate sensors, protect mechanical loads, persist journal and sequences, enforce LED clocks and timers, recover safely after faults and reboot | Known-mass measurements, journal recovery, GPIO traces and qualification records |
| Shared | Agree integration decisions, run multi-section physical scenarios, preserve evidence and assess deployment readiness separately | Joint decisions, correlated results and unresolved blockers |

```mermaid
flowchart TD
    D[Backend evidence and guides] --> B[Backend processing arrangement]
    D --> F[Browser integration]
    D --> H[Controller qualification]
    B --> J[Joint isolated shelf trials]
    F --> J
    H --> J
    J --> R[Review evidence and unresolved risks]
    R --> A[Separate readiness decision]
```

Use the [end-to-end matrix](INTEGRATION_TESTING_GUIDE.md#end-to-end-matrix) and [acceptance gates](INTEGRATION_TESTING_GUIDE.md#acceptance-gates) to record pass, fail, blocked and unexecuted cases. The diagram describes dependencies only.

## Backend acceptance and final status

| Area | Assessment |
|---|---|
| Backend source | Phases 1–6 implemented and merged on main through PR #7 |
| Automated verification | Historical full regression passed with synthetic controllers and disposable databases |
| Documentation | DOC-01 through DOC-08 complete. DOC-09 awaits independent review and owner commit. Push and final documentation pull request remain pending |
| Frontend and hardware | Actual React integration and physical controller qualification pending |
| Physical circulation | Event-dependent trials blocked until processing and bench prerequisites are met |
| Deployment | Future verification and separate approval required |

The evidence supports backend handover for integration planning. It cannot guarantee defect-free software or establish full-system acceptance. Phase 7 has not started.

## Lessons learned and future considerations

This retrospective draws on the recorded cases. A shared contract lets teams exercise the same identities and retry rules before hardware is available. The distinction between a sensor report and a verified movement makes it possible to preserve uncertainty without inventing inventory changes. A durable message identity handles lost responses, while a transaction protects the related rows if a later step fails.

Equal-weight copies demonstrate why a system needs an explicit choice path. Interrupted registration shows why a healthy report cannot replace evidence about the shelf. Controller recovery must also account for a failed attempt to record a fault. Simulation can reproduce these protocol boundaries precisely, but physical timing and calibration require separate instruments.

Future reviews should retain the original failure alongside reruns, compare documentation with actual assertions and record physical evidence independently of command status. These are considerations for later authorized work.

## Conclusion and references

Smart Bookshelf now has a merged backend that connects catalogue search, copy registration, section-level sensing, borrowing, return and administrator recovery. Its central achievement is an auditable transition from uncertain physical evidence to consistent inventory state. The [436-test historical result](PHASE_6_COMPLETION_REPORT.md#final-merged-checkpoint) and connected fixtures support that conclusion within the tested backend boundary.

Use the [contract](API_CONTRACT.md) for wire behavior, the [architecture](BACKEND_ARCHITECTURE.md) and [database design](DATABASE_DESIGN.md) for implementation detail, and the [integration testing guide](INTEGRATION_TESTING_GUIDE.md) for evidence collection. The remaining assessment depends on controlled processing, real browser and controller integration, physical qualification and a separate deployment decision.
