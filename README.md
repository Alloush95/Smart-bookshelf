# Smart Bookshelf

Smart Bookshelf helps readers find a physical copy, request a light at its assigned section and record borrowing and returns. Administrators register copies by measured weight, manage inventory and devices, configure section capacity, resolve ambiguous movements and reconcile the shelf. Available, pending and borrowed copies reserve their registered weight. Archived copies release it.

One Node.js and Express backend uses Prisma to persist data in PostgreSQL. React and Arduino Nano RP2040 Connect clients use HTTP REST through the backend. Neither accesses the database directly. Server-Sent Events (SSE) notify the browser to refresh affected REST resources.

## Project status

Backend Phases 1–6 merged into `main` through PR #7. The [post-merge record](docs/PHASE_6_COMPLETION_REPORT.md#final-merged-checkpoint) reports **436 passing tests across 33 files** using disposable PostgreSQL and simulated controllers.

- **52 API operations** include 47 frontend operations (including the stream), four controller operations and `GET /api/health`. The stream publishes four public event types.
- **15 Prisma models, 11 enums and four migrations** define the database.

> **Starting the standard Express backend does not automatically activate continuous weight-queue processing.** A reading receipt confirms storage. Physical borrowing and return trials require an [approved processing arrangement](docs/INTEGRATION_TESTING_GUIDE.md#controlled-processing).

React browser integration, physical Arduino qualification, sensor calibration, LED timing and deployment verification remain pending. Phase 7 has not started.

## Documentation index

For a first local run, start with [Fresh-clone setup](#fresh-clone-setup). For a specific task, use the guide below.

| Area | Document | Audience and purpose |
|---|---|---|
| Getting started | [Backend setup and operations](software/backend/README.md) | Developers and operators installing, configuring or troubleshooting the service |
| Getting started | [Local PostgreSQL](software/database/README.md) | Operators managing the development instance and protecting its volume |
| Architecture and database | [Backend architecture](docs/BACKEND_ARCHITECTURE.md) | Maintainers tracing requests, transactions and processing boundaries |
| Architecture and database | [Database design and ERD](docs/DATABASE_DESIGN.md) | Developers checking relationships, constraints and migration history |
| API and integration | [API contract](docs/API_CONTRACT.md#implemented-route-reference) | All teams checking authoritative requests, responses and retries |
| API and integration | [Frontend integration](docs/FRONTEND_INTEGRATION_GUIDE.md) | React developers implementing sessions, workflows and live refresh |
| API and integration | [Hardware integration](docs/HARDWARE_INTEGRATION_GUIDE.md) | Firmware and bench teams implementing measurement, LED control and recovery |
| Testing and verification | [Integration testing](docs/INTEGRATION_TESTING_GUIDE.md) | Testers reproducing backend checks and planning joint trials |
| Historical evidence | [Phase 6 completion report](docs/PHASE_6_COMPLETION_REPORT.md) | Reviewers tracing recorded runs, corrections and limitations |
| Final technical report | [Backend final report](docs/BACKEND_FINAL_REPORT.md) | Assessors and incoming maintainers reviewing results and remaining responsibilities |
| Original project plans | [V4.2 system design](docs/Smart_Bookshelf_V4_2_System_Design_Project_Plan_Arduino_EN.docx) | Project team reviewing the initial physical concept and proposed stack |
| Original project plans | [Parallel development plan](docs/Smart_Bookshelf_Parallel_Development_Plan_EN%20%281%29.docx) | Project team reviewing the original division of work and milestones |

Use the plans for historical context and the API contract for current interfaces.

## Verified development toolchain

| Component | Version |
|---|---|
| Node.js | 24.24.0 |
| npm | 11.21.3 |
| Docker Engine | 29.8.1 |
| Docker Compose | 5.5.1 |
| PostgreSQL image | 17 |
| Prisma CLI, Prisma Client, PostgreSQL adapter | 7.10.1 |
| `pg` | 8.23.1 |

These are the versions used for the current database implementation. Node dependencies are locked in `software/backend/package-lock.json`.

## Fresh-clone setup

From the repository root, follow the [prerequisites](software/backend/README.md#prerequisites) and [full setup sequence](software/backend/README.md#fresh-clone-setup). The configuration step below is for a fresh clone only. Skip it if local files already exist.

1. Copy the environment examples to local files, then replace the placeholders using a locally generated password. Use the same database name and credentials in both files. Percent-encode reserved characters in the password component of `DATABASE_URL`. Keep both `.env` files private.

   ```powershell
   Copy-Item software\database\.env.example software\database\.env
   Copy-Item software\backend\.env.example software\backend\.env
   notepad software\database\.env
   notepad software\backend\.env
   ```

2. [Start PostgreSQL and check readiness](software/backend/README.md#2-start-postgresql-and-check-readiness). Keep the [development volume](software/database/README.md) intact.
3. [Install locked dependencies, deploy existing migrations and generate Prisma Client](software/backend/README.md#3-install-dependencies-deploy-migrations-and-generate-prisma-client). The [demonstration seed](software/backend/README.md#development-demonstration-seed) is optional.
4. [Start the backend and check health](software/backend/README.md#start-the-backend-and-check-health). Expect HTTP 200 from `GET /api/health`. Check a catalogue read separately for database connectivity.

Never use `prisma migrate reset` or `prisma db push` as setup shortcuts. Run database and seed tests only through the [disposable test setup](software/backend/README.md#database-integration-tests). See [safe troubleshooting](software/backend/README.md#safe-troubleshooting) before retrying a failed step.
