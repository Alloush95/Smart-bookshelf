# Smart Bookshelf

The backend for Phases 1–6 is complete and merged into `main` through PR #7. One Node.js and Express service uses Prisma to access PostgreSQL. The service exposes HTTP REST endpoints for the React frontend and Arduino Nano RP2040 Connect. Hardware must access data through the backend. The backend publishes live updates through Server-Sent Events (SSE).

The backend supports catalog search, physical copy location and LED Locate, weight-based registration, borrowing and returns. Administrators can manage inventory and devices, configure each section’s weight capacity, resolve ambiguous movements and reconcile physical inventory. Available, pending and borrowed copies all reserve their registered weight. Archived copies release their reservation.

The 52 endpoints comprise 47 frontend operations including the SSE stream, four controller operations and `GET /api/health`. The stream carries four public event types. The database has 15 Prisma models, 11 enums and four migrations.

Local post-merge verification passed all 436 tests across 33 files. Controller behavior was tested in simulation. Phase 7 has not started. React integration, physical sensor calibration, LED timing checks and deployment preparation remain pending.

See the [API contract](docs/API_CONTRACT.md) for implemented interfaces and the [Phase 6 completion report](docs/PHASE_6_COMPLETION_REPORT.md) for verification evidence.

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

1. Copy the environment examples to local files, then replace the placeholders using a locally generated password. Use the same database name and credentials in both files. Percent-encode reserved characters in the password component of `DATABASE_URL`. Keep both `.env` files private.

   ```powershell
   Copy-Item software\database\.env.example software\database\.env
   Copy-Item software\backend\.env.example software\backend\.env
   notepad software\database\.env
   notepad software\backend\.env
   ```

2. Follow [software/database/README.md](software/database/README.md) to start and verify PostgreSQL.
3. Follow [software/backend/README.md](software/backend/README.md) to install from the lockfile, apply the checked-in migrations, generate Prisma Client, optionally seed demo data, run database and seed tests on disposable PostgreSQL, and start the backend.

The backend setup guide distinguishes database-enforced integrity from business rules enforced by the application. It also documents safe seed and test commands and troubleshooting. Do not use `prisma migrate reset` or `prisma db push` as setup shortcuts.
