# Smart Bookshelf database design and ERD

## Contents

1. [Purpose and scope](#purpose-and-scope)
2. [Database overview](#database-overview)
3. [Complete entity relationship diagram](#complete-entity-relationship-diagram)
4. [Names and storage types](#names-and-storage-types)
5. [Entity data dictionary](#entity-data-dictionary)
6. [Inventory and physical hierarchy](#inventory-and-physical-hierarchy)
7. [Devices and commands](#devices-and-commands)
8. [Measurements and events](#measurements-and-events)
9. [Borrowing](#borrowing)
10. [Physical registration](#physical-registration)
11. [Administrator identity and sessions](#administrator-identity-and-sessions)
12. [Audit history](#audit-history)
13. [Enum reference](#enum-reference)
14. [Constraints and integrity](#constraints-and-integrity)
15. [Indexing strategy](#indexing-strategy)
16. [Capacity and reconciliation](#capacity-and-reconciliation)
17. [Transactions and concurrency](#transactions-and-concurrency)
18. [Migration history](#migration-history)
19. [Operational safety](#operational-safety)
20. [Verification and limitations](#verification-and-limitations)
21. [Related documentation](#related-documentation)

## Purpose and scope

Smart Bookshelf uses PostgreSQL as the persistent record of physical assignments, observations, circulation and administrator decisions. A removal can involve several copies. PostgreSQL lets the backend save the evidence, change every affected loan and advance the verified section weight in one transaction. This is an architectural interpretation of the implemented design.

**Reviewed checkpoint.** `Alloush95/Smart-bookshelf` on `docs/backend-handoff` at `352490c6abee4644c992da3c7097b1ab926dc2b4`, following DOC-01 through DOC-03. Phase 6 merged into `main` at `76dad3201d8575b01aa18e883b724131f1f2aa00`. Phase 7 has not started.

Developers and maintainers can trace stored fields to the [Prisma schema](../software/backend/prisma/schema.prisma) and [migration SQL](../software/backend/prisma/migrations). The [Express backend](../software/backend/src/app.js) uses [Prisma Client with the PostgreSQL adapter](../software/backend/src/config/database.js) and targeted SQL for locks and evidence checks. React and Arduino use HTTP interfaces. Direct database access would bypass authorization, measurement validation and transaction coordination. The operator CLI has a separate administrative database path. The current lab configuration leaves production hosting, roles and transport controls open.

## Database overview

The four migrations define **15 Prisma models mapped to 15 application tables, 121 persisted columns and 11 PostgreSQL enums**. Prisma’s `_prisma_migrations` tracks deployment history separately. It is outside the domain model and the ERD.

| Domain | Entities | Interaction |
|---|---|---|
| Book inventory | Book, BookCopy | A catalogue entry can have many physical instances with different weights. |
| Physical hierarchy | Bookcase, Shelf, Section | Each section anchors assignments and verified mass. |
| Hardware | Device, DeviceCommand | Logical assignments connect observations and LED commands to a location. |
| Measurements and events | WeightReading, WeightEvent, WeightEventCopy | A reading can yield a detected change and confirmed copy associations. |
| Borrowing | Borrowing | A removal opens one loan per identified item. A return can close several. |
| Registration | RegistrationSession | A measured placement connects book metadata, evidence and a created copy. |
| Administration | Admin, AdminSession | Account and session state determine authority. |
| Audit | AuditLog | Attributed decisions preserve history and support recovery. |

For a circulation example, follow the reading through the event and junction to the borrowing. For a commissioning example, follow the registration’s two reading references and the resulting section baseline. These paths share evidence but answer different questions.

## Complete entity relationship diagram

The keys below use Prisma field names. Read each line from parent to referencing row. The left marker gives the number of parents per child, the right marker the number of children per parent. A circle allows zero, a bar indicates one and a crow’s foot indicates many. Solid edges identify the junction through its parent keys. Dashed edges describe references outside a child’s primary key. All references use `ON DELETE RESTRICT ON UPDATE CASCADE`.

```mermaid
erDiagram
    Book {
        UUID bookId PK
    }
    BookCopy {
        UUID copyId PK
        UUID bookId FK
        UUID sectionId FK
        UUID archivedByAdminId FK
    }
    Bookcase {
        UUID bookcaseId PK
    }
    Shelf {
        UUID shelfId PK
        UUID bookcaseId FK
    }
    Section {
        UUID sectionId PK
        UUID shelfId FK
        UUID baselineReadingId FK, UK
    }
    Device {
        UUID deviceId PK
        UUID sectionId FK
    }
    DeviceCommand {
        UUID commandId PK
        UUID deviceId FK
        UUID sectionId FK
    }
    WeightReading {
        UUID readingId PK
        UUID deviceId FK
        UUID sectionId FK
    }
    WeightEvent {
        UUID weightEventId PK
        UUID readingId FK, UK
        UUID sectionId FK
    }
    WeightEventCopy {
        UUID weightEventId PK, FK
        UUID copyId PK, FK
    }
    Borrowing {
        UUID borrowingId PK
        UUID copyId FK
        UUID removalEventId FK
        UUID returnEventId FK
        UUID cancelledByAdminId FK
    }
    RegistrationSession {
        UUID registrationId PK
        UUID adminId FK
        UUID sectionId FK
        UUID bookId FK
        UUID copyId FK, UK
        UUID beforeReadingId FK
        UUID afterReadingId FK
    }
    Admin {
        UUID adminId PK
        TEXT email UK
    }
    AdminSession {
        UUID sessionId PK
        UUID adminId FK
        TEXT tokenHash UK
    }
    AuditLog {
        UUID auditId PK
        UUID adminId FK
    }
    Bookcase ||..o{ Shelf : "bookcaseId"
    Shelf ||..o{ Section : "shelfId"
    WeightReading |o..o| Section : "baselineReadingId"
    Book ||..o{ BookCopy : "bookId"
    Section ||..o{ BookCopy : "sectionId"
    Admin |o..o{ BookCopy : "archivedByAdminId"
    Section ||..o{ Device : "sectionId"
    Device ||..o{ WeightReading : "deviceId"
    Section ||..o{ WeightReading : "sectionId"
    WeightReading ||..o| WeightEvent : "readingId"
    Section ||..o{ WeightEvent : "sectionId"
    WeightEvent ||--o{ WeightEventCopy : "weightEventId"
    BookCopy ||--o{ WeightEventCopy : "copyId"
    BookCopy ||..o{ Borrowing : "copyId"
    WeightEvent ||..o{ Borrowing : "removalEventId"
    WeightEvent |o..o{ Borrowing : "returnEventId"
    Admin |o..o{ Borrowing : "cancelledByAdminId"
    Admin ||..o{ RegistrationSession : "adminId"
    Section ||..o{ RegistrationSession : "sectionId"
    Book ||..o{ RegistrationSession : "bookId"
    BookCopy |o..o| RegistrationSession : "copyId"
    WeightReading |o..o{ RegistrationSession : "beforeReadingId"
    WeightReading |o..o{ RegistrationSession : "afterReadingId"
    Device ||..o{ DeviceCommand : "deviceId"
    Section ||..o{ DeviceCommand : "sectionId"
    Admin ||..o{ AuditLog : "adminId"
    Admin ||..o{ AdminSession : "adminId"
```

**Reading the cycles.** Every reading belongs to a section, but a section can select zero or one baseline reading. The unique nullable baseline key prevents two sections sharing that anchor. Each event needs one reading and each reading can source at most one event. The two registration reading links are nullable and non-unique, with additional state and dependency checks. The optional registration copy link is unique in both directions. SQL allows a copy with no registration.

**Reading the history.** A loan requires a removal event and can later reference a return event. One event can serve several copies. The junction records confirmed membership, independently of those two references. Archive and cancellation actors are optional foreign keys. A required audit actor is the only relational link from an audit row. Neither the polymorphic target nor IDs inside command JSON create foreign keys.

The diagram shows standalone unique keys as UK. Composite unique indexes and conditional uniqueness are listed under [Indexing strategy](#indexing-strategy). In particular, historical loans, retired devices and closed registrations remain many-to-one relationships.

## Names and storage types

Prisma uses singular PascalCase models and camelCase fields. `@@map` binds a model or enum to its SQL name. `@map` translates individual fields. For example, `Section.weightMeasuredAt` reads `sections.last_read_at` and `BookCopy.registeredWeight` reads `book_copies.weight_g`. The dictionary uses the deployed column names even where an automatic naming convention would differ.

- UUIDs are Prisma `String` values with native `UUID` storage. `@default(uuid())` is supplied by Prisma. The SQL PK columns have no UUID generation default. A direct insert must supply the identifier. The junction takes both identifiers from its parents.
- SQL `DECIMAL(65,30)` is exact numeric storage with 65 total digits and 30 fractional digits. Exact differences and sums matter near matching and capacity thresholds. The reading API accepts nonnegative plain grams with up to three fractional digits and uses integer milligrams for checks. Storage scale alone does not impose that input format.
- `Int` maps to `INTEGER`. `BigInt` maps to signed `BIGINT` for sensor sequence. Ingestion further bounds JSON sequences to nonnegative safe integers. `DateTime` uses `TIMESTAMPTZ(3)` for instants at millisecond precision. The API exchanges UTC times.
- Text, booleans and named enums store labels, flags and bounded state values. `Json` maps to `JSONB` for command payloads, candidate sets and audit snapshots. The application validates their internal shape. SQL null represents absence, distinct from a JSON null value.
- In the dictionary, a dash denotes no declared default. A nullable value may be omitted and remain null. All defaults except the annotated Prisma UUIDs are SQL defaults. Prisma `now()` corresponds to `CURRENT_TIMESTAMP`. An explicit service timestamp can override a default.

## Entity data dictionary

Each row is a persisted scalar. Prisma navigation properties such as `removalEvent` and inverse collections add no columns. FK targets use SQL names. PK marks every part of a primary key and UK marks a single-column unique index. The index list under each table gives ordered SQL columns. U means unique, P means partial unique and I means ordinary. See [Constraints and integrity](#constraints-and-integrity) for named checks and predicates and [Indexing strategy](#indexing-strategy) for index names.

[Book](#book) · [BookCopy](#bookcopy) · [Bookcase](#bookcase) · [Shelf](#shelf) · [Section](#section) · [Device](#device) · [DeviceCommand](#devicecommand) · [WeightReading](#weightreading) · [WeightEvent](#weightevent) · [WeightEventCopy](#weighteventcopy) · [Borrowing](#borrowing-entity) · [RegistrationSession](#registrationsession) · [Admin](#admin) · [AdminSession](#adminsession) · [AuditLog](#auditlog)

### Book

`books` — Shared catalogue metadata. The metadata API validates title and author. ISBN is optional and has no unique index, so use the UUID for identity.

| Prisma field | SQL column | Prisma / PostgreSQL | Nullable | Default | Keys |
| --- | --- | --- | --- | --- | --- |
| `bookId` | `book_id` | `String` / `UUID` | No | `Prisma uuid()` | PK |
| `title` | `title` | `String` / `TEXT` | No | — | — |
| `author` | `author` | `String` / `TEXT` | No | — | — |
| `isbn` | `isbn` | `String` / `TEXT` | Yes | — | — |

Only the primary key is indexed.

### BookCopy

`book_copies` — One physical item. Registration establishes its weight and assignment. Only an eligible available item can move or be archived. SQL protects positive weight and archive metadata.

| Prisma field | SQL column | Prisma / PostgreSQL | Nullable | Default | Keys |
| --- | --- | --- | --- | --- | --- |
| `copyId` | `copy_id` | `String` / `UUID` | No | `Prisma uuid()` | PK |
| `bookId` | `book_id` | `String` / `UUID` | No | — | FK → `books.book_id` |
| `sectionId` | `section_id` | `String` / `UUID` | No | — | FK → `sections.section_id` |
| `registeredWeight` | `weight_g` | `Decimal` / `DECIMAL(65,30)` | No | — | — |
| `status` | `status` | `BookCopyStatus` / `book_copy_status` | No | `available` | — |
| `archivedAt` | `archived_at` | `DateTime` / `TIMESTAMPTZ(3)` | Yes | — | — |
| `archivedByAdminId` | `archived_by_admin_id` | `String` / `UUID` | Yes | — | FK → `admins.admin_id` |
| `archiveReason` | `archive_reason` | `String` / `TEXT` | Yes | — | — |

Secondary indexes include I `(book_id)`, I `(section_id)`, I `(section_id, status)`, I `(status)`, I `(archived_by_admin_id)`.

### Bookcase

`bookcases` — Named physical container with optional location. The hierarchy service checks dependencies before deletion. Names are descriptive, with no uniqueness guarantee.

| Prisma field | SQL column | Prisma / PostgreSQL | Nullable | Default | Keys |
| --- | --- | --- | --- | --- | --- |
| `bookcaseId` | `bookcase_id` | `String` / `UUID` | No | `Prisma uuid()` | PK |
| `name` | `name` | `String` / `TEXT` | No | — | — |
| `location` | `location` | `String` / `TEXT` | Yes | — | — |

Only the primary key is indexed.

### Shelf

`shelves` — Numbered level in one bookcase. Positive numbers are unique within the parent. Creation also provisions both sections in one workflow.

| Prisma field | SQL column | Prisma / PostgreSQL | Nullable | Default | Keys |
| --- | --- | --- | --- | --- | --- |
| `shelfId` | `shelf_id` | `String` / `UUID` | No | `Prisma uuid()` | PK |
| `bookcaseId` | `bookcase_id` | `String` / `UUID` | No | — | FK → `bookcases.bookcase_id` |
| `shelfNumber` | `shelf_number` | `Int` / `INTEGER` | No | — | — |

Secondary indexes include U `(bookcase_id, shelf_number)`.

### Section

`sections` — Physical measurement boundary and current inventory anchor. SQL groups observation and baseline fields. Services verify their provenance and manage holds.

| Prisma field | SQL column | Prisma / PostgreSQL | Nullable | Default | Keys |
| --- | --- | --- | --- | --- | --- |
| `sectionId` | `section_id` | `String` / `UUID` | No | `Prisma uuid()` | PK |
| `shelfId` | `shelf_id` | `String` / `UUID` | No | — | FK → `shelves.shelf_id` |
| `position` | `position` | `Int` / `INTEGER` | No | — | — |
| `side` | `side` | `SectionSide` / `section_side` | No | — | — |
| `currentWeightGrams` | `current_weight_g` | `Decimal` / `DECIMAL(65,30)` | Yes | — | — |
| `maxWeightGrams` | `max_weight_g` | `Decimal` / `DECIMAL(65,30)` | Yes | — | — |
| `weightEvidenceAfter` | `weight_evidence_after` | `DateTime` / `TIMESTAMPTZ(3)` | Yes | — | — |
| `weightMeasuredAt` | `last_read_at` | `DateTime` / `TIMESTAMPTZ(3)` | Yes | — | — |
| `baselineWeightGrams` | `baseline_weight_g` | `Decimal` / `DECIMAL(65,30)` | Yes | — | — |
| `baselineVerifiedAt` | `baseline_verified_at` | `DateTime` / `TIMESTAMPTZ(3)` | Yes | — | — |
| `baselineReadingId` | `baseline_reading_id` | `String` / `UUID` | Yes | — | UK, FK → `weight_readings.reading_id` |
| `requiresReconciliation` | `requires_reconciliation` | `Boolean` / `BOOLEAN` | No | `true` | — |

Secondary indexes include U `(baseline_reading_id)`, U `(shelf_id, position)`, U `(shelf_id, side)`.

### Device

`devices` — Logical assignment with a retained retirement history. Type-specific sensor identity is validated in the API. Only active assignments occupy the unique slot.

| Prisma field | SQL column | Prisma / PostgreSQL | Nullable | Default | Keys |
| --- | --- | --- | --- | --- | --- |
| `deviceId` | `device_id` | `String` / `UUID` | No | `Prisma uuid()` | PK |
| `sectionId` | `section_id` | `String` / `UUID` | No | — | FK → `sections.section_id` |
| `type` | `type` | `DeviceType` / `device_type` | No | — | — |
| `hardwareAddress` | `hardware_address` | `String` / `TEXT` | No | — | — |
| `sensorId` | `sensor_id` | `String` / `TEXT` | Yes | — | — |
| `status` | `status` | `DeviceStatus` / `device_status` | No | `offline` | — |
| `lastSeenAt` | `last_seen_at` | `DateTime` / `TIMESTAMPTZ(3)` | Yes | — | — |
| `retiredAt` | `retired_at` | `DateTime` / `TIMESTAMPTZ(3)` | Yes | — | — |

Secondary indexes include I `(section_id)`, I `(type)`, I `(status)`, I `(hardware_address)`, I `(sensor_id)`, P `(section_id, type)`.

### DeviceCommand

`device_commands` — Durable instruction for one LED and its section at issuance. SQL checks status times. Firmware and backend enforce the payload protocol.

| Prisma field | SQL column | Prisma / PostgreSQL | Nullable | Default | Keys |
| --- | --- | --- | --- | --- | --- |
| `commandId` | `command_id` | `String` / `UUID` | No | `Prisma uuid()` | PK |
| `deviceId` | `device_id` | `String` / `UUID` | No | — | FK → `devices.device_id` |
| `sectionId` | `section_id` | `String` / `UUID` | No | — | FK → `sections.section_id` |
| `type` | `type` | `DeviceCommandType` / `device_command_type` | No | — | — |
| `payload` | `payload` | `Json` / `JSONB` | No | — | — |
| `status` | `status` | `DeviceCommandStatus` / `device_command_status` | No | `queued` | — |
| `issuedAt` | `issued_at` | `DateTime` / `TIMESTAMPTZ(3)` | No | `CURRENT_TIMESTAMP` | — |
| `expiresAt` | `expires_at` | `DateTime` / `TIMESTAMPTZ(3)` | No | — | — |
| `acceptedAt` | `accepted_at` | `DateTime` / `TIMESTAMPTZ(3)` | Yes | — | — |
| `completedAt` | `completed_at` | `DateTime` / `TIMESTAMPTZ(3)` | Yes | — | — |
| `failedAt` | `failed_at` | `DateTime` / `TIMESTAMPTZ(3)` | Yes | — | — |
| `expiredAt` | `expired_at` | `DateTime` / `TIMESTAMPTZ(3)` | Yes | — | — |
| `failureReason` | `failure_reason` | `String` / `TEXT` | Yes | — | — |

Secondary indexes include I `(device_id, status, issued_at)`, I `(section_id, issued_at)`, I `(status, expires_at)`, I `(issued_at)`.

### WeightReading

`weight_readings` — One reported sample. The service deduplicates messages and validates stream continuity. SQL permits repeated sequence values.

| Prisma field | SQL column | Prisma / PostgreSQL | Nullable | Default | Keys |
| --- | --- | --- | --- | --- | --- |
| `readingId` | `reading_id` | `String` / `UUID` | No | `Prisma uuid()` | PK |
| `deviceId` | `device_id` | `String` / `UUID` | No | — | FK → `devices.device_id` |
| `sectionId` | `section_id` | `String` / `UUID` | No | — | FK → `sections.section_id` |
| `deviceMessageId` | `device_message_id` | `String` / `TEXT` | No | — | — |
| `sensorId` | `sensor_id` | `String` / `TEXT` | No | — | — |
| `weightGrams` | `weight_g` | `Decimal` / `DECIMAL(65,30)` | No | — | — |
| `stable` | `stable` | `Boolean` / `BOOLEAN` | No | — | — |
| `sequence` | `sequence` | `BigInt` / `BIGINT` | No | — | — |
| `measuredAt` | `measured_at` | `DateTime` / `TIMESTAMPTZ(3)` | No | — | — |
| `receivedAt` | `received_at` | `DateTime` / `TIMESTAMPTZ(3)` | No | `CURRENT_TIMESTAMP` | — |
| `processingStatus` | `processing_status` | `WeightReadingProcessingStatus` / `weight_reading_processing_status` | No | `queued` | — |

Secondary indexes include I `(processing_status, received_at)`, I `(section_id, processing_status, sequence)`, I `(device_id, sequence)`, U `(device_id, device_message_id)`.

### WeightEvent

`weight_events` — One detected change per source reading at most. SQL checks arithmetic and direction. Resolution verifies candidates and evidence.

| Prisma field | SQL column | Prisma / PostgreSQL | Nullable | Default | Keys |
| --- | --- | --- | --- | --- | --- |
| `weightEventId` | `weight_event_id` | `String` / `UUID` | No | `Prisma uuid()` | PK |
| `readingId` | `reading_id` | `String` / `UUID` | No | — | UK, FK → `weight_readings.reading_id` |
| `sectionId` | `section_id` | `String` / `UUID` | No | — | FK → `sections.section_id` |
| `previousWeightGrams` | `previous_weight_g` | `Decimal` / `DECIMAL(65,30)` | No | — | — |
| `currentWeightGrams` | `current_weight_g` | `Decimal` / `DECIMAL(65,30)` | No | — | — |
| `deltaWeightGrams` | `delta_weight_g` | `Decimal` / `DECIMAL(65,30)` | No | — | — |
| `direction` | `direction` | `WeightEventDirection` / `weight_event_direction` | No | — | — |
| `resolutionStatus` | `resolution_status` | `WeightEventResolutionStatus` / `weight_event_resolution_status` | No | — | — |
| `candidateCombinations` | `candidate_combinations` | `Json` / `JSONB` | Yes | — | — |
| `detectedAt` | `detected_at` | `DateTime` / `TIMESTAMPTZ(3)` | No | — | — |
| `resolvedAt` | `resolved_at` | `DateTime` / `TIMESTAMPTZ(3)` | Yes | — | — |

Secondary indexes include U `(reading_id)`, I `(resolution_status, detected_at)`, I `(detected_at)`, I `(section_id, detected_at)`.

### WeightEventCopy

`weight_event_copies` — Confirmed event membership. Both required references form one primary key. Services verify that membership supports the decision.

| Prisma field | SQL column | Prisma / PostgreSQL | Nullable | Default | Keys |
| --- | --- | --- | --- | --- | --- |
| `weightEventId` | `weight_event_id` | `String` / `UUID` | No | — | PK, FK → `weight_events.weight_event_id` |
| `copyId` | `copy_id` | `String` / `UUID` | No | — | PK, FK → `book_copies.copy_id` |

Secondary indexes include I `(copy_id)`.

### Borrowing entity

`borrowings` — One copy’s circulation history for one removal. SQL constrains lifecycle metadata. The service coordinates the current copy and confirmed event associations.

| Prisma field | SQL column | Prisma / PostgreSQL | Nullable | Default | Keys |
| --- | --- | --- | --- | --- | --- |
| `borrowingId` | `borrowing_id` | `String` / `UUID` | No | `Prisma uuid()` | PK |
| `copyId` | `copy_id` | `String` / `UUID` | No | — | FK → `book_copies.copy_id` |
| `borrowerName` | `borrower_name` | `String` / `TEXT` | Yes | — | — |
| `removedAt` | `removed_at` | `DateTime` / `TIMESTAMPTZ(3)` | No | — | — |
| `confirmedAt` | `confirmed_at` | `DateTime` / `TIMESTAMPTZ(3)` | Yes | — | — |
| `returnedAt` | `returned_at` | `DateTime` / `TIMESTAMPTZ(3)` | Yes | — | — |
| `removalEventId` | `removal_event_id` | `String` / `UUID` | No | — | FK → `weight_events.weight_event_id` |
| `returnEventId` | `return_event_id` | `String` / `UUID` | Yes | — | FK → `weight_events.weight_event_id` |
| `lifecycleStatus` | `lifecycle_status` | `BorrowingLifecycleStatus` / `borrowing_lifecycle_status` | No | `awaiting_borrower_name` | — |
| `cancelledAt` | `cancelled_at` | `DateTime` / `TIMESTAMPTZ(3)` | Yes | — | — |
| `cancelledByAdminId` | `cancelled_by_admin_id` | `String` / `UUID` | Yes | — | FK → `admins.admin_id` |
| `cancellationReason` | `cancellation_reason` | `String` / `TEXT` | Yes | — | — |

Secondary indexes include I `(copy_id)`, I `(lifecycle_status)`, I `(removed_at)`, I `(cancelled_by_admin_id)`, U `(removal_event_id, copy_id)`, U `(return_event_id, copy_id)`, P `(copy_id)`.

### RegistrationSession

`registration_sessions` — A measured placement attempt. A session can produce at most one copy. Services check ordered evidence before committing the new assignment.

| Prisma field | SQL column | Prisma / PostgreSQL | Nullable | Default | Keys |
| --- | --- | --- | --- | --- | --- |
| `registrationId` | `registration_id` | `String` / `UUID` | No | `Prisma uuid()` | PK |
| `adminId` | `admin_id` | `String` / `UUID` | No | — | FK → `admins.admin_id` |
| `sectionId` | `section_id` | `String` / `UUID` | No | — | FK → `sections.section_id` |
| `bookId` | `book_id` | `String` / `UUID` | No | — | FK → `books.book_id` |
| `copyId` | `copy_id` | `String` / `UUID` | Yes | — | UK, FK → `book_copies.copy_id` |
| `beforeReadingId` | `before_reading_id` | `String` / `UUID` | Yes | — | FK → `weight_readings.reading_id` |
| `afterReadingId` | `after_reading_id` | `String` / `UUID` | Yes | — | FK → `weight_readings.reading_id` |
| `beforeWeightGrams` | `before_weight_g` | `Decimal` / `DECIMAL(65,30)` | Yes | — | — |
| `afterWeightGrams` | `after_weight_g` | `Decimal` / `DECIMAL(65,30)` | Yes | — | — |
| `state` | `state` | `RegistrationState` / `registration_state` | No | `awaiting_baseline` | — |
| `createdAt` | `created_at` | `DateTime` / `TIMESTAMPTZ(3)` | No | `CURRENT_TIMESTAMP` | — |
| `completionRequestedAt` | `completion_requested_at` | `DateTime` / `TIMESTAMPTZ(3)` | Yes | — | — |
| `completedAt` | `completed_at` | `DateTime` / `TIMESTAMPTZ(3)` | Yes | — | — |
| `failedAt` | `failed_at` | `DateTime` / `TIMESTAMPTZ(3)` | Yes | — | — |
| `failureReason` | `failure_reason` | `String` / `TEXT` | Yes | — | — |

Secondary indexes include U `(copy_id)`, I `(section_id, state, created_at)`, I `(admin_id, created_at)`, I `(book_id)`, I `(state, created_at)`, I `(created_at)`, P `(section_id)`.

### Admin

`admins` — Administrator identity. SQL enforces uniqueness of stored email text. The account service canonicalizes input and protects the last active administrator.

| Prisma field | SQL column | Prisma / PostgreSQL | Nullable | Default | Keys |
| --- | --- | --- | --- | --- | --- |
| `adminId` | `admin_id` | `String` / `UUID` | No | `Prisma uuid()` | PK |
| `email` | `email` | `String` / `TEXT` | No | — | UK |
| `passwordHash` | `password_hash` | `String` / `TEXT` | No | — | — |
| `isActive` | `is_active` | `Boolean` / `BOOLEAN` | No | `true` | — |

Secondary indexes include U `(email)`.

### AdminSession

`admin_sessions` — One independent login. SQL bounds the timestamps and digest format. The backend checks activity, revocation and expiry on use.

| Prisma field | SQL column | Prisma / PostgreSQL | Nullable | Default | Keys |
| --- | --- | --- | --- | --- | --- |
| `sessionId` | `session_id` | `String` / `UUID` | No | `Prisma uuid()` | PK |
| `adminId` | `admin_id` | `String` / `UUID` | No | — | FK → `admins.admin_id` |
| `tokenHash` | `token_hash` | `String` / `TEXT` | No | — | UK |
| `issuedAt` | `issued_at` | `DateTime` / `TIMESTAMPTZ(3)` | No | — | — |
| `expiresAt` | `expires_at` | `DateTime` / `TIMESTAMPTZ(3)` | No | — | — |
| `revokedAt` | `revoked_at` | `DateTime` / `TIMESTAMPTZ(3)` | Yes | — | — |

Secondary indexes include U `(token_hash)`, I `(admin_id, revoked_at)`, I `(expires_at)`.

### AuditLog

`audit_logs` — Attributed administrative change. The writer validates snapshot fields. The target UUID remains meaningful even after a permitted deletion.

| Prisma field | SQL column | Prisma / PostgreSQL | Nullable | Default | Keys |
| --- | --- | --- | --- | --- | --- |
| `auditId` | `audit_id` | `String` / `UUID` | No | `Prisma uuid()` | PK |
| `adminId` | `admin_id` | `String` / `UUID` | No | — | FK → `admins.admin_id` |
| `action` | `action` | `String` / `TEXT` | No | — | — |
| `entityType` | `entity_type` | `String` / `TEXT` | No | — | — |
| `entityId` | `entity_id` | `String` / `UUID` | No | — | — |
| `previousData` | `previous_data` | `Json` / `JSONB` | Yes | — | — |
| `newData` | `new_data` | `Json` / `JSONB` | Yes | — | — |
| `reason` | `reason` | `String` / `TEXT` | Yes | — | — |
| `createdAt` | `created_at` | `DateTime` / `TIMESTAMPTZ(3)` | No | `CURRENT_TIMESTAMP` | — |

Secondary indexes include I `(admin_id, created_at)`, I `(entity_type, entity_id, created_at)`, I `(action, created_at)`, I `(created_at)`.

## Inventory and physical hierarchy

A Book holds searchable metadata. Its copies can occupy different sections and retain individual registered weights. A bookcase owns shelves numbered with positive integers unique within that bookcase. Renumbering preserves the shelf UUID.

[Administrative shelf creation](../software/backend/src/services/admin-shelf.service.js) creates two sections. SQL permits only position 1 on the left and position 2 on the right, with separate uniqueness per shelf for position and side. This caps the possible rows at two. Direct SQL can still leave zero or one section.

Registration creates an available copy with measured weight. [Copy correction](../software/backend/src/services/admin-copy.service.js) checks that the item is available, examines outstanding work and checks destination capacity for a move. A change holds affected sections for verification. Archiving retains the row, assignment, timestamp and attribution while releasing reserved mass. Moving a copy changes its current location. Historical readings, events and commands keep their own section references. Audit snapshots preserve the assignment change.

[Hierarchy deletion](../software/backend/src/services/admin-hierarchy-deletion.js) checks dependent rows and historical use, including previous and new section assignments in copy and device audits. A parent cannot simply cascade away its evidence. Eligible child rows must be removed in dependency order within the approved workflow.

## Devices and commands

A physical board can represent a sensor and an LED with independent logical UUIDs and heartbeats. `hardwareAddress` describes the endpoint. The [device API](../software/backend/src/controllers/admin-device.controller.js) requires a source identifier for a sensor and excludes a populated sensor ID for an LED. Neither address nor sensor ID has a unique index. Controller token digests and scopes come from `SMART_BOOKSHELF_DEVICE_CONTROLLERS` through [device authentication](../software/backend/src/middleware/device-auth.js). There is no controller or controller-credential table.

The [heartbeat service](../software/backend/src/services/device.service.js) records status and last contact. Effective status reads as offline when contact is absent or older than 30 seconds. This calculation leaves the stored status intact. Retirement timestamps preserve historical assignments while releasing the active slot. [Device administration](../software/backend/src/services/admin-device.service.js) checks outstanding commands and potentially active leases. Sensor retirement holds the section. Replacement requires an eligible assignment, configured capacity and fresh verification.

A command records device and section at issue. Its `set_led` payload contains mode-specific data. [Upgraded leases](../software/backend/src/services/locate-lease.service.js) store copy identity and generation in the ON payload and target command, generation, borrowing identity and revision in applicable updates. These are JSON properties without relational guarantees. Heartbeat prepares eligible updates from committed loans. [Polling](../software/backend/src/services/device-command.service.js) reads eligible queued rows without consuming them.

The service records acceptance before success or failure. An elapsed deadline prevents delivery even when the row still says queued. An expiry acknowledgement records `expired`. A repeated Locate can reuse an eligible queued, accepted or completed upgraded command without extending delivery. Acknowledgement times attest to reports received. GPIO output and local timer behavior require hardware qualification. See the [LED lifecycle](BACKEND_ARCHITECTURE.md#locate-and-led-lifecycle).

## Measurements and events

[Ingestion](../software/backend/src/services/weight-reading.service.js) assigns a reading UUID through Prisma. The hardware supplies a message ID scoped to a logical device. A matching retry returns the original receipt. Changed content under the same ID conflicts. The device and sequence index is **non-unique**. Under locks the service requires each new sequence after the first to advance by one. Reboot recovery must retain that continuity.

`measured_at` records sensor time and `received_at` records receipt. The service checks chronology and the window from 120 seconds before receipt through 5 seconds ahead. Safe unstable observations ordinarily become ignored. Safe stable readings queue and normally update the latest section measurement. Audited registration reserves those readings for its own decisions. Unsafe timing, faults or overload can retain a reading for review and hold the section. A persisted observation may therefore consume a sequence without supporting a baseline.

The verified anchor combines baseline grams, verification time and a unique reading reference. The service checks sensor, section, stability and weight agreement. `weight_evidence_after` sets a separate freshness boundary. [Detection](../software/backend/src/services/weight-detection.service.js) compares the selected observation with the verified weight. Within noise it processes the observation and leaves the baseline fixed. A meaningful signed change can produce one event per reading with previous and current mass, exact delta and server detection time.

[Matching](../software/backend/src/services/weight-matching.service.js) searches available local copies for removals and eligible open loans across sections for returns. Noise and match tolerances each default to 5 g. The search caps candidates at 24, states at 100,000 and combinations at 64. An incomplete search cannot prove uniqueness. Equal masses or different combinations with the same sum can require review.

An unresolved event stores candidate evidence where available, retains the old baseline and blocks ordinary matching. Resolution or dismissal records a terminal timestamp. Confirmed identities belong in `weight_event_copies`. Its composite key prevents duplicate membership while allowing one event to involve many items and one item to participate in many events over time. A JSON candidate list makes no such assertion.

## Borrowing

The [resolver](../software/backend/src/services/weight-resolution.service.js) creates one loan per confirmed removal association. A complete unique removal or a revalidated selection of an offered combination can open a loan. `removed_at` records the measurement time. The required removal event and optional return event each have a separate unique pairing with the copy. A return event can close several loans for different copies. The partial unique key prevents a second open loan for one item.

| Lifecycle | Entered by | Name and confirmation time | Return time and event | Cancellation fields | Copy immediately after |
|---|---|---|---|---|---|
| `awaiting_borrower_name` | Resolve removal | Both absent | Both absent | All absent | `awaiting_borrower_name` |
| `borrowed` | Confirm pending name | Both required | Both absent | All absent | `borrowed` |
| `returned` | Return a confirmed loan | Both required | Both required | All absent | `available` |
| `returned_unconfirmed` | Return before confirmation | Both absent | Both required | All absent | `available` |
| `cancelled` | Correct either open state | Both absent or both present | Both absent | Time required, actor and reason nullable in SQL | `available` |

A present name must be nonblank. A supplied cancellation reason must also be nonblank. The timestamp checks allow equality and require chronological order. SQL constrains the metadata in each row. [Confirmation](../software/backend/src/services/borrowing.service.js) and resolution coordinate the copy, event direction, location, original associations and open loan. A later borrowing can change the copy again without rewriting its history.

Physical returns use a verified event at the original section. [Administrative cancellation](../software/backend/src/services/admin-borrowing.service.js) corrects a mistaken loan with an attributed administrator, reason, timed hold and verified physical inventory including the item. It preserves any confirmed name, creates no return event and requires fresh reconciliation. [Restoration or invalid-detection dismissal](../software/backend/src/services/admin-weight-event.service.js) closes an unresolved detection without closing an actual loan.

## Physical registration

An administrator confirms inventory, selects book metadata and starts a section session. The active-session index covers the first three states. The [registration service](../software/backend/src/services/admin-registration.service.js) interprets API actions as transitions. The action names are never additional states.

| Stored state | Entry action | Reading and weight pairs | Completion request | Result |
|---|---|---|---|---|
| `awaiting_baseline` | Start | Neither | Absent | Open |
| `awaiting_book` | `capture_before` | Before only | Absent | Open |
| `awaiting_stable_reading` | `placed` | Before only | Required | Open |
| `completed` | `finalize` | Both | Required | Copy and completion time required |
| `failed` | Cancel an active session | Retained evidence subject to dependencies | Optional subject to dependencies | Failure time required, optional nonblank reason |

Open rows have no copy, completion time or failure metadata. Completed rows exclude failure metadata. Failed rows exclude copy and completion time. Each reading travels with its weight. A request requires before evidence and after evidence requires a request, including on failed rows.

Pristine commissioning requires stable zero. An established section needs a stable reading consistent with its anchor. After placement the service checks the observation sequence, source and stable gain. Final evidence must be measured and received after the request and meet freshness checks. SQL requires a positive difference for completion. The service requires a gain above noise and sets registered grams to after minus before. It creates the copy, records evidence dispositions, completes registration, establishes the measured baseline and audits the changes atomically.

A session expires after 15 minutes and requires authenticated cancellation. A sensor fault blocks completion even during initial commissioning. A later healthy heartbeat cannot restore pre-fault evidence. Rejection creates no copy or new baseline. Cancel the interrupted session, restore the physical set and reconcile with fresh evidence before restarting.

## Administrator identity and sessions

[Account management](../software/backend/src/services/admin-accounts.js) trims and lowercases email and checks for ambiguous historical matches. The unique SQL index operates on stored text. It does not normalize whitespace or case. Deactivation retains attribution for registrations, archives, cancellations and audits. The [operator CLI](../software/backend/scripts/admin-cli.js) handles creation, password reset and deactivation through separate database authority.

[Password storage](../software/backend/src/services/password-security.js) uses versioned scrypt with N = 131072, r = 8, p = 1, a 16-byte random salt and 64-byte derived key. The stored dollar-separated fields are the algorithm, version 1, three parameters, 32 lowercase hexadecimal salt characters and 128 lowercase hexadecimal key characters. SQL checks only that the hash is nonblank.

[Login](../software/backend/src/services/admin-login.js) rechecks the verified active identity under lock. A successful login returns an opaque base64url token from 32 random bytes once. The session row stores its unique lowercase SHA-256 hexadecimal digest and database-clock issuance with an absolute 60-minute expiry. One account may have several sessions. [Session checks](../software/backend/src/services/admin-sessions.js) reject revoked, expired or inactive identities. Logout revokes one session. Reset and deactivation revoke unrevoked sessions transactionally. Revocation after expiry is valid. Controller credentials cannot substitute for these sessions.

## Audit history

The [audit writer](../software/backend/src/services/admin-audit.js) obtains the actor from transaction authorization. Each row identifies the action, target type and target UUID. Previous and new JSON snapshots describe the decision, with an optional reason and creation time. Creation has no previous snapshot and deletion no new snapshot. The writer validates policy-specific allowlists, size and identifiers, excluding passwords, credential hashes, bearer tokens and unnecessary personal data.

`entity_id` is polymorphic. A deleted hierarchy object can still be identified by type and UUID without a dangling relational constraint. The actor remains protected by an administrator FK. Operator activity outside an administrator session has a separate attribution boundary.

The application appends history. These migrations do not prohibit UPDATE, DELETE or TRUNCATE on the audit table for sufficiently privileged roles. Deployment must separate ownership from runtime authority and restrict grants to insertion and necessary reads or provide equivalent SQL protections.

## Enum reference

All 11 types were introduced by M1. Values appear in declaration order. The enum bounds the vocabulary. The service and row checks determine permitted changes.

| Prisma / PostgreSQL | Used by | Values and meanings |
|---|---|---|
| `SectionSide` / `section_side` | `Section.side` | `left` position 1 · `right` position 2 |
| `BookCopyStatus` / `book_copy_status` | `BookCopy.status` | `available` present and eligible for inventory use · `awaiting_borrower_name` removed with name pending · `borrowed` confirmed loan open · `archived` withdrawn from active inventory |
| `DeviceType` / `device_type` | `Device.type` | `weight_sensor` reports mass · `led` receives light commands |
| `DeviceStatus` / `device_status` | `Device.status` | `online` reported healthy · `offline` recorded disconnected or initial state · `error` reported device fault |
| `DeviceCommandType` / `device_command_type` | `DeviceCommand.type` | `set_led` LED instruction with mode in JSON |
| `DeviceCommandStatus` / `device_command_status` | `DeviceCommand.status` | `queued` waiting for acceptance · `accepted` controller accepted · `completed` controller reported success · `failed` execution failed · `expired` expiry recorded |
| `WeightReadingProcessingStatus` / `weight_reading_processing_status` | `WeightReading.processingStatus` | `queued` awaiting evaluation · `processed` decision recorded, possibly unresolved · `ignored` excluded from ordinary processing · `review_required` requires evidence review |
| `WeightEventDirection` / `weight_event_direction` | `WeightEvent.direction` | `removal` negative change · `return` positive change |
| `WeightEventResolutionStatus` / `weight_event_resolution_status` | `WeightEvent.resolutionStatus` | `awaiting_candidate_selection` offered removal alternatives · `unmatched` no matching set · `awaiting_admin_resolution` administrator review needed · `resolved` identities confirmed · `dismissed` closed without a confirmed match |
| `BorrowingLifecycleStatus` / `borrowing_lifecycle_status` | `Borrowing.lifecycleStatus` | `awaiting_borrower_name` open pending name · `borrowed` open with name · `returned` closed after confirmation · `returned_unconfirmed` closed before confirmation · `cancelled` erroneous loan administratively closed |
| `RegistrationState` / `registration_state` | `RegistrationSession.state` | `awaiting_baseline` waiting for initial capture · `awaiting_book` ready for placement · `awaiting_stable_reading` waiting for subsequent stable evidence · `completed` copy created · `failed` closed unsuccessfully |

## Constraints and integrity

The migrations define **15 primary keys, 27 foreign keys and 35 named CHECK constraints**. Each primary key is named after its SQL table with the suffix `_pkey`. Fourteen are single UUIDs. The junction uses `(weight_event_id, copy_id)`. Each FK name follows `<table>_<column>_fkey`. The [dictionary](#entity-data-dictionary) gives all targets and nullability. Deletion of a referenced parent is restricted even for nullable references. A referenced key update cascades to its dependent columns. This does not authorize changing historical assignments.

Standalone and compound uniqueness outside primary keys is implemented with unique indexes. Nulls remain distinct in these indexes. A CHECK validates the stored row, without proving who made a change or what the previous state was.

### Conditional uniqueness

These three M1 predicates are reproduced with whitespace normalized. Only matching rows compete for the indexed key.

**`borrowings_one_open_per_copy_idx`** on `borrowings` `(copy_id)`. Only one open loan per copy. Closed history remains available.

```sql
WHERE "returned_at" IS NULL AND "lifecycle_status" IN ( 'awaiting_borrower_name'::"borrowing_lifecycle_status", 'borrowed'::"borrowing_lifecycle_status" )
```

**`devices_one_active_type_per_section_idx`** on `devices` `(section_id, type)`. Only one active assignment of each type per section. Retirement frees the slot.

```sql
WHERE "retired_at" IS NULL
```

**`registration_sessions_one_active_per_section_idx`** on `registration_sessions` `(section_id)`. Only one active registration per section. Terminal attempts remain in history.

```sql
WHERE "state" IN ( 'awaiting_baseline'::"registration_state", 'awaiting_book'::"registration_state", 'awaiting_stable_reading'::"registration_state" )
```

### Named checks by migration

M1 through M4 refer to [migration history](#migration-history). Finite excludes NaN and both infinities. Nonblank requires at least one non-whitespace character.

| Migration | Table | CHECK name | Enforced condition and purpose |
|---|---|---|---|
| M1 | `shelves` | `shelves_shelf_number_positive_check` | Require a positive shelf number for physical ordering. |
| M1 | `sections` | `sections_position_side_check` | Allow only 1 with left or 2 with right to keep coordinates consistent. |
| M1 | `sections` | `sections_latest_measurement_pair_check` | Current weight and last read time must both exist or both be null to prevent undated samples. |
| M1 | `sections` | `sections_baseline_fields_pair_check` | Baseline weight, verification time and reading ID must all exist or all be null to preserve the anchor. |
| M1 | `sections` | `sections_missing_baseline_requires_reconciliation_check` | Missing baseline forces a hold so matching cannot start unanchored. |
| M1 | `sections` | `sections_finite_weights_check` | Current and baseline weights, when set, must be finite for comparison. |
| M1 | `book_copies` | `book_copies_registered_weight_positive_finite_check` | Require positive finite registered grams for matching. |
| M1 | `book_copies` | `book_copies_archive_metadata_status_check` | Archived copies require archive time. All three archive fields must be null otherwise. Actor and reason remain optional in SQL when archived. |
| M1 | `weight_readings` | `weight_readings_weight_finite_check` | Require finite samples. Ingestion separately rejects negative mass. |
| M1 | `weight_events` | `weight_events_weights_finite_check` | Require finite previous, current and delta weights for arithmetic. |
| M1 | `weight_events` | `weight_events_delta_consistency_check` | Require delta = current − previous to prevent inconsistent evidence. |
| M1 | `weight_events` | `weight_events_direction_delta_check` | Removal requires negative delta and return positive delta. Zero cannot represent an event. |
| M1 | `weight_events` | `weight_events_resolution_timestamp_check` | Require resolution time exactly for resolved or dismissed events to distinguish open work. |
| M1 | `weight_events` | `weight_events_resolved_at_chronological_check` | Resolution cannot predate detection. |
| M1 | `borrowings` | `borrowings_lifecycle_consistency_check` | Enforce the complete state and metadata combinations in the [loan state matrix](#borrowing), including the optional cancellation actor. |
| M1 | `borrowings` | `borrowings_confirmed_name_nonblank_check` | Confirmation requires a nonblank borrower name for attribution. |
| M1 | `borrowings` | `borrowings_timestamps_chronological_check` | Confirmation cannot predate removal. Return or cancellation cannot predate confirmation if present, otherwise removal. |
| M1 | `registration_sessions` | `registration_sessions_state_consistency_check` | Enforce the [registration state matrix](#physical-registration), including no created copy on failure and nonblank failure reason when supplied. |
| M1 | `registration_sessions` | `registration_sessions_reading_weight_pair_check` | Each before or after reading ID must appear together with its weight to preserve snapshots. |
| M1 | `registration_sessions` | `registration_sessions_weight_snapshots_finite_check` | Require finite before and after weights whenever supplied. |
| M1 | `registration_sessions` | `registration_sessions_completed_weight_difference_check` | Completion requires after weight greater than before weight to establish a positive gain. |
| M1 | `registration_sessions` | `registration_sessions_server_timestamps_check` | Request cannot precede creation. Completion requires a request and cannot precede it. Failure cannot precede the request or, absent one, creation. |
| M1 | `device_commands` | `device_commands_expiration_after_issuance_check` | Expiry must follow issue for a positive delivery window. |
| M1 | `device_commands` | `device_commands_status_timestamps_check` | Queued has no acknowledgement times. Accepted has only acceptance. Each terminal state requires its own terminal time and excludes the other two. Acceptance is optional for terminal rows in SQL. |
| M1 | `device_commands` | `device_commands_server_timestamps_check` | Acceptance, completion and failure cannot precede issue. Expiry reporting cannot precede expiry. Terminal timestamps cannot precede acceptance when present. |
| M1 | `admins` | `admins_email_nonblank_check` | Reject whitespace-only email identifiers. |
| M1 | `admins` | `admins_password_hash_nonblank_check` | Reject blank password hashes. The application validates the scrypt profile. |
| M1 | `audit_logs` | `audit_logs_action_nonblank_check` | Reject blank actions for traceability. |
| M1 | `audit_logs` | `audit_logs_entity_type_nonblank_check` | Reject blank target types for polymorphic lookup. |
| M1 | `audit_logs` | `audit_logs_optional_reason_nonblank_check` | Reject blank supplied reasons while allowing null. |
| M2 | `registration_sessions` | `registration_sessions_reading_dependencies_check` | Completion request requires a before reading. An after reading requires a request. This closes gaps in failed-session evidence. |
| M3 | `admin_sessions` | `admin_sessions_token_hash_format_check` | Require exactly 64 lowercase hexadecimal characters under C collation for digest storage. |
| M3 | `admin_sessions` | `admin_sessions_expiration_after_issuance_check` | Expiry must strictly follow issuance for a valid session interval. |
| M3 | `admin_sessions` | `admin_sessions_revocation_after_issuance_check` | Allow null or revocation at or after issuance, including after expiry. |
| M4 | `sections` | `sections_max_weight_check` | Allow null or a value above zero and at most 999999999.999 equal to its truncation at three decimal places. This bounds configurable load. |

## Indexing strategy

Each primary key has its own unique backing index. The migrations additionally create **50 explicit indexes** across the application tables. There are 36 ordinary indexes, 11 unconditional unique indexes and three partial unique indexes. M1 creates 47 and M3 adds three for sessions. The list excludes internal catalog objects and migration metadata. Column order below follows SQL, with default ascending B-tree ordering.

| Table | Index | Kind | Columns in order |
| --- | --- | --- | --- |
| `book_copies` | `book_copies_book_id_idx` | Ordinary | `book_id` |
| `book_copies` | `book_copies_section_id_idx` | Ordinary | `section_id` |
| `book_copies` | `book_copies_section_id_status_idx` | Ordinary | `section_id, status` |
| `book_copies` | `book_copies_status_idx` | Ordinary | `status` |
| `book_copies` | `book_copies_archived_by_admin_id_idx` | Ordinary | `archived_by_admin_id` |
| `shelves` | `shelves_bookcase_id_shelf_number_key` | Unique | `bookcase_id, shelf_number` |
| `sections` | `sections_baseline_reading_id_key` | Unique | `baseline_reading_id` |
| `sections` | `sections_shelf_id_position_key` | Unique | `shelf_id, position` |
| `sections` | `sections_shelf_id_side_key` | Unique | `shelf_id, side` |
| `devices` | `devices_section_id_idx` | Ordinary | `section_id` |
| `devices` | `devices_type_idx` | Ordinary | `type` |
| `devices` | `devices_status_idx` | Ordinary | `status` |
| `devices` | `devices_hardware_address_idx` | Ordinary | `hardware_address` |
| `devices` | `devices_sensor_id_idx` | Ordinary | `sensor_id` |
| `devices` | `devices_one_active_type_per_section_idx` | Partial unique | `section_id, type` |
| `device_commands` | `device_commands_device_status_issued_at_idx` | Ordinary | `device_id, status, issued_at` |
| `device_commands` | `device_commands_section_issued_at_idx` | Ordinary | `section_id, issued_at` |
| `device_commands` | `device_commands_status_expires_at_idx` | Ordinary | `status, expires_at` |
| `device_commands` | `device_commands_issued_at_idx` | Ordinary | `issued_at` |
| `weight_readings` | `weight_readings_processing_status_received_at_idx` | Ordinary | `processing_status, received_at` |
| `weight_readings` | `weight_readings_section_status_sequence_idx` | Ordinary | `section_id, processing_status, sequence` |
| `weight_readings` | `weight_readings_device_sequence_idx` | Ordinary | `device_id, sequence` |
| `weight_readings` | `weight_readings_device_id_device_message_id_key` | Unique | `device_id, device_message_id` |
| `weight_events` | `weight_events_reading_id_key` | Unique | `reading_id` |
| `weight_events` | `weight_events_resolution_status_detected_at_idx` | Ordinary | `resolution_status, detected_at` |
| `weight_events` | `weight_events_detected_at_idx` | Ordinary | `detected_at` |
| `weight_events` | `weight_events_section_detected_at_idx` | Ordinary | `section_id, detected_at` |
| `weight_event_copies` | `weight_event_copies_copy_id_idx` | Ordinary | `copy_id` |
| `borrowings` | `borrowings_copy_id_idx` | Ordinary | `copy_id` |
| `borrowings` | `borrowings_lifecycle_status_idx` | Ordinary | `lifecycle_status` |
| `borrowings` | `borrowings_removed_at_idx` | Ordinary | `removed_at` |
| `borrowings` | `borrowings_cancelled_by_admin_id_idx` | Ordinary | `cancelled_by_admin_id` |
| `borrowings` | `borrowings_removal_event_id_copy_id_key` | Unique | `removal_event_id, copy_id` |
| `borrowings` | `borrowings_return_event_id_copy_id_key` | Unique | `return_event_id, copy_id` |
| `borrowings` | `borrowings_one_open_per_copy_idx` | Partial unique | `copy_id` |
| `registration_sessions` | `registration_sessions_copy_id_key` | Unique | `copy_id` |
| `registration_sessions` | `registration_sessions_section_state_created_at_idx` | Ordinary | `section_id, state, created_at` |
| `registration_sessions` | `registration_sessions_admin_created_at_idx` | Ordinary | `admin_id, created_at` |
| `registration_sessions` | `registration_sessions_book_id_idx` | Ordinary | `book_id` |
| `registration_sessions` | `registration_sessions_state_created_at_idx` | Ordinary | `state, created_at` |
| `registration_sessions` | `registration_sessions_created_at_idx` | Ordinary | `created_at` |
| `registration_sessions` | `registration_sessions_one_active_per_section_idx` | Partial unique | `section_id` |
| `admins` | `admins_email_key` | Unique | `email` |
| `admin_sessions` | `admin_sessions_token_hash_key` | Unique | `token_hash` |
| `admin_sessions` | `admin_sessions_admin_id_revoked_at_idx` | Ordinary | `admin_id, revoked_at` |
| `admin_sessions` | `admin_sessions_expires_at_idx` | Ordinary | `expires_at` |
| `audit_logs` | `audit_logs_admin_created_at_idx` | Ordinary | `admin_id, created_at` |
| `audit_logs` | `audit_logs_entity_history_idx` | Ordinary | `entity_type, entity_id, created_at` |
| `audit_logs` | `audit_logs_action_created_at_idx` | Ordinary | `action, created_at` |
| `audit_logs` | `audit_logs_created_at_idx` | Ordinary | `created_at` |

### How the access paths fit the workload

These are architectural interpretations of the queries. No benchmark or execution plan was collected.

- Shelf numbering and section positions support traversal within a parent. Copy indexes support catalogue expansion, section availability and archive attribution. There is no dedicated title or author search index here.
- Device lookup can use assignment, address, sensor, status or type. Polling filters by device and status before ordering commands by issue time. Expiry review has a separate status and deadline path.
- Processing can scan a section and disposition in sequence order. Per-device sequence supports chronology checks. The receipt-time index groups backlog by disposition. Event reviews filter by status or section and detection time. The junction PK begins with the event, so a separate copy index supports reverse history.
- Loan history uses copy, lifecycle or removal time. Event and copy pairs protect replay identity. Registration indexes support active work by section, chronological review by actor or state and book references.
- Session digest lookup is unique. Administrator and revocation time support account-wide revocation. Expiry can support maintenance. Audit history groups by actor, target pair or action before creation time. These indexes incur write and storage costs and do not guarantee a particular query plan.

## Capacity and reconciliation

M4 adds nullable `Section.maxWeightGrams` as `sections.max_weight_g DECIMAL(65,30)`. The check allows null or **0 < grams ≤ 999999999.999** with `max_weight_g = trunc(max_weight_g, 3)`. Extra trailing zeroes are harmless. A legacy null uses `SMART_BOOKSHELF_WEIGHT_CAPACITY_GRAMS` with a default of 20,000 g. This default provides no physical rating. Administrative sensor assignment or replacement requires explicit capacity.

[Reserved weight](../software/backend/src/services/section-capacity.service.js) sums registered grams for available, pending and borrowed copies. A borrowed item reserves its place until return. Archiving releases its reservation. For example, 1,600 g reserved against a 2,000 g limit leaves 400 g of space even if the latest observation is only 1,000 g. There is no universal copy-count cap.

[Capacity changes](../software/backend/src/services/admin-section.service.js) respect open registration and reserved mass. Moving a copy checks projected destination mass. Registration checks available room at start and the measured addition at finalization. A commissioned reduction needs trustworthy online sensor evidence with both timestamps fresh and strictly beyond any `weightEvidenceAfter` cutoff. A trusted load above the proposed limit blocks the change. A commissioned change advances the verification boundary and holds the section. Identical retries leave it intact.

Overload and sensor errors establish holds and evidence boundaries. Remove excess load and address faults before [reconciliation](../software/backend/src/services/admin-reconciliation.service.js).

1. Review the preview and resolve blocking work. A separate `review_history` token selects up to 32 eligible historical readings in order. The service revalidates the prefix and audits each change to ignored plus the section decision. Processed and protected evidence stays intact. No batch clears the hold or advances the anchor.
2. Obtain fresh stable evidence measured and received after the last review and applicable boundaries. Check the physical set against all inventory pages of 1–32 entries. Restart if the assignment and open-loan snapshot changes.
3. Confirm explicit identities for small sets where supported. Above 32 assigned copies reconciliation uses a snapshot token, count and canonical SHA-256 digest of independently verified present IDs. Follow the [confirmation contract](API_CONTRACT.md#administrator-section-reconciliation). The digest cannot prove which books were physically present.
4. Final confirmation rechecks inventory, loan consistency, evidence and mass under lock. It records disposition changes, audit evidence and a verified baseline and clears the hold. Separate limits on reading and weight-event evidence, or inconsistencies between open loans and inventory, can still prevent completion.

## Transactions and concurrency

An FK can prove a reading exists. Only the transaction can verify that the reading belongs to the correct active sensor, agrees with its section and supports the change being committed. See [backend transactions](BACKEND_ARCHITECTURE.md#transactions-and-concurrency) for the broader request path.

- Participating resolution writers use [transaction advisory lock (170024, 5)](../software/backend/src/services/resolution-locks.js) with a local two-second lock timeout. Ordinary reads and ingestion do not all take this lock. The services use section, sensor and evidence row locks. Local copy and loan locks use deterministic ID order and `FOR UPDATE NOWAIT`. Contention can defer work. Transaction budgets vary by path.
- Protected administrative writes lock the administrator and reauthorize the session inside the transaction. A required audit failure rolls back the associated mutation. Conditional indexes provide an additional defense against simultaneous conflicting inserts.
- The [controlled queue](../software/backend/src/services/weight-queue.service.js) processes one reading per transaction in ordered section visits. Unique resolution commits event associations, loans, copy status, reading disposition and baseline together. A failure leaves prior commits intact. Applicable [SSE notifications](../software/backend/src/services/event-stream.service.js) follow commit and have no durable replay guarantee. Express startup does not start continuous processing.
- P6-01 permits independent simultaneous returns only after proving disjoint original-section loans. F01 checks the entire foreign observation tail against a fixed weight or verified baseline, including continuity and chronology. The proof leaves foreign rows for their own queue invocation. Late physical reports remain possible.
- P6-02 separates bounded history review from baseline recovery. F02 separates capacity from matching limits. Final corrections enforce persisted cutoffs for interrupted registration and both clocks for capacity reductions.
- Cancellation and physical restoration compare retries with committed audit evidence. The reading and mode must match. Explicit ID lists compare as sets. Digest requests also bind the count, digest and original snapshot token. Incomplete legacy digest records conflict. Matching retries reuse the outcome without duplicate mutation, audit or SSE.

## Migration history

The [migration lock](../software/backend/prisma/migrations/migration_lock.toml) identifies PostgreSQL. Counts below cover application DDL only. Explicit index counts include partial indexes and exclude primary key backing indexes.

| Migration | New tables | New columns | New FKs | New checks | Cumulative checks | New partial unique | New explicit indexes |
|---|---:|---:|---:|---:|---:|---:|---:|
| M1 | 14 | 113 | 26 | 30 | 30 | 3 | 47 |
| M2 | 0 | 0 | 0 | 1 | 31 | 0 | 0 |
| M3 | 1 | 6 | 1 | 3 | 34 | 0 | 3 |
| M4 | 0 | 2 | 0 | 1 | 35 | 0 | 0 |

### M1 [20261210172756_init_database](../software/backend/prisma/migrations/20261210172756_init_database/migration.sql)

The initial migration creates all 11 enums and every dictionary table except `admin_sessions`. It defines all listed fields except the M3 session fields and M4 section additions. It installs the original primary and foreign keys, checks and all non-session indexes. Start with an empty target or a verified matching migration history. Existing objects are not automatically merged.

### M2 [20261210190000_registration_reading_dependencies](../software/backend/prisma/migrations/20261210190000_registration_reading_dependencies/migration.sql)

The registration correction adds only `registration_sessions_reading_dependencies_check`. Before applying it to an existing M1 database, follow the [registration migration preflight](../software/backend/README.md#registration-migration-preflight). Investigate every completion request without a before reading and every after reading without a completion request, including failed rows. Existing violations prevent validation. Skip this table check on an empty database.

### M3 [20261211172301_admin_session_foundation](../software/backend/prisma/migrations/20261211172301_admin_session_foundation/migration.sql)

The additive session migration introduces `session_id`, `admin_id`, `token_hash`, `issued_at`, `expires_at` and `revoked_at` on `admin_sessions`. It adds the session PK, restrictive administrator FK, three checks, unique digest index and administrator/revocation and expiry indexes. Existing accounts require no rewrite. The migration provisions no credentials.

### M4 [20261213090000_section_weight_capacity](../software/backend/prisma/migrations/20261213090000_section_weight_capacity/migration.sql)

The capacity migration adds nullable `max_weight_g` and `weight_evidence_after` to `sections` and the capacity check. Existing sections acquire neither a fabricated hardware limit nor a fabricated cutoff. It introduces no indexes or new relations. Configure physical limits from verified hardware data.

Earlier milestones in the [completion report](PHASE_6_COMPLETION_REPORT.md) record three-migration deployments. The F02 and post-merge results cover the full four-migration sequence. The schema comments describing borrowing states as proposed and transactional resolution as future work predate the implemented services. Earlier hardware proposals do not establish controller tables or JSON foreign keys.

## Operational safety

The [development Compose definition](../software/database/docker-compose.yml) runs PostgreSQL 17 on loopback port 5432 with persistent `postgres_data`. Compose starts the database. [Prisma configuration](../software/backend/prisma.config.js) selects the schema and `DATABASE_URL` for migration management. Verify the intended host, port, database, schema, role and migration status privately before deployment of any migration. Preserve applied SQL and the development volume. Keep secrets out of documentation and logs and encode URL credentials correctly.

The optional [demo seed](../software/backend/prisma/seed.js) requires `SMART_BOOKSHELF_ALLOW_DEV_SEED=1`, rejects production, restricts the target to local `smart_bookshelf` and checks database identity and PostgreSQL 17. Matching fixtures are reused. Conflicting fixture IDs abort the transaction. Clear temporary authorization after use.

The [disposable Compose definition](../software/database/docker-compose.test.yml) uses temporary storage, a dynamic loopback port, separate credentials and a server marker. The [test safeguards](../software/backend/tests/integration/disposable-database.js) check a dedicated `bookshelf_test` role, test database naming, a non-development port, server identity, exclusive test lock and empty application data. The host suite uses `SMART_BOOKSHELF_TEST_DATABASE_URL` with explicit test opt-in. The container seed suite shares the disposable server’s network namespace so its local `smart_bookshelf` target remains isolated from development. Verify both targets independently. Limit cleanup to the disposable project.

The lab bootstrap role has elevated privileges. Deployment needs least-privilege application access, separate migration authority, secure connections, credential rotation, audit protections and tested backup and recovery. Use the linked operational guides for procedures.

## Verification and limitations

The [post-merge record](PHASE_6_COMPLETION_REPORT.md#final-merged-checkpoint) reports **436 passing tests across 33 files** with no failures, skips or cancellations. The 431 host tests and five container seed tests include the 15 focused regressions in the total. All four migrations deployed to clean disposable PostgreSQL 17 databases. The stopped development database’s read-only SHA-256 fingerprint matched before and after. See the [database tests](../software/backend/tests/integration/database.test.js) and [seed tests](../software/backend/tests/integration/seed.test.js) for delegate, constraint, identity and rollback coverage.

Before merge, four recovery previews returned `UNSAFE_READING_EVIDENCE` after interrupted registrations were blocked. The initial focused result was 11 of 15. Four consecutive focused reruns and the complete suite passed. The post-merge focused run passed on its first attempt without recurrence. The underlying cause remains unresolved.

DOC-04 used static inspection only. No database or regression tests were rerun. Dependency advisories remain unverified and the PostgreSQL driver concurrent-query deprecation warning remains outstanding. Simulated controller evidence does not establish real sensor calibration, overload protection, clock synchronization, reboot continuity or GPIO behavior. Continuous processing, React integration and production infrastructure remain outstanding.

## Related documentation

- [Project overview](../README.md)
- [Backend architecture](BACKEND_ARCHITECTURE.md)
- [API contract](API_CONTRACT.md)
- [Backend setup and operations](../software/backend/README.md)
- [Database operational guide](../software/database/README.md)
- [Phase 6 completion report](PHASE_6_COMPLETION_REPORT.md)
