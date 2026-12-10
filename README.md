# Smart Bookshelf

Smart Bookshelf is a React application backed by one Node.js/Express service and one PostgreSQL database. The Arduino Nano RP2040 Connect communicates through the backend; hardware does not connect directly to PostgreSQL.

The Prisma schema contains 14 models and 11 enums. The backend exposes `GET /api/health`, ten public inventory endpoints, and effective device connectivity in section detail. Phase 3 adds public copy Locate and controller-authenticated heartbeat, LED command polling, and command acknowledgement. These APIs use provisional decisions from the [API contract](docs/API_CONTRACT.md). Live LED output, public command progress, and additional LED controls remain proposals.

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

The backend setup guide distinguishes database-enforced integrity from business behavior that still requires implementation. It also documents safe seed and test commands and troubleshooting. Do not use `prisma migrate reset` or `prisma db push` as setup shortcuts.
