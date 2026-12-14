# Local PostgreSQL development database

This directory configures the project's single local PostgreSQL 17 development database. Docker Compose starts the server and database only; Prisma migrations create application tables, and the separate seed script creates optional demonstration data.

## Requirements and environment

Use Docker Engine with the Docker Compose plugin. The repository has been verified with Docker 29.8.1, Compose 5.5.1, and the `postgres:17` image.

The Compose file reads `POSTGRES_DB`, `POSTGRES_USER`, and `POSTGRES_PASSWORD` from `software/database/.env`. Create the local file from its example at the repository root:

```powershell
Copy-Item software\database\.env.example software\database\.env
Copy-Item software\backend\.env.example software\backend\.env
notepad software\database\.env
notepad software\backend\.env
```

Replace the example password with a locally generated value. Configure the backend `DATABASE_URL` to use the same local database name and credentials, at `127.0.0.1:5432`. If the password contains reserved URL characters, percent-encode the password component in `DATABASE_URL` using `[Uri]::EscapeDataString(...)`. Use the original password in `POSTGRES_PASSWORD`. Keep both `.env` files private; `.gitignore` excludes them. Do not paste connection strings into logs or issue reports.

The role created by `POSTGRES_USER` is the Compose bootstrap superuser. The local backend uses this role for the PoC. The audit writer is append-only at the application layer. The migrations create an actor foreign key and nonblank checks, with no independent prohibition on update, deletion, or truncation. For deployment, separately approve a non-owner runtime role and restrict audit table grants to insertion plus the limited read access needed for the inserted ID and the existing historical-use checks. Keep broader privileges with dedicated database authority.

Safe deletion uses the existing restrictive foreign keys. A bookcase must have no shelves. An eligible shelf is deleted after explicitly deleting its two uncommissioned sections in the same transaction. The parent and section row locks conflict with concurrent foreign-key references. The audit target UUID is polymorphic, so deleting hierarchy rows preserves prior audit history. Preserve historical-use evidence when moving a copy or device association in future work.

## Start and verify PostgreSQL

Open PowerShell at the repository root.

```powershell
Set-Location software\database
docker compose up -d
docker compose ps
docker compose exec postgres sh -c 'pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
```

The port is bound to `127.0.0.1:5432`, not exposed on all network interfaces. The Compose health check also reports whether PostgreSQL is ready.

## Run independent integration tests

The additive [admin session migration](../backend/prisma/migrations/20261211172301_admin_session_foundation/migration.sql) creates `admin_sessions` without rewriting administrator records or provisioning credentials. Its required administrator foreign key restricts deletion. Only unique lowercase 64-character hexadecimal SHA-256 digests are stored. Issuance and expiry are required, expiry is later than issuance, and revocation is nullable or at or after issuance. Revocation after expiry is valid. The digest index serves token lookup, the administrator/revocation index serves per-admin lookup and revocation, and the expiry index serves future maintenance.

Apply all three migrations before running the [administrator operator CLI](../backend/README.md#administrator-operator-commands). It provisions accounts with asynchronous Node.js scrypt hashes and atomically revokes unrevoked sessions during password reset or deactivation. Deactivation preserves the last active administrator. In an installation with no active administrators, an authorized operator can provision a new account with an unused canonical email. Audit attribution for external operators remains outside the existing administrator-actor audit table.

The login API now issues opaque bearer tokens with a 60-minute absolute lifetime and stores only their digests in `admin_sessions`. Administrator profile and logout validate sessions using PostgreSQL time. Logout sets the current session's revocation timestamp and retains the row. Automatic session cleanup is pending.

The separate [test Compose file](docker-compose.test.yml) starts a PostgreSQL 17 cluster on a dynamic loopback port with temporary storage. It uses its own credentials and has no access to the development volume. Follow the [backend test guide](../backend/README.md#database-integration-tests) to apply all three migrations, run the database and seed suites, and stop the test project.

## Stop and troubleshoot

From a PowerShell session at the repository root, stop the local development project.

```powershell
Set-Location software\database
docker compose down
```

`docker compose down` preserves the named `postgres_data` volume. Never add `--volumes` or delete the volume as a troubleshooting step.

- If Compose reports a missing `POSTGRES_*` value, check that `.env` exists in this directory and contains all three values.
- If PostgreSQL is unhealthy, inspect `docker compose ps` and `docker compose logs postgres`.
- If port 5432 is occupied, identify the conflicting local service; do not reset or remove the database volume.
- Changing `POSTGRES_PASSWORD` in `.env` does not change the password of a database user already initialized in the persistent volume. Use the existing local credential or update the database role deliberately; do not delete the volume to make the new placeholder work.
- If a client cannot connect, confirm `DATABASE_URL` uses the same local user, password, database, and port as the Compose configuration. Never include the URL value in troubleshooting output.
