# Smart Bookshelf backend architecture

## Purpose and scope

Smart Bookshelf connects a searchable catalogue to physical books. A reader can locate a particular copy, remove it and confirm a name. The backend decides when a change in section weight supports a loan or return. When several explanations fit the same measurement, it preserves the evidence for review.

This guide is for developers tracing a request, teams integrating the browser and controller, and examiners evaluating the design. Backend Phases 1–6 are complete. The work spans the shared data model and inventory API, device communication and Locate, weight detection and resolution, borrowing and live notifications, and administrative operations and recovery.

**Source checkpoint.** `Alloush95/Smart-bookshelf`, branch `docs/backend-handoff`, `aebf2bf5f9a6339e30d89d6eda4d7ac62f6b83a7` after DOC-02. PR #7 merged Phase 6 into `main` at `76dad3201d8575b01aa18e883b724131f1f2aa00`. The backend interfaces are implemented. The connected demonstration used HTTP clients and simulated controllers. Phase 7 has not started.

### Contents

1. [Purpose and scope](#purpose-and-scope)
2. [System architecture](#system-architecture)
3. [Backend internal architecture](#backend-internal-architecture)
4. [API and communication architecture](#api-and-communication-architecture)
5. [Authentication and authorization](#authentication-and-authorization)
6. [Database architecture](#database-architecture)
7. [Hardware communication](#hardware-communication)
8. [Weight processing](#weight-processing)
9. [Physical book registration](#physical-book-registration)
10. [Borrowing and returns](#borrowing-and-returns)
11. [Locate and LED lifecycle](#locate-and-led-lifecycle)
12. [Section capacity and reconciliation](#section-capacity-and-reconciliation)
13. [Transactions and concurrency](#transactions-and-concurrency)
14. [Real-time communication](#real-time-communication)
15. [Errors and operational reliability](#errors-and-operational-reliability)
16. [Decisions and trade-offs](#decisions-and-trade-offs)
17. [Verification evidence](#verification-evidence)
18. [Limitations and integration responsibilities](#limitations-and-integration-responsibilities)
19. [Related documentation](#related-documentation)

## System architecture

```mermaid
flowchart LR
    UI["React client (integration pending)"] -->|REST| API["Node.js and Express"]
    API -->|SSE| UI
    S["Weight sensors"] -.-> MCU["Arduino Nano RP2040 Connect (qualification pending)"]
    MCU -.-> L["Section LEDs"]
    MCU -->|HTTP reports, polls and acknowledgements| API
    API -->|HTTP responses including commands| MCU
    API --> P["Prisma Client and pg adapter"] --> DB[("PostgreSQL")]
```

The solid arrows show the implemented communication interfaces and persistence path. Dotted arrows show physical work that still needs bench verification. The controller initiates each HTTP exchange. A command travels in a poll response. Express never opens a connection to a controller or drives a GPIO pin.

The backend owns inventory assignments, loan decisions and the interpretation of measurements. PostgreSQL holds the durable record. Giving a controller direct database credentials would bypass its logical-device scope, evidence checks and coordinated writes. The browser also goes through the API, including for administrative corrections.

## Backend internal architecture

```mermaid
flowchart TD
    Server["src/server.js"] --> App["src/app.js"]
    App --> Routes["Route modules and middleware"]
    Routes --> C["Controllers and validation helpers"]
    App --> Events["Events controller"]
    Events --> Stream["Event stream service"]
    C --> Services["Domain services"]
    Routes -->|Authentication| Services
    Sim["Hardware simulator"] -->|HTTP| App
    Sim -->|Explicit call| Queue["Weight queue service"]
    Queue --> Resolution["Weight resolution, matching and detection"]
    Services --> Resolution
    Services -->|After commit| Stream
    Resolution -->|After commit| Stream
    Services --> DB["Prisma and PostgreSQL"]
    Resolution --> DB
    CLI["Operator CLI"] --> Account["Admin account service"] --> DB
```

These are responsibilities inside one backend codebase. The simulator and operator CLI are separate entry points. The diagram groups related modules and omits the inline health handler. There is no independent queue server.

- [Package scripts](../software/backend/package.json) start [server.js](../software/backend/src/server.js). It loads environment settings, listens on `Number(process.env.PORT) || 3000` and owns shutdown. [app.js](../software/backend/src/app.js) builds the Express application and configures controller authentication.
- [Routes](../software/backend/src/routes) select handlers. The admin router and versioned metadata writes run before the general JSON parser so they can apply their own authentication and body rules. The general parser preserves numeric literals used to validate sensor data. [Middleware](../software/backend/src/middleware) handles credentials, protected parsing and errors.
- [Controllers](../software/backend/src/controllers) interpret paths, queries and bodies, invoke [services](../software/backend/src/services) and translate outcomes into HTTP responses. The services enforce domain rules, coordinate transactions and select data for responses.
- [Database configuration](../software/backend/src/config/database.js) requires `DATABASE_URL` when initialized. It supplies the generated Prisma client with the PostgreSQL adapter. Services also issue parameterized SQL through Prisma for row locks, database time and evidence queries.
- [Unit tests](../software/backend/tests/unit) exercise isolated logic. [Integration tests](../software/backend/tests/integration) exercise HTTP and database behavior. The [hardware simulator](../software/backend/scripts/hardware-simulator.js) runs a loopback application with disposable data and explicitly invokes processing.

For example, a reading reaches the [device router](../software/backend/src/routes/device.routes.js), passes controller authorization, then reaches the [device controller](../software/backend/src/controllers/device.controller.js). The ingestion service checks assignment and sequence under lock. The response identifies the stored observation. A separate processing transaction may later create a borrowing.

## API and communication architecture

The [implemented route reference](API_CONTRACT.md#implemented-route-reference) defines exact methods, payloads, validation exceptions and error codes. Counting explicit method and path pairs gives 51 routes under `/api/v1` and one unversioned health check.

| Consumer | Routes | Responsibility |
|---|---:|---|
| Public inventory | 11 | Books, copies, bookcases, sections, location and Locate |
| Public borrowing | 5 | Pending list, history, detail, name confirmation and removal selection |
| Administrator workflows | 30 | 19 under `/admin` including login, plus 11 protected metadata and hierarchy writes at resource paths |
| Public SSE | 1 | `GET /api/v1/events` |
| Controller | 4 | Heartbeat, reading, command poll and acknowledgement |
| Process health | 1 | `GET /api/health` |

The first four groups give **47 frontend-facing operations**. Four hardware operations and one health check bring the total to **52**. A route's prefix alone does not determine access.

JSON requests use `application/json`. Resource IDs are UUIDs, timestamps use UTC and paginated collections expose `items` and `nextCursor`. Validation depends on the route, including which detail reads ignore extra query parameters. The stream uses `text/event-stream` and successful logout has an empty 204 response.

## Authentication and authorization

**Public access.** Inventory, Locate, the public borrowing workflows and SSE need no administrator session. A borrower name records the supplied name. It provides no proof of identity. Login accepts credentials without requiring a prior session.

**Administrators.** [Password security](../software/backend/src/services/password-security.js) uses asynchronous scrypt with a random 16-byte salt, N = 131072, r = 8 and p = 1. Login limits attempts and concurrent derivations, uses generic credential failures and rechecks the verified account under lock before session creation. [Login](../software/backend/src/services/admin-login.js) returns an opaque token derived from 32 random bytes once. Only its SHA-256 digest is persisted. The database clock sets a 60-minute absolute lifetime.

[Session validation](../software/backend/src/services/admin-sessions.js) checks the Bearer token's session, expiry, revocation and active account. Protected writes reauthorize inside the transaction under the administrator row lock. This coordinates them with logout, password reset and deactivation. Logout revokes the current session. Reset and deactivation revoke the account's sessions. Audited domain writes take the actor from the transaction authorization and use [allowlisted snapshots](../software/backend/src/services/admin-audit.js).

**Controllers.** [Device middleware](../software/backend/src/middleware/device-auth.js) reads provisioning supplied through `SMART_BOOKSHELF_DEVICE_CONTROLLERS`. Each entry binds a SHA-256 token digest to allowed logical UUIDs. The controller sends its private 64-hex-character Bearer token. A valid credential still needs scope for the path device and an active assignment. Provisioning and creating a database device are separate actions. Controller tokens cannot authorize admin operations.

**Operator access.** [admin.js](../software/backend/scripts/admin.js) and its [CLI](../software/backend/scripts/admin-cli.js) use the approved `SMART_BOOKSHELF_ADMIN_DATABASE_URL` directly for `create`, `reset-password` and `deactivate`. This permits first-account creation without HTTP. Protect that database authority separately. Keep passwords, raw tokens and connection strings out of browser logs, audit snapshots and version control. Deployment must provide protected transport, secret management and restricted roles.

## Database architecture

The [Prisma schema](../software/backend/prisma/schema.prisma) defines **15 models and 11 enums**. The [four migrations](../software/backend/prisma/migrations) establish the initial schema and SQL constraints, add registration reading dependencies, introduce administrator sessions, then add nullable section capacity and the verification cutoff. A legacy null capacity records no hardware rating.

| Domain | Models and relationships |
|---|---|
| Inventory | `Book` describes a title. `BookCopy` identifies a physical item assigned to a `Section` within a `Shelf` and `Bookcase`. |
| Hardware | `Device` represents an assigned logical sensor or LED. `DeviceCommand` preserves instructions and acknowledgements. |
| Evidence | `WeightReading` stores observations. A section links to its verified baseline reading. `RegistrationSession` binds before and after evidence to a new copy. |
| Circulation | `WeightEvent` records a change. `WeightEventCopy` links confirmed identities. `Borrowing` retains the removal and, where applicable, return history for one copy. |
| Administration | `Admin` and `AdminSession` hold identity and session state. `AuditLog` records attributed changes and recovery evidence. |

PostgreSQL enforces foreign keys, positive copy weights, event delta arithmetic and uniqueness of a device/message pair. Partial unique indexes limit each copy to one open loan, each section to one active device per type and one active registration. Side and position uniqueness alone cannot require two sections per shelf. Services create the pair, check sequence continuity, prove baseline provenance and verify that the physical decision agrees with inventory and loan state. The detailed relational analysis and ERD belong in DOC-04.

## Hardware communication

One physical controller can represent multiple logical devices. A sensor and LED on the same board have distinct `deviceId` values, independent heartbeats and separate roles. The sensor's `sensorId` and section assignment must agree with the reading. The following exchanges use the four routes below `/api/v1/devices/{deviceId}`.

```mermaid
sequenceDiagram
    participant C as Controller
    participant A as Device API
    participant D as PostgreSQL
    C->>A: POST heartbeat for each logical device
    A->>D: Record contact and status
    A-->>C: Device ID and receipt time
    C->>A: POST readings for sensor
    A->>D: Check assignment and sequence, persist or replay
    A-->>C: Reading receipt
    C->>A: GET commands for LED
    A->>D: Read eligible queued commands
    A-->>C: Commands or empty list
    C->>A: POST commands/{commandId}/ack for acceptance
    A->>D: Check command and record acceptance
    A-->>C: Acknowledgement result
    C->>A: POST acknowledgement for completion or failure
    A->>D: Record terminal result
    A-->>C: Acknowledgement result
```

This shows a successful HTTP exchange when a command is available. The reporting and polling cycles are independent. Simulator tests exercise the backend side. Actual sensor acquisition and LED actuation remain firmware responsibilities.

- [Heartbeat handling](../software/backend/src/services/device.service.js) records `online` or `error` and server contact time. Reports may be at most 30 seconds old or 5 seconds ahead. Effective connectivity becomes `offline` with no contact or after more than 30 seconds, without rewriting the recorded status. A sensor error also holds its section.
- [Reading ingestion](../software/backend/src/services/weight-reading.service.js) distinguishes the controller's `deviceMessageId` from the database `readingId`. A new accepted message returns 201. An identical retry returns 200 with the original identity and receipt time. Changed evidence under that ID conflicts. After the first message the next new sequence must be exactly the previous sequence plus one. Persist the counter and unacknowledged message across reboots. Recover gaps in order.
- Synchronize UTC clocks. The reading window extends from 120 seconds before receipt to 5 seconds after it, inclusive. Unsafe chronology may consume a sequence and require review. There is no automatic sequence reset. A healthy heartbeat alone cannot repair evidence.
- [Device administration](../software/backend/src/services/admin-device.service.js) retires devices while preserving history. Outstanding commands or potentially active leases can block retirement. Retiring a sensor holds the section. A replacement needs capacity configuration, its own active assignment, controller authorization and trustworthy evidence before matching resumes.

## Weight processing

**Starting Express does not activate continuous queue processing.** The queue consists of persisted reading dispositions. The simulator and controlled tests invoke [processWeightQueue](../software/backend/src/services/weight-queue.service.js) explicitly. Continuous activation remains a separate integration responsibility.

```mermaid
flowchart TD
    A["Authenticated new reading"] --> B{"Assignment and sequence valid?"}
    B -->|No| Reject["Reject without inserting"]
    B -->|Yes| C{"Persist with disposition"}
    C -->|Unsafe| Review["review_required"]
    C -->|Safe and unstable| Ignore["ignored"]
    C -->|Safe and stable| Q["queued"]
    Q -->|Active registration| Reg["Registration evidence"]
    Q -->|Explicit processing call| Gate{"Evidence and baseline eligible?"}
    Gate -->|No| Stop["Stop section and preserve evidence"]
    Gate -->|Yes| Delta{"Absolute change above noise?"}
    Delta -->|No| Fixed["Process with baseline fixed"]
    Delta -->|Yes| Match["Bounded copy matching"]
    Match -->|Blocked| Stop
    Match -->|Ambiguous, unmatched, incomplete or misplaced| U["Persist unresolved event and retain baseline"]
    Match -->|Unique eligible match| Proof{"Loan and foreign checks pass where required?"}
    Proof -->|No| Stop
    Proof -->|Yes| W["Commit event, copies, loans and baseline together"]
    U -->|After commit| N["Publish applicable SSE"]
    W -->|After commit| N
```

The diagram follows a new message. A duplicate can return an existing receipt before insertion. Registration is a separate consumer of evidence. A processed reading means the backend has recorded a decision, which can still leave the physical identities unresolved.

### Observation and eligibility

1. Under section and device locks, ingestion validates message identity, assignment and sequence. It compares measurement time with trusted history, verification boundaries and the receipt window. It retains validly formatted overloads and unsafe observations for review. Unsafe readings hold the section. Stable registration readings missing the expected start audit also require review.
2. An ordinary stable reading updates the latest measured weight. During audited registration it queues without updating that measurement. The **verified baseline** is the weight and reading ID that support the last accepted inventory state. Ingestion alone never advances it. The measured value can already be newer than the reading under resolution.
3. A controlled call visits sorted, deduplicated section IDs, one queued sequence per transaction. The default budget is 20 committed readings, with at most 100 readings and 100 supplied section IDs per call. A blocked section can stop while others proceed. Resume from persisted dispositions.
4. [Detection](../software/backend/src/services/weight-detection.service.js) checks the active sensor, baseline provenance, stability, sequence, timestamps, earlier unsafe or pending evidence, open registration, holds and unresolved events. Ordered processing does not impose a new wall-clock freshness test on every previously eligible reading.

### Matching and resolution

Subtract the verified baseline from the selected reading. A decrease indicates removal and an increase suggests return. Changes within `SMART_BOOKSHELF_WEIGHT_NOISE_GRAMS` (default 5 g) are processed without an event or baseline movement. This keeps small cumulative drift visible. `SMART_BOOKSHELF_WEIGHT_MATCH_GRAMS` (also 5 g by default) separately controls how close a candidate sum must be to the absolute change.

[Matching](../software/backend/src/services/weight-matching.service.js) considers available copies in the detecting section for removals and eligible open loans across the installation for returns. It checks consistency, excludes candidates heavier than target plus tolerance and searches individual copies and combinations in deterministic order using decimal arithmetic. Bounds are **24 candidates, 100,000 search states and 64 combinations**. An incomplete search cannot prove uniqueness.

| Evidence | Decision by the [resolver](../software/backend/src/services/weight-resolution.service.js) |
|---|---|
| Complete unique removal or eligible original-section return | Commit a resolved event, confirmed associations, copy and loan transitions, processed reading and measured baseline atomically. Preserve any newer observation. |
| Several removal combinations | Persist `awaiting_candidate_selection` with the offered alternatives. |
| Complete search with no match | Persist `unmatched`. |
| Ambiguous return, wrong or mixed section, or incomplete search | Persist `awaiting_admin_resolution`. Incomplete results offer no speculative combinations. |
| Unsafe or blocked inputs | Defer without guessing an identity. Investigate the condition before resuming. |

An unresolved event preserves the measured delta and blocks subsequent matching. It leaves copies, loans and baseline unchanged. For example, a 600 g decrease can represent one 600 g book or two books of 250 g and 350 g. Even an exact weight match cannot distinguish those alternatives.

### Independent simultaneous returns

An unprocessed removal elsewhere could add another eligible return candidate. Before committing a unique return, the resolver checks foreign sections under lock. P6-01 permits a provably independent original-section return with disjoint copies and verified loan provenance. F01 also covers unchanged observations after that return or after its baseline has already advanced.

The proof checks continuity, assignment, timestamps and the full observation tail against one fixed return weight or baseline. Comparing adjacent samples alone could hide drift. The queue budget does not truncate this proof. Gaps, competing alternatives and unsafe evidence can still defer the decision. Foreign readings and loans remain untouched until their own transaction. Administrative return selection keeps its stricter guard. Database ordering cannot rule out a delayed physical report.

## Physical book registration

```mermaid
sequenceDiagram
    participant A as Administrator
    participant B as Registration service
    participant S as Sensor via reading API
    A->>B: Start with book, section and confirmed inventory
    B-->>A: awaiting_baseline
    S->>B: Stable before evidence via persisted readings
    A->>B: capture_before
    B-->>A: awaiting_book
    A->>A: Place the intended copy
    A->>B: placed
    B-->>A: awaiting_stable_reading
    S->>B: Fresh stable after evidence via persisted readings
    A->>B: finalize
    alt Eligible observations and capacity
        B-->>A: completed with available copy and verified baseline
    else Interrupted by sensor fault
        B-->>A: Reject completion and retain evidence
        A->>B: Cancel with sensor_failure
        B-->>A: failed with section held
    end
```

The sensor arrows represent data read from PostgreSQL by the [registration service](../software/backend/src/services/admin-registration.service.js). Only an authenticated administrator drives the transitions. The operator confirms the existing inventory, title and placement of one item. The scale establishes a net change and cannot identify the book.

For pristine commissioning, start before sending readings and capture stable zero. A commissioned section needs a stable observation consistent with its verified baseline. The service checks ordered observations and placement stability. The final stable sample must be measured and received after `placed` and meet the 120-second freshness check. Registered weight equals after minus before and must exceed noise. Finalization checks reserved capacity, creates the copy, records reading dispositions, updates measured and baseline evidence and audits the transition in one transaction.

An authorized administrator can resume within 15 minutes. Expiry blocks completion and requires explicit cancellation. Cancellation from an active state records `failed`, preserves readings and leaves a hold. A pristine commissioning hold is distinct from an interruption with a persisted `weightEvidenceAfter` cutoff. A sensor fault blocks initial and commissioned registration even after a healthy heartbeat. Rejection creates no copy and advances no baseline. Cancel, restore the physical inventory, reconcile with fresh evidence and start a new session.

## Borrowing and returns

```mermaid
stateDiagram-v2
    [*] --> awaiting_borrower_name : Resolved removal
    awaiting_borrower_name --> borrowed : Confirm name
    awaiting_borrower_name --> returned_unconfirmed : Verified return before confirmation
    borrowed --> returned : Verified return after confirmation
    awaiting_borrower_name --> cancelled : Audited erroneous loan
    borrowed --> cancelled : Audited erroneous loan
```

These are the persisted `Borrowing` states. An ambiguous removal precedes this diagram. It creates no loan until a public or authorized administrative selection matches a complete offered combination on revalidation. A resolved removal creates one pending loan per copy. The copy also enters `awaiting_borrower_name`. [Name confirmation](../software/backend/src/services/borrowing.service.js) moves both to `borrowed`. Confirmation never substitutes for a physical removal.

- **Actual return.** The resolver verifies the open loan, copy status, original resolved removal and confirmed association. A valid return at the original section closes the loan, records a return event and makes the copy `available`. It preserves the original name if confirmed. An administrator may select a valid offered ambiguous original-section return. A misplaced copy must go back to its original section for ordinary return processing.
- **Physical inventory restoration.** After correcting the physical discrepancy, an administrator can verify the restored inventory and reading for an eligible unresolved event. The [event service](../software/backend/src/services/admin-weight-event.service.js) dismisses it with `physical_inventory_restored`. For a wrong-section return, remove the misplaced item, restore and reconcile the detecting section, then return it correctly. Restoration leaves the loan open.
- **Invalid detection.** Dismissal with `invalid_detection` records an erroneous detection with consistent unresolved evidence and no confirmed associations or loans for that event. It makes no claim that a loan ended. Both dismissal paths preserve history and require reconciliation.
- **Incorrect borrowing.** [Administrative cancellation](../software/backend/src/services/admin-borrowing.service.js) requires a timed manual hold, a fresh observation and the confirmed inventory including the target copy. It makes the copy available and preserves the original loan, name and removal history. It creates no return event, baseline change or SSE. Reconcile separately with an observation measured and received after cancellation.

## Locate and LED lifecycle

A public `POST /api/v1/copies/{copyId}/locate` requires an available copy and an active, effectively online section LED. A successful [Locate request](../software/backend/src/services/device-command.service.js) returns HTTP 202 with a command ID and `status: "queued"`. An eligible retry may reuse an existing command ID without extending its deadline or creating another delivery opportunity. The response provides no confirmation of physical LED output. The backend has no direct observation of light output.

```mermaid
sequenceDiagram
    participant U as Reader client
    participant B as Backend
    participant C as Upgraded controller
    U->>B: Locate available copy
    B-->>U: 202 with command ID
    C->>B: Poll for commands
    B-->>C: Copy-specific ON with generation
    C->>B: Acknowledge acceptance
    B-->>C: Acceptance confirmed
    C->>C: Apply ON and install local 30 s timer
    C->>B: Report completed application
    opt Eligible removal committed during lease
        C->>B: Online heartbeat
        B->>B: Prepare revision 1 if still pending
        C->>B: Poll
        B-->>C: Pending deadline if eligible
        C->>B: Acknowledge acceptance and application
        alt Name confirmed in time
            C->>B: Heartbeat then poll
            B-->>C: Revision 2 guarded release
        else Returned unconfirmed in time
            C->>B: Heartbeat then poll
            B-->>C: Revision 2 return deadline
        end
    end
```

This illustrates successful delivery with upgraded firmware. Every update uses the same acceptance and outcome protocol. A terminal decision can be ready before a pending update is delivered. Timers must work locally when no further response arrives.

**Legacy and maintenance.** The default `set_led` pulse lasts 10 seconds with a 30-second delivery window. An equivalent queued pulse may be reused without extending expiry. Acceptance needs more than 10 seconds remaining. Completion must be at least 10 seconds after acceptance and before expiry. Administrator maintenance uses the exclusive timed pulse even on an upgraded LED. Potentially illuminated leases matter for maintenance and retirement.

**Upgraded profile.** `SMART_BOOKSHELF_LOCATE_LEASE_DEVICE_IDS` explicitly enables provisioned logical LEDs. Absent or invalid configuration keeps legacy behavior. [Lease handling](../software/backend/src/services/locate-lease.service.js) can reuse an eligible live same-copy request without an intervening loan. A superseding Locate receives a higher generation. Polling is read-only. An online heartbeat uses a completed ON and committed borrowing evidence to prepare at most one command for each applicable revision.

| Eligible trigger | Installed action | Delivery boundary |
|---|---|---|
| Locate ON | Start 30 seconds from controller application | 30 seconds from issue |
| Resolved removal while located | Revision 1 replaces the timer with removal resolution plus 120 seconds | Until that deadline |
| Confirmation before the pending deadline | Revision 2 requests immediate OFF on the next heartbeat and poll | Confirmation plus 30 seconds |
| Unconfirmed return resolved before the pending deadline | Revision 2 sets OFF at return resolution plus 10 seconds | Through an additional 30-second delivery window for overdue shutoff |

For example, removal resolved 20 seconds after ON moves the pending deadline to second 140. These deadlines never cancel a borrowing. Borrowing without Locate creates no LED action. Command preparation failure cannot roll back a committed confirmation or return.

The server checks current generation and revision on delivery and acceptance. Accepted commands leave the poll list. Firmware reports `completed` or `failed` after acceptance, or `expired` once the command deadline passes. Matching terminal retries are safe. Upgraded completion reports application of the action. Local timer expiry alone gives the server no physical OFF confirmation.

Firmware must guard the target lease ID, generation and revision, persist the generation high-water mark, boot OFF, deduplicate actuation and convert UTC deadlines reliably. Use a monotonic local fail-safe timer and never revive an expired lease. The proposed cadence is one heartbeat and poll every 1–2 seconds while active. These expectations have simulation coverage only.

## Section capacity and reconciliation

[Capacity accounting](../software/backend/src/services/section-capacity.service.js) answers a different question from the sensor. A 2,000 g section with 1,600 g registered and 600 g on loan still has only 400 g of reservation space, even if the current reading is 1,000 g. This leaves space for the loan to return.

- `available`, `awaiting_borrower_name` and `borrowed` copies reserve their registered grams. Archiving releases the reservation. [Relocation](../software/backend/src/services/admin-copy.service.js) checks availability, outstanding evidence, active registration and destination capacity. Effective changes hold affected sections for verification.
- Administrators set `maxWeightGrams` per section before assigning or replacing sensors. `SMART_BOOKSHELF_WEIGHT_CAPACITY_GRAMS` supplies a legacy fallback of 20,000 g by default. This is a software default with no implied physical rating. Registration checks room at initiation and projected weight at finalization.
- [Capacity changes](../software/backend/src/services/admin-section.service.js) cannot violate reservations or interrupt an active registration. A commissioned reduction needs the latest trustworthy stable observation from the effectively online sensor. Both measurement and receipt must be fresh and strictly after `weightEvidenceAfter` when set. A proposed limit below a trusted measurement is rejected. An effective commissioned change establishes a cutoff and hold. An identical retry adds neither a boundary nor an audit.
- Overweight observations retain their sequence and evidence. Overload and sensor errors establish verification boundaries. Remove the excess load, address the fault and cancel interrupted registration where applicable. Ordinary heartbeat or ingestion cannot clear the hold.

There is no universal copy-count limit. Mass, matching complexity and review size constrain different operations. Equal weights, equivalent combinations and simultaneous additions and removals can hide identity or even cancel out in an aggregate reading.

### Recovery under a hold

1. An administrator inspects the [reconciliation preview](API_CONTRACT.md#administrator-section-reconciliation), resolves incompatible open work and checks the physical section. The preview describes eligible evidence and blockers.
2. For a backlog, `review_history` uses a separate token for the oldest eligible batch of up to 32 observations. The [reconciliation service](../software/backend/src/services/admin-reconciliation.service.js) rechecks the selected prefix under lock, preserves measurements, marks reviewed rows `ignored` and audits the rows and section. Protected or processed readings stay outside this operation. It changes no inventory, loan or baseline and emits no SSE.
3. Obtain a fresh stable anchor measured and received after the last review and applicable cutoffs. Verify every assigned copy using pages of 1–32 entries. The inventory snapshot token covers assignments and open loans. Restart on a stale snapshot. Compare the expected present set with actual identities, accounting for loans.
4. For small inventories confirm explicit IDs where supported. Above 32 assigned copies reconciliation uses a count and canonical SHA-256 digest of the independently verified present set with the snapshot token. Follow the contract's canonicalization rules. A digest conveys the operator's decision and cannot independently prove physical identity.
5. Final confirmation rechecks the snapshot, sensor, expected weight and evidence in the transaction. It audits the decision, updates dispositions, establishes the verified baseline and clears the hold. Separate limits on protected evidence, events and loans can still block recovery. Historical review cannot bypass them.

## Transactions and concurrency

PostgreSQL transactions keep related writes together. The following mechanisms have different scopes.

| Mechanism | Guarantee and scope |
|---|---|
| [Resolution locks](../software/backend/src/services/resolution-locks.js) | Participating writers acquire the transaction advisory lock `(170024, 5)` to coordinate changes to the installation-wide candidate set. The helper sets a local two-second lock timeout. Ordinary reads and ingestion do not acquire this advisory lock. |
| Row locks | Resolution locks section and sensor evidence and relevant reading, copy and loan rows. Copy and loan locks use ID ordering and `FOR UPDATE NOWAIT` to avoid waiting on competing operations such as Locate. Foreign checks lock sections in ID order and use non-waiting locks. |
| Transaction boundaries | Read Committed paths use explicit locking and revalidation. Registration, for example, sets a two-second transaction acquisition wait and a five-second timeout. Contention can stop a section or return a retryable failure. These bounds vary by operation. |
| Atomic changes | A failed required audit or domain write rolls back its transaction. A later queue failure leaves previously committed readings intact. Public notifications follow commit. A failed socket write cannot undo a loan. |
| Idempotency | Device message IDs, event and copy associations, command status and stored administrative evidence support operation-specific retries. Replaying a historical return uses the original event association and leaves a later loan untouched. |

### Why the final Phase 6 corrections matter

P6-01 and F01 allow progress only after proving foreign evidence independent. P6-02 separates bounded history review from baseline approval. F02 separates physical capacity from search and review limits. The final focused corrections close three ways that stale or changed evidence could otherwise authorize a decision.

- Registration checks the persisted fault boundary under lock, including the first commissioning workflow.
- Capacity reduction checks both clocks. A delayed pre-fault measurement cannot qualify simply because it arrived after recovery. Rejected changes preserve the prior capacity.
- Cancellation and restoration compare the committed confirmation mode and reading. Digest replay also requires the original count, digest and snapshot token, even for small sets. Explicit IDs compare as sets and legacy lists remain supported. Incomplete legacy digest records and changed evidence return 409. Identical concurrent retries reuse the decision without duplicate changes, audits or notifications. Cancellation receipts describe the stored evidence even when inventory has since changed.

These mechanisms coordinate database work. They cannot establish the true order of physical actions reported late or guarantee delivery of a notification after a process failure.

## Real-time communication

`GET /api/v1/events` opens a public, one-way SSE subscription. The [event stream service](../software/backend/src/services/event-stream.service.js) keeps subscribers in the running process. Successful business transactions can publish the following four public events.

| Event | Meaning and useful refresh |
|---|---|
| `borrowing.pending` | A pending loan was created. Refresh pending records, the copy and availability. |
| `borrowing.confirmed` | A borrower name was confirmed. Refresh pending, detail and history. |
| `copy.returned` | A loan closed through return. Refresh inventory, section, pending records and history. |
| `weight-event.resolution-required` | Detection needs a decision. Refresh pending removals and affected resources. Administrators can retrieve unresolved returns through protected review. |

Treat events as prompts to refresh. On initial load and reconnect, establish the subscription and retrieve current REST snapshots. Repeat an affected read if an event arrives during refresh. Public pending data recovers unresolved removals. Administrative pages also need explicit invalidation after writes such as cancellation, registration and reconciliation, even when no public event fires. See the [frontend refresh matrix](API_CONTRACT.md#phase-5-frontend-refresh-matrix) and [administrator refresh guidance](API_CONTRACT.md#phase-6-administrator-refresh).

The stream advertises a 3,000 ms retry interval and sends keep-alive comments every 15 seconds. The process caps subscriptions at 32, returns 429 when full and disconnects backpressured clients. It has no durable event replay or cross-process broadcast. A client that misses an event can still recover persisted state through REST.

## Errors and operational reliability

The [error middleware](../software/backend/src/middleware/error-handler.js) produces an `error` object with a code, message, generated `requestId` and optional details. Unexpected failures use sanitized responses. The shared sender logs the code and request ID for server errors. Use the [contract error reference](API_CONTRACT.md#10-http-status-codes-and-error-responses) for route-specific recovery.

| Signal | Caller response |
|---|---|
| 400 validation failure | Correct the request shape or value before resubmitting. |
| 401 or 403 | Renew administrator authentication or check the controller credential and logical scope as applicable. |
| 409 conflict | Re-read authoritative state. Resolve evidence, sequence or snapshot conflicts before attempting a new decision. |
| 429 or 503 | Respect retry guidance and back off. Check configuration for persistent unavailability. |
| Unknown delivery outcome | Retain the original request evidence. Use the operation's retry contract or verify the stored result before repeating a change. |

`GET /api/health` checks process liveness. A database-backed read such as `GET /api/v1/books` separately checks connectivity. The [operations guide](../software/backend/README.md#fresh-clone-setup) describes readiness checks.

On `SIGINT` or `SIGTERM`, the server closes SSE streams, drains HTTP and disconnects Prisma when configured. It forces HTTP connections closed after five seconds and imposes a ten-second hard exit deadline. Shutdown cannot guarantee a client received the last response.

## Decisions and trade-offs

The two original plans describe design evolution. The system design proposed FastAPI and MQTT. The parallel plan identified Node.js, HTTP for the device proof of concept and Socket.IO as a live-update option. The implemented transports are HTTP and SSE. The benefits and costs below are **architectural interpretation** of the code, without attributing undocumented motives to the team.

| Implemented decision | Benefit | Cost or limitation |
|---|---|---|
| One service and shared PostgreSQL database | One transaction can coordinate inventory, evidence and loans. | Service availability and shared database contention affect several workflows. |
| Node.js and Express | The HTTP application can run under the server or a test harness. | CPU-heavy work needs bounds, including password derivation and matching. |
| Prisma with targeted SQL | Typed schema access coexists with PostgreSQL locking and constraints. | Some guarantees require reading migration SQL and service queries. |
| Controller-initiated HTTP | Reports and command delivery can be simulated with ordinary HTTP clients. | Poll cadence affects latency and firmware must recover uncertain deliveries. |
| SSE plus REST | Browsers receive lightweight change signals and can reload authoritative state. | Disconnected subscribers miss notifications. |
| Logical devices per physical controller | Per-device assignments and authorization remain explicit. | Credentials, IDs and replacement history must stay aligned. |
| Aggregate weight detection | One sensor can support several copies and combination changes. | Different physical actions can produce identical measurements. |
| Transactional borrowing and returns | A loan transition and its supporting evidence commit together. | Global candidate changes can serialize work. |
| Explicit bounded queue processing | Tests can exercise ordering, rollback and recovery deterministically. | Live progress requires an integration owner and agreed delivery behavior. |
| Conservative ambiguity and fault handling | Uncertain evidence remains reviewable without inventing identities. | A section may remain blocked until an operator verifies it. |

## Verification evidence

The [recorded post-merge verification](PHASE_6_COMPLETION_REPORT.md#final-merged-checkpoint) passed **436 tests across 33 files** with no failures, skips or cancellations. The total comprises 431 host tests and five container seed tests. The 15 final focused regressions are included. Health returned 200 and all four migrations deployed to clean disposable PostgreSQL 17 databases. These results predate DOC-03. No tests or migrations were run for this document.

The [connected integration case](../software/backend/tests/integration/admin-device.test.js) covers HTTP setup, measured registration, Locate, removal, confirmation, return and SSE recovery with simulated controllers. [Queue regressions](../software/backend/tests/integration/weight-queue.test.js) exercise independent returns and stable tails. [Simulator tests](../software/backend/tests/integration/hardware-simulator.test.js) cover the laboratory tool.

**Intermittent observation.** Before merge, the first targeted run passed 11 of 15 tests. Four recovery previews returned `UNSAFE_READING_EVIDENCE` after interrupted registrations had been correctly blocked. Four consecutive focused reruns and the complete suite passed. The post-merge focused run passed on its first attempt without recurrence. The root cause remains unresolved.

## Limitations and integration responsibilities

- **Hardware team.** Qualify the Arduino Nano RP2040 Connect, Wi-Fi behavior, calibration, safe load limits, stable readings and overload protection. Verify UTC synchronization, sequence persistence, power-loss recovery, actual GPIO output, local LED deadlines and acknowledgements on the board.
- **Backend and hardware teams.** Agree on delivery order, delayed readings, reboot recovery and continuous queue progress before enabling live processing. No automatic stream reset exists.
- **Frontend team.** Integrate the actual React application, protected session handling, public and administrative refresh workflows, disconnected operation and error recovery. Confirm provisional interface choices with the teams.
- **Laboratory and deployment owners.** Superseded LED commands can accumulate. Review creation rates and retention before wider use. Account for bounded matching, review limits, process-local SSE and the recorded PostgreSQL driver concurrent-query deprecation warning. Dependency advisories remain unverified.
- **Future deployment.** Hosting, TLS, restricted runtime roles separate from bootstrap and migration authority, append-only audit protection, secrets, monitoring and recovery procedures remain deployment responsibilities. Local lab verification establishes neither production readiness nor security certification.

## Related documentation

- [Project overview](../README.md) gives the merged project status.
- [API contract](API_CONTRACT.md) is authoritative for interface details and examples.
- [Backend setup and operations](../software/backend/README.md) covers configuration, protected testing and simulation.
- [Database guide](../software/database/README.md) covers local PostgreSQL and migrations.
- [Phase 6 completion report](PHASE_6_COMPLETION_REPORT.md) records audit corrections and historical test evidence.
- [Original system design](Smart_Bookshelf_V4_2_System_Design_Project_Plan_Arduino_EN.docx) and [parallel development plan](Smart_Bookshelf_Parallel_Development_Plan_EN%20%281%29.docx) provide historical context.
