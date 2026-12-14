# Smart Bookshelf backend setup and operations

The backend is JavaScript using Node.js ESM, Express, Prisma, and the PostgreSQL driver adapter. PostgreSQL is the shared source of truth for the React application and hardware-facing backend. Hardware must not connect directly to the database.

## Current implementation status

Phase 6 merged through PR #7. The 52 endpoints cover inventory and copy location, Locate, lending and returns, administrator sessions, audited inventory and device management, physical registration, section capacity, event resolution and reconciliation. Section detail includes effective device connectivity. The [API contract](../../docs/API_CONTRACT.md) distinguishes implemented behavior from proposals.

Controllers use authenticated HTTP REST for heartbeats, weight readings, LED command polling and acknowledgements. The frontend can subscribe to four public SSE event types and refresh state through REST. [Post-merge verification](../../docs/PHASE_6_COMPLETION_REPORT.md#final-merged-checkpoint) passed 436 tests across 33 files using disposable PostgreSQL and simulated controllers. Phase 7 has not started. React integration, controlled queue activation and physical Arduino qualification remain pending.

The 52 endpoints comprise 47 frontend operations (including the SSE stream), four controller operations and the unversioned health check. The [Prisma schema](prisma/schema.prisma) defines 15 models and 11 enums. Four migrations create and constrain the PostgreSQL schema.

## Contents

1. [Prerequisites](#prerequisites) and [fresh-clone setup](#fresh-clone-setup)
2. [Environment configuration](#environment-configuration)
3. [Database safety and shutdown](#database-safety-and-shutdown)
4. [Administrator setup](#administrator-setup) · [Operator commands](#administrator-operator-commands) · [Login](#administrator-login-api) · [Profile and logout](#administrator-profile-and-logout)
5. [Testing](#testing) · [Disposable setup](#database-integration-tests) · [Full regression](#full-regression) · [HTTP harness](#controlled-http-integration-harness) · [Cleanup](#test-cleanup)
6. [Integration preparation](#integration-preparation) · [Simulator](#interactive-hardware-simulator) · [SSE](#subscribe-to-simulator-notifications)
7. [Safe troubleshooting](#safe-troubleshooting)
8. [Controller reference](#controller-reference) · [Heartbeat](#device-heartbeat) · [Readings](#weight-reading-ingestion) · [Locate](#public-locate) · [Polling](#device-command-polling) · [Acknowledgement](#device-command-acknowledgement)
9. [Public inventory and borrowing](#public-book-catalog) · [Pending](#pending-borrowings) · [History](#borrowing-history) · [Confirmation](#borrower-name-confirmation)
10. [Models](#model-responsibilities) · [Database constraints](#postgresql-enforced-constraints) · [Administrative operations](#administrative-operations) · [Registration](#physical-book-registration) · [Reconciliation](#section-reconciliation) · [Audit logging](#administrative-audit-logging)
11. [Weight processing](#measured-weight-and-verified-baseline) · [Matching](#internal-individual-and-combination-matching) · [Removal](#internal-atomic-removal-resolution) · [Return](#internal-atomic-return-resolution) · [Queue](#internal-ordered-queue-processing)

## Prerequisites

Requirements used to verify this repository: Node.js 24.24.0 with npm 11.21.3; Docker Engine 29.8.1 with Compose 5.5.1; PostgreSQL 17; Prisma CLI, Prisma Client, and `@prisma/adapter-pg` 7.10.1; `pg` 8.23.1. Node dependencies are locked in `package-lock.json`; no global Prisma installation is needed.

These are the [verified development versions](../../README.md#verified-development-toolchain), not a minimum-version policy. Use the verified toolchain to reproduce the project. Run commands from the [repository root](../../README.md) unless a section specifies another directory. The disposable database guard specifically checks for PostgreSQL 17. Start Docker with Linux containers available. Use PowerShell 7 on Windows for the examples, including the modern .NET cryptography APIs. Commands use Windows `.cmd` launchers.

## Fresh-clone setup

Start each numbered step in a fresh PowerShell window at the repository root (the directory containing `software` and `docs`) unless stated otherwise. Stop at the first failed command. Use separate shells for development, tests and the simulator so a temporary database URL cannot redirect a later command.

### 1. Prepare local configuration

For a new checkout only, copy the templates without overwriting existing files.

```powershell
if (-not (Test-Path software\database\.env)) {
    Copy-Item software\database\.env.example software\database\.env
}
if (-not (Test-Path software\backend\.env)) {
    Copy-Item software\backend\.env.example software\backend\.env
}
notepad software\database\.env
notepad software\backend\.env
```

Replace both password placeholders with the same locally generated secret. Use the raw password in the Compose configuration and percent-encode the password component in the backend URL. Match the database and user in both files. Keep both files private. See [environment configuration](#environment-configuration) and the [database guide](../database/README.md).

### 2. Start PostgreSQL and check readiness

```powershell
Set-Location software\database
docker compose up -d
docker compose ps
docker compose exec postgres sh -c 'pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
```

Wait for `healthy` and an accepting-connections response. This checks PostgreSQL availability. The next step checks the configured application connection and schema.

### 3. Install dependencies, deploy migrations and generate Prisma Client

Check the target privately before running Prisma. For an existing database with the initial schema and a pending registration correction, first follow the [registration migration preflight](#registration-migration-preflight). Skip that SQL on a new empty database.

```powershell
Set-Location software\backend
npm.cmd ci
npx.cmd prisma validate
npx.cmd prisma migrate deploy
npx.cmd prisma generate
```

`migrate deploy` applies pending checked-in migrations. On an existing development database, review the registration correction before deploying it. The generated client is written to `src/generated/prisma/` and is ignored by Git. Run `prisma generate` after changing the schema.

From the same backend directory, run `npx.cmd prisma migrate status` to confirm all four migrations are applied. The backend uses [prisma.config.js](prisma.config.js) and the generated client. Continue to step 5 if you do not need sample records.

### Development demonstration seed

**Step 4 is optional.** Skip it for an empty inventory.

Run this block from the repository root in a fresh PowerShell session with the local backend environment configured.

The seed creates a deterministic set of 15 illustrative records. It refuses production and non-local targets, creates missing fixtures transactionally, and stops if existing fixture IDs contain different data. It does not create admins, readings, weight events or event-copy links, borrowings, registration sessions, commands, or audit records; it does not verify baselines.

```powershell
Set-Location software\backend
$env:SMART_BOOKSHELF_ALLOW_DEV_SEED = '1'
npm.cmd run db:seed
Remove-Item Env:SMART_BOOKSHELF_ALLOW_DEV_SEED
```

Repeat execution reuses matching fixtures without overwriting their states. To clear the opt-in after an error, run `Remove-Item Env:SMART_BOOKSHELF_ALLOW_DEV_SEED` in the same PowerShell session.

### Start the backend and check health

**Step 5.** Start the server after Prisma Client generation.

Open PowerShell at the repository root.

```powershell
Set-Location software\backend
npm.cmd start
```

In another PowerShell window:

```powershell
Invoke-RestMethod http://127.0.0.1:3000/api/health
```

`GET /api/health` reports process liveness. It does not check database readiness.

Expect HTTP 200 and this JSON at the default port (PowerShell displays the parsed object).

```json
{"status":"ok","message":"Backend is running"}
```

The local API base URL is `http://127.0.0.1:3000/api/v1`. The health route is outside that prefix. To check a database-backed read, run `Invoke-RestMethod http://127.0.0.1:3000/api/v1/books` in the second window. An empty inventory is valid. Substitute your configured port in both URLs. For development with file watching, use `npm.cmd run dev` from `software/backend` instead of starting a second server.

On SIGINT or SIGTERM, the server stops accepting connections, allows up to five seconds for HTTP requests to finish, then closes any remaining HTTP connections and disconnects Prisma. Shutdown has a ten-second overall deadline. Server-side HTTP errors emit a diagnostic with the error code and the same request ID returned to the caller.

## Environment configuration

Compose reads [its template values](../database/.env.example) from `software/database/.env`. The server and Prisma load `software/backend/.env` when run from the backend directory. See the [backend template](.env.example). Existing process variables can override file values. Never put secrets in commits, screenshots, issue reports or shared terminal transcripts.

### Development and PostgreSQL

| Variable | Required or default | Format and behavior |
|---|---|---|
| `POSTGRES_DB` | Required by development Compose | Database name. The template uses `smart_bookshelf`, required by the optional seed. Compose rejects a missing or empty value. |
| `POSTGRES_USER` | Required by development Compose | Bootstrap role name, `smart_bookshelf_user` in the template. Missing or empty stops Compose. This local role is privileged. |
| `POSTGRES_PASSWORD` | Required by development Compose | Private raw password. Compose rejects missing or empty values. Changing the file does not rotate an initialized role. |
| `DATABASE_URL` | Required for Prisma and database access | Private PostgreSQL URL with matching user, encoded password, host, port and database. The example uses `127.0.0.1:5432` and `?schema=public`. Missing configuration prevents client initialization. A wrong target can fail connection or select another database. |
| `PORT` | Optional, `3000` | Use a free TCP port from 1 to 65535. The server uses `Number(process.env.PORT) \|\| 3000`, so zero and nonnumeric input fall back. Invalid numeric ports or conflicts can prevent startup. |
| `NODE_ENV` | Optional, no project default | The development seed, guarded integration tests and simulator reject `production`. Keep them isolated from production credentials. |
| `SMART_BOOKSHELF_ALLOW_DEV_SEED` | Seed only, disabled by default | Exactly `1` for the local seed. Other values refuse the write. Clear it immediately afterward. |

### Operator and controller settings

| Variable | Required or default | Format and behavior |
|---|---|---|
| `SMART_BOOKSHELF_ADMIN_DATABASE_URL` | Required only by the operator CLI | Private `postgresql://` URL supplied to the process. Missing or invalid targets are rejected. Omit the template’s `?schema=public` here. See [allowed URL options](#administrator-operator-commands). |
| `SMART_BOOKSHELF_DEVICE_CONTROLLERS` | Required for controller access | Private nonempty JSON array of objects containing only a unique 64-hex `tokenDigest` and nonempty `deviceIds` UUID array. Missing or invalid configuration disables controller authentication (503). [Provision and restart](#device-heartbeat). |
| `SMART_BOOKSHELF_LOCATE_LEASE_DEVICE_IDS` | Optional, legacy LED profile by default | JSON array of distinct provisioned LED UUIDs. Missing, malformed, empty, duplicate or unprovisioned entries leave the legacy profile active. Enable only after [firmware qualification](#automatic-locate-led-lifecycle). |

### Weight settings

Use plain decimal strings in grams with up to nine whole digits and three fractional digits. Do not use exponents, signs or leading zeroes on multi-digit integers. Defaults apply when unset. These settings are provisional lab values, not physical ratings.

| Optional variable | Default | Scope and invalid input |
|---|---|---|
| `SMART_BOOKSHELF_WEIGHT_CAPACITY_GRAMS` | `20000` | Positive fallback for sections without an explicit capacity. An invalid fallback leaves those sections without usable capacity and prevents new ingestion there. |
| `SMART_BOOKSHELF_WEIGHT_NOISE_GRAMS` | `5` | Nonnegative threshold for meaningful change. Invalid input blocks classification and verification that depend on this policy. |
| `SMART_BOOKSHELF_WEIGHT_MATCH_GRAMS` | `5` | Nonnegative copy matching tolerance. Invalid input blocks matching. |

### Disposable tests and simulator

Set these only in temporary test shells. The examples below generate credentials and derive the port from Compose. Never reuse development credentials.

| Variable | Required or default | Format and behavior |
|---|---|---|
| `SMART_BOOKSHELF_TEST_PASSWORD` | Required by test Compose | Fresh nonempty random password. Missing or empty values prevent startup. Keep it private for the lifetime of that Compose project. |
| `SMART_BOOKSHELF_DB_TEST` | Required for guarded suites | Exactly `1`. Missing or different values disable database tests. Test Compose supplies it to the seed container. |
| `SMART_BOOKSHELF_TEST_DATABASE_URL` | Required for host database tests | Private disposable URL as specified below. The guard rejects missing or unsafe targets. |
| `SMART_BOOKSHELF_SIMULATOR` | Required for simulator | Exactly `1` or startup is refused. |
| `SMART_BOOKSHELF_SIM_DATABASE_URL` | Required for simulator | Private disposable URL for the dedicated simulator database. Missing or unsafe targets are refused without falling back to development. |
| `SMART_BOOKSHELF_SIM_PORT` | Optional, `3000` | Integer from 0 to 65535. Zero selects an ephemeral port. Invalid values stop startup. Use the printed loopback address. |

Both disposable host URLs use `postgresql://`, role `bookshelf_test`, host `127.0.0.1`, an explicit port other than 5432, and database `smart_bookshelf_test` or that name followed by an underscore and an alphanumeric or underscore suffix. No query options are allowed. The seed container uses a separate database inside the disposable network.

## Database safety and shutdown

Development Compose publishes PostgreSQL on loopback port 5432 and keeps data in the named `postgres_data` volume. The [test Compose project](../database/docker-compose.test.yml) uses temporary storage and a dynamic loopback port. Never point a test, simulator or fixture cleanup at development. The optional demonstration seed accepts only the local `127.0.0.1:5432/smart_bookshelf` target.

Stop the server with Ctrl+C and allow shutdown to finish. To stop development PostgreSQL from the repository root in a fresh PowerShell window, run:

```powershell
Set-Location software\database
docker compose down
```

This preserves the named volume. Never add `--volumes` or delete the development volume. Keep applied migrations intact. If a migration fails, retain the error without credentials and review [safe troubleshooting](#safe-troubleshooting) before proceeding.

## Administrator setup

Administrator login uses individual email/password credentials, opaque bearer tokens, and a 60-minute absolute lifetime. The operator commands below manage administrator accounts. The profile and logout routes use administrator session validation. Automatic session cleanup remains future work. Reader and device access are unchanged.

Use the operator CLI for the first account. It connects directly to the approved database and needs no running HTTP server. Administrator login issues a session token for protected HTTP operations. A physical controller uses its own separately provisioned credential. Neither token substitutes for the other. See [administrative audit logging](#administrative-audit-logging) for attribution.

### Administrator operator commands

Apply all four checked-in migrations to the selected database and generate Prisma Client. From `software/backend` in Windows PowerShell, obtain the approved PostgreSQL connection URL from your private configuration or secret manager. The following prompt keeps its value out of PowerShell history and masks it on input. Run the command appropriate to the operation, and clear the process environment value when finished.

```powershell
$adminTarget = Read-Host 'Approved PostgreSQL connection URL' -AsSecureString
$env:SMART_BOOKSHELF_ADMIN_DATABASE_URL = [System.Net.NetworkCredential]::new('', $adminTarget).Password
try {
    node scripts/admin.js create
    # Other operations
    # node scripts/admin.js reset-password
    # node scripts/admin.js deactivate
} finally {
    Remove-Item Env:SMART_BOOKSHELF_ADMIN_DATABASE_URL
    $adminTarget.Dispose()
}
```

The target must explicitly supply the network host, database name, user and password. A missing port means PostgreSQL port 5432. The CLI accepts `sslmode=require` or `sslmode=verify-full` as its sole URL option. The CLI uses only `SMART_BOOKSHELF_ADMIN_DATABASE_URL` to select the target. It displays the host, port, and database and requires typing the operation name to confirm the write. It checks the connected database name before making a change. Create and reset use two hidden interactive password prompts. Noninteractive input and extra command-line arguments are rejected. Ctrl+C cancels during prompts. Exit codes are `0` for success, `1` for an operational error, `2` for invalid invocation or password mismatch, and `130` for cancellation before mutation. Keep the connection URL in the trusted operator environment only.

Use long, unique passphrases or passwords stored in a password manager. Creation allows 15–128 Unicode code points and up to 512 UTF-8 bytes, with no composition rules, trimming, or normalization. Malformed Unicode, control characters, bidi controls, and line/paragraph separators are rejected. Verification uses the original representation and the same safe bounds. Breached-password screening is pending. Administrator emails are trimmed and lowercased, with ASCII dot-atom local parts and dotted DNS-style domains, up to 254 characters overall and 64 for the local part. Provider-specific transformations are avoided. An existing noncanonical variant that matches the requested email needs operator review. The CLI does not rewrite it.

The only accepted stored format is `scrypt$1$131072$8$1$<32 lowercase hex salt characters>$<128 lowercase hex key characters>`. Native asynchronous scrypt uses `N=131072`, `r=8`, `p=1`, a fresh random 16-byte salt, a 64-byte key, and `maxmem=256 MiB`. The two-derivation process limit rejects excess work immediately. Future profiles can be added as explicit versions with their own validated parameters and resource limits. Automatic rehashing is pending. [OWASP password storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#scrypt), [Node.js scrypt](https://nodejs.org/docs/latest-v24.x/api/crypto.html#cryptoscryptpassword-salt-keylen-options-callback)

Create adds an active administrator without replacing an existing account. Reset hashes before locking the target `Admin` row, then replaces its hash and revokes all its unrevoked sessions, including expired ones, in one transaction. Deactivation first takes the transaction advisory lock `(170024, 6)`, then the target row lock, checks the active-administrator count, marks the account inactive, and revokes its sessions. Existing revocation timestamps and historical references are preserved. Future-issued sessions cause a rollback so operators can review the database clock and session data. Reset preserves inactive status. If no active administrators exist, an authorized database operator can use `create` with a new, unused canonical email. Reactivation is pending.

Operator commands leave the existing `AuditLog` untouched because it requires a verified administrator actor. See the [audit logging attribution policy](#administrative-audit-logging) for operator actions and authentication outcomes.

### Administrator login API

An authorized operator must first provision the account with `node scripts/admin.js create`. Then send this placeholder request through an authorized HTTPS client in a deployed environment.

```http
POST /api/v1/admin/auth/login
Content-Type: application/json

{"email":"admin@example.test","password":"<administrator-password>"}
```

Login accepts at most 4,096 bytes of uncompressed UTF-8 JSON, only those two string fields, and no query parameters. It uses normalized email and exact password input under the verification bounds. Responses, including parser errors, have `Cache-Control: no-store`. Invalid credentials return a generic `401 INVALID_CREDENTIALS`. Dummy scrypt covers missing, inactive, malformed, or ambiguous credentials without a second derivation. A saturated two-operation scrypt limit returns `503 AUTHENTICATION_BUSY` with `Retry-After: 1`. Use the shared API envelope for other errors. Avoid logging credentials, tokens, or request bodies.

The provisional rolling limit is five admitted attempts per normalized email and 30 per socket IP in 15 minutes. Each map holds at most 4,096 keys and rejects new keys at capacity until expired entries can be reclaimed. Successful attempts count. Blocked requests receive `429 LOGIN_RATE_LIMITED` and a positive `Retry-After` without doing password work. The limiter ignores forwarding headers, resets at restart, and shares the IP allowance across users behind NAT or a proxy. Account throttling can be intentionally triggered by someone who knows the email. Before deploying behind a reverse proxy or running multiple processes, approve trusted-source and shared-rate-limit controls.

A successful `200` returns the opaque token once, its persisted UTC expiry, `expiresIn: 3600`, and the active administrator profile. The 43-character base64url token encodes 32 random bytes. The session table stores the SHA-256 digest only. The PostgreSQL clock sets issuance and the 60-minute absolute expiry. Login leaves independent sessions alone. It verifies the password outside the transaction, acquires the same `Admin` row lock used by reset and deactivation, then rechecks the verified hash, canonical identity, and activity before committing the new session. A later reset or deactivation may revoke the session before the token can be used.

### Administrator profile and logout

Send the token in exactly one `Authorization` header. The Bearer scheme is case-insensitive. The token is the original unpadded canonical base64url string from login. Administrator tokens and device credentials are separate.

```http
GET /api/v1/admin/me
Authorization: Bearer <accessToken>
```

```http
POST /api/v1/admin/auth/logout
Authorization: Bearer <accessToken>
```

Both require an empty body and no query parameters. Profile returns `200` with `adminId`, `email`, and `isActive`. Implicit `HEAD` uses the same read-only authentication and sends no payload. Logout returns `204` after revoking the current session and preserves independent sessions, issuance, and expiry. All responses use `Cache-Control: no-store`. Missing or invalid authentication returns the generic `401 ADMIN_AUTH_REQUIRED` with `WWW-Authenticate: Bearer`. Temporary contention returns `503 SERVICE_UNAVAILABLE`.

The middleware checks an active canonical administrator, null revocation, and PostgreSQL time in `[issuedAt, expiresAt)` on each request. It does not cache, slide, or clean up sessions. Logout reauthorizes inside the write transaction after acquiring the administrator row lock. A concurrent logout, password reset, deactivation, or expiry can make that recheck fail with `401`. This preserves an earlier revocation timestamp. Future writes must reuse that transactional authorization before taking any weight-resolution or inventory locks and keep it through commit.

Discard the local token on logout or rejected authentication and return to login. A failed or uncertain network logout does not establish server-side revocation. Use HTTPS for deployed administrator access. The simulator's existing borrowing preflight policy remains unchanged and does not grant browser access to the administrator routes. It does not provision administrator accounts. Browser authentication is unverified, and authentication-event auditing is pending. [Profile and logout contract](../../docs/API_CONTRACT.md#administrator-profile-and-logout)

## Testing

The [recorded post-merge run](../../docs/PHASE_6_COMPLETION_REPORT.md#final-merged-checkpoint) passed 436 tests across 33 files (431 host tests and five seed tests). The 15 focused cases are included. Before the merge, four recovery previews intermittently returned `UNSAFE_READING_EVIDENCE`. The cause remains unresolved and the failures did not recur post-merge. Keep the original output if a rerun is needed. The PostgreSQL driver concurrent-query deprecation warning remains and dependency advisories are unverified.

### Database integration tests

Run the API, database, and seed suites against the disposable PostgreSQL 17 project below. All three require the `bookshelf_test` account and the server-side disposable marker set by test Compose. Each holds a database-scoped advisory lock until cleanup finishes. The API and database suites also require an explicit loopback port other than 5432, verify all four migrations, and require empty application tables. The API suite starts Express on a temporary port and compares application rows before and after the test requests. The database suite rolls back ordinary test writes and removes explicitly owned concurrency fixtures. Its disconnect smoke test verifies that Prisma's disconnect call resolves. The seed suite runs in a Node container sharing the disposable server's network namespace, where its loopback address and database name satisfy the seed script's guard.

Use a fresh shell with no development `DATABASE_URL` override. The block below prepares both disposable databases, runs the API and database smoke suites and runs the container seed suite. Keep this shell open for further checks. The host tests select their target through the guarded test URL. The temporary database URL override is restored in `finally`.

From the repository root in a fresh PowerShell session, with backend dependencies installed and Prisma Client generated, run the following. Choose a different Compose project name if several disposable clusters are needed.

```powershell
$env:SMART_BOOKSHELF_TEST_PASSWORD = [guid]::NewGuid().ToString('N')
$composeTest = @('compose', '-p', 'smart-bookshelf-db-tests', '-f', 'software/database/docker-compose.test.yml')

docker @composeTest up -d --wait postgres
if ($LASTEXITCODE -ne 0) { throw 'Disposable PostgreSQL did not start.' }

$binding = docker @composeTest port postgres 5432
if ($LASTEXITCODE -ne 0 -or $binding -notmatch '^127\.0\.0\.1:([0-9]+)$') {
    throw 'Could not verify the disposable PostgreSQL port.'
}
$testPort = $Matches[1]
if ($testPort -eq '5432') { throw 'Expected a separate PostgreSQL port.' }

docker @composeTest exec -T postgres createdb -U bookshelf_test smart_bookshelf_test
if ($LASTEXITCODE -ne 0) { throw 'Could not create the isolated test database.' }

$encodedPassword = [Uri]::EscapeDataString($env:SMART_BOOKSHELF_TEST_PASSWORD)
$testBaseUrl = "postgresql://bookshelf_test:${encodedPassword}@127.0.0.1:${testPort}"
$env:SMART_BOOKSHELF_TEST_DATABASE_URL = "$testBaseUrl/smart_bookshelf_test"
$env:SMART_BOOKSHELF_DB_TEST = '1'
$previousDatabaseUrl = $env:DATABASE_URL
Push-Location software\backend
try {
    foreach ($testDatabaseName in 'smart_bookshelf_test', 'smart_bookshelf') {
        $env:DATABASE_URL = "$testBaseUrl/$testDatabaseName"
        npx.cmd prisma migrate deploy
        if ($LASTEXITCODE -ne 0) { throw 'Disposable database migration failed.' }
    }
    $env:DATABASE_URL = $env:SMART_BOOKSHELF_TEST_DATABASE_URL
    npm.cmd run test:api
    if ($LASTEXITCODE -ne 0) { throw 'API integration tests failed.' }
    npm.cmd run test:db
    if ($LASTEXITCODE -ne 0) { throw 'Database integration tests failed.' }
} finally {
    $env:DATABASE_URL = $previousDatabaseUrl
    Pop-Location
}

docker @composeTest run --rm seed-tests
if ($LASTEXITCODE -ne 0) { throw 'Seed integration tests failed.' }
```

To repeat the suites while this disposable server is running, run `npm.cmd run test:api` and `npm.cmd run test:db` sequentially from `software/backend`, followed by `docker @composeTest run --rm seed-tests` from the repository root in the same session. Run only one suite at a time per database. The seed tests verify refusal, 15 correctly linked fixtures, idempotency, preservation of a modified fixture, and rollback on a late conflict.

### Full regression

From the repository root in that same shell, run the 32 host files serially. The seed file must run separately using the Compose command in the setup block. Count the five seed tests once. The API and database smoke suites also overlap the full run.

```powershell
if ($env:SMART_BOOKSHELF_DB_TEST -ne '1' -or -not $env:SMART_BOOKSHELF_TEST_DATABASE_URL) {
    throw 'Complete disposable database setup first.'
}
$previousDatabaseUrl = $env:DATABASE_URL
Push-Location software\backend
try {
    $env:DATABASE_URL = $env:SMART_BOOKSHELF_TEST_DATABASE_URL
    $files = (Get-ChildItem tests -Recurse -Filter *.test.js -Exclude seed.test.js).FullName
    node --test --test-concurrency=1 @files
    if ($LASTEXITCODE -ne 0) { throw 'Host regression failed.' }
} finally {
    $env:DATABASE_URL = $previousDatabaseUrl
    Pop-Location
}
```

### Individual suites

For the final focused cases, run `node --test --test-concurrency=1 --test-name-pattern='Final audit' tests/integration/admin-device.test.js` from `software/backend` in the configured test shell. Use this same directory for the commands below.

Run the standalone audit regressions from `software/backend` with `node --test tests/integration/audit.test.js`. They cover the JSON error responses, health liveness, and rejected test database configurations.

Run the administrative audit transaction regressions with `node --test --test-concurrency=1 tests/integration/admin-audit.test.js` after configuring the verified disposable PostgreSQL instance above. They exercise a test-only write, audit validation, rollback, and session revocation.

Run the heartbeat integration suite in the same disposable setup with `node --test tests/integration/device.test.js`, serially with the inventory and database suites. It creates its own logical devices and credentials and protects the target with the same database guard.

Run `node --test tests/integration/locate.test.js` in the same disposable setup, serially with the other write suites. It verifies the persisted command, concurrent deduplication, redacted errors, and unchanged inventory and device records.

Run `node --test tests/integration/polling.test.js` serially in the same disposable setup. It verifies polling and the simulated heartbeat → Locate → polling → acknowledgement workflow, including retries, concurrency and exact deadline boundaries. The simulator tests HTTP and PostgreSQL behavior without physical hardware.

Run `node --test tests/integration/section-status.test.js` in the same disposable setup to verify the effective-status boundary, reconnection, public response shape, and read-only behavior.

Run `node --test tests/integration/weight-reading.test.js` serially in the same disposable setup to verify ingestion, retries, sequence continuity, review handling, rollback, and baseline protection.

Run `node --test tests/integration/weight-detection.test.js` serially in the same setup to verify baseline and ordering gates, exact noise boundaries, registration compatibility, and unchanged application rows after classification.

Run `node --test tests/unit/weight-matching.test.js` for direct search tests and exhaustive reference comparisons. Run `node --test tests/integration/weight-matching.test.js` serially in the disposable PostgreSQL setup for actual copy and loan eligibility, cross-section candidates, and unchanged records.

Run `node --test tests/integration/weight-resolution.test.js` in the same disposable setup for atomic removal, consistent inventory reads, concurrent retries, and forced late-stage rollback.

Run `node --test tests/integration/weight-return.test.js` serially in the same setup for confirmed, unconfirmed, mixed returns, wrong-section protection, historical retries, cross-section contention, and rollback.

Run `node --test tests/integration/unresolved-weight-event.test.js` serially in the same setup for unresolved status mapping, evidence preservation, queue blocking, retries, and rollback.

Run `node --test tests/integration/weight-queue.test.js` serially in the same disposable setup for ordered lifecycle, drift, replay, foreign evidence, ingestion contention, and rollback.

### Controlled HTTP integration harness

After starting the disposable PostgreSQL instance and applying its migrations using the [test setup](#database-integration-tests), run this from `software/backend` in the same PowerShell session:

```powershell
node --test --test-reporter=tap --test-concurrency=1 tests/integration/weight-http-harness.test.js
```

The harness creates one shelf with two sections. Only one section has a sensor and physical copies. The other remains empty and uninstrumented. The harness creates the verified baseline through fixture data and runs the actual Express app as a child process on an ephemeral loopback port. It explicitly invokes the existing queue and checks PostgreSQL records and inventory HTTP responses. The fixture starts at 1,400 g and submits sequences 41–43 at 1,050 g, 600 g and 950 g. The expected result is three resolved events, an open borrowing for the 450 g copy, a returned-unconfirmed borrowing for the 350 g copy, the 600 g copy still available and a verified 950 g baseline.

Send an authorized sensor request to `POST /api/v1/devices/{deviceId}/readings` with `Authorization: Bearer <controller-token>` and JSON fields `readingId`, `deviceId`, `sectionId`, `sensorId`, `weightGrams`, `stable`, `sequence` and `measuredAt`. Keep the original payload until a `201` or replay `200` arrives. After a timeout, resend the same message ID, sequence, UTC timestamp and measurement. Recover missing sequences in order. A successful `queued` receipt acknowledges database persistence. The harness discards an acknowledgement body, replays the original serialized payload after a backend restart, and checks that an injected processing failure still leaves the accepted reading recoverable. TAP diagnostics show request and receipt examples without the bearer token.

For the physical bench test, isolate one section, calibrate the load cell, provision the logical sensor, and verify stable readings against known masses before attempting the same lifecycle. Test lost acknowledgements, network interruption, and power loss with the real Arduino journal and sequence counter. Confirm stability and sampling, clock and delivery limits, and stream recovery rules with the hardware team. The harness leaves live triggering disabled. A multi-sensor progress protocol remains provisional and requires team approval.

### Test cleanup

When finished, return to the repository root in the test shell. This cleanup stops the disposable project and its temporary storage. Keep the development Compose project and its volume separate. Check the project name in `$composeTest` before cleanup, especially after an interrupted run.

```powershell
docker @composeTest down
if ($LASTEXITCODE -ne 0) { throw 'Check the disposable project before closing the shell.' }
Remove-Item Env:SMART_BOOKSHELF_TEST_DATABASE_URL, Env:SMART_BOOKSHELF_DB_TEST, Env:SMART_BOOKSHELF_TEST_PASSWORD -ErrorAction SilentlyContinue
```

Close the test shell to discard any remaining local variables containing credentials. The simulator has its own setup and cleanup below.

## Integration preparation

- **Frontend.** Use the [API contract](../../docs/API_CONTRACT.md) for request fields and errors. Start with the [public catalog](#public-book-catalog). Subscribe to `GET /api/v1/events` for `borrowing.pending`, `borrowing.confirmed`, `copy.returned` and `weight-event.resolution-required`. Refresh through REST on initial connection, reconnect and successful writes. The stream has no replay. The simulator’s Vite origin policy does not configure the ordinary backend.
- **Controllers.** Configure section capacity before assigning a sensor. Register logical sensor and LED UUIDs separately and authorize them under the physical controller’s token digest. Send [heartbeats](#device-heartbeat) per device, submit [weight readings](#weight-reading-ingestion) in order, and [poll](#device-command-polling) and [acknowledge](#device-command-acknowledgement) LED commands. A queued reading confirms persistence. Business resolution uses the [controlled queue](#internal-ordered-queue-processing).
- **Network.** The ordinary server listens without an explicit host. Keep it on a trusted network. A physical controller needs a reachable backend host and port. Never expose PostgreSQL to the controller. Physical connectivity, calibration, overload protection, reboot persistence and LED timing still require qualification.
- **Simulation.** Stop the ordinary backend or choose a separate simulator port. Use a fresh shell and a separate disposable project. The simulator exercises HTTP and database behavior without an Arduino.

### Interactive hardware simulator

Run this in PowerShell from the repository root with the backend dependencies already available. It starts a dedicated temporary PostgreSQL 17 project and applies all four migrations only to its simulator database.

```powershell
$env:SMART_BOOKSHELF_TEST_PASSWORD = [guid]::NewGuid().ToString('N')
$simCompose = @('compose', '-p', 'smart-bookshelf-simulator', '-f', 'software/database/docker-compose.test.yml')
docker @simCompose up -d --wait postgres
if ($LASTEXITCODE -ne 0) { throw 'Disposable simulator database did not start.' }
$binding = docker @simCompose port postgres 5432
if ($LASTEXITCODE -ne 0 -or $binding -notmatch '^127\.0\.0\.1:([0-9]+)$' -or $Matches[1] -eq '5432') {
    throw 'Expected a separate PostgreSQL loopback port.'
}
$simDbPort = $Matches[1]
docker @simCompose exec -T postgres createdb -U bookshelf_test smart_bookshelf_test_simulator
if ($LASTEXITCODE -ne 0) { throw 'Could not create the simulator database.' }
$env:SMART_BOOKSHELF_SIM_DATABASE_URL = "postgresql://bookshelf_test:$($env:SMART_BOOKSHELF_TEST_PASSWORD)@127.0.0.1:$simDbPort/smart_bookshelf_test_simulator"
$env:SMART_BOOKSHELF_SIMULATOR = '1'
$env:SMART_BOOKSHELF_SIM_PORT = '3000'
$previousDatabaseUrl = $env:DATABASE_URL
Push-Location software/backend
try {
    $env:DATABASE_URL = $env:SMART_BOOKSHELF_SIM_DATABASE_URL
    & .\node_modules\.bin\prisma.cmd migrate deploy
    if ($LASTEXITCODE -ne 0) { throw 'Simulator migration failed.' }
    node scripts/hardware-simulator.js
} finally {
    $env:DATABASE_URL = $previousDatabaseUrl
    Pop-Location
}
```

In the simulator terminal, enter `status`, `remove A`, `remove B`, `return A`, and `status` to reproduce the 950 g baseline with one open borrowing. Use `remove A B` or `return A B` when both copies can make the requested movement. `weight 950` sets the sensor total independently of which books are virtually present. It establishes an offset that carries forward when books move. Set `weight` to the sum of virtually present copies to clear that offset. Terminal output separates physical simulation, accepted sensor observations, and database-inferred copy status. Only the documented sensor payload reaches the backend.

`retry` resends exactly the pending payload after an uncertain delivery. Until a valid receipt arrives, the simulator holds the sequence and the proposed physical change. A validation rejection leaves the prior state unchanged. `process` attempts queued processing again without another reading. Unresolved events still block subsequent processing. The simulated controller holds its pending request in memory for the session. The hardware team still needs to validate persistent counters and journal recovery on Arduino.

For frontend development, use the base URL printed at startup, ordinarily `http://127.0.0.1:3000/api/v1`. The current React shell has no API client or base URL setting. Browser requests from `http://localhost:5173` and `http://127.0.0.1:5173` can read inventory and borrowing resources. The simulator handles browser `OPTIONS` preflights for the confirmation and selection JSON `POST` routes with `Content-Type`. Other origins, preflight methods, and headers are denied. Preflight handling leaves the database untouched. The ordinary backend and device authentication are unchanged.

Use two terminals for a complete confirmed borrowing. In the simulator terminal, start from the default fixture and enter:

```text
status
remove A
```

In the second PowerShell terminal, use the reported API base and the pending loan ID:

```powershell
$api = 'http://127.0.0.1:3000/api/v1'
$pending = Invoke-RestMethod "$api/borrowings/pending"
$loan = $pending.items | Where-Object type -eq 'borrowing' | Select-Object -First 1
$nameBody = @{ borrowerName = 'Alex Fixture' } | ConvertTo-Json
Invoke-RestMethod "$api/borrowings/$($loan.borrowingId)/confirm" -Method Post -ContentType 'application/json' -Body $nameBody
Invoke-RestMethod "$api/borrowings/$($loan.borrowingId)"
Invoke-RestMethod "$api/copies/$($loan.copyId)"
```

The detail and copy now show `borrowed`. In the simulator terminal enter `return A` and `status`. The copy is available and the verified baseline returns to 1,400 g. In the PowerShell terminal:

```powershell
Invoke-RestMethod "$api/borrowings/history?copyId=$($loan.copyId)"
Invoke-RestMethod "$api/borrowings/pending"
Invoke-RestMethod "$api/copies/$($loan.copyId)"
```

To exercise an ambiguous removal, start a separate disposable simulator session with `$env:SMART_BOOKSHELF_WEIGHT_MATCH_GRAMS = '100'` and enter `remove B`. The controlled tolerance makes A and B offered alternatives. Fetch `/borrowings/pending`, display the stored choices, and submit one full set of IDs matching the simulated movement:

```powershell
$event = (Invoke-RestMethod "$api/borrowings/pending").items | Where-Object type -eq 'weight_event' | Select-Object -First 1
$event.candidateCombinations | ConvertTo-Json -Depth 4
# From the displayed choices, copy the UUID for Book B.
$chosenCopyId = Read-Host 'Book B copy UUID'
$selectionBody = @{ copyIds = @($chosenCopyId) } | ConvertTo-Json
Invoke-RestMethod "$api/weight-events/$($event.weightEventId)/select-copies" -Method Post -ContentType 'application/json' -Body $selectionBody
Invoke-RestMethod "$api/borrowings/pending"
```

Confirm the new loan before entering `return B` for a confirmed return. To exercise a return received before selection, enter `return B` while the event is unresolved, select B, then enter `process` in the simulator. The queued return can close the loan as `returned_unconfirmed`. Clear the controlled tolerance override after exiting with `Remove-Item Env:SMART_BOOKSHELF_WEIGHT_MATCH_GRAMS`.

Refresh pending, detail or history, and affected inventory after a mutation or reconnect. Retry a lost response with the same name or selected set. For busy locks, retry after a delay. For deferred confirmation, process or review the blocking evidence, then refresh. For a conflict, refetch the current state before offering another action. These reads recover durable state independently of the SSE connection. The simulator has no LED fixture, and real-hardware automatic processing remains disabled. Use fictional names during development. Public borrower-name exposure requires privacy approval before deployment.

#### Subscribe to simulator notifications

Open `GET /api/v1/events` and enter `remove A` in the simulator. The stream returns `200` with `text/event-stream; charset=utf-8` and `Cache-Control: no-store, no-transform`. It starts with a connection comment and `retry: 3000`, then sends a keep-alive comment every 15 seconds. A new unique removal emits one `borrowing.pending` frame per new loan, after commit, with only `borrowingId`, `copyId`, and `weightEventId`. These settings are initial tuning values. Streams share one heartbeat timer and are capped at 32 per process. Busy streams return `429`; backpressured clients are disconnected. `HEAD /api/v1/events` returns `405` with `Allow: GET` without opening a stream. The backend and simulator close subscriptions on shutdown before draining HTTP and disconnecting Prisma.

For browser integration, use one application-scoped subscription. The [event-to-resource matrix](../../docs/API_CONTRACT.md#phase-5-frontend-refresh-matrix) identifies which REST views to refresh. The example below groups active views into one refresh. For targeted refreshes, keep the same dirty and in-flight state per resource key, combine keys from multi-copy bursts, and run a trailing fetch for keys invalidated during an active request. Restart affected paginated collections at page one. Refresh on initial connection, reconnect, and successful REST mutations. Keep stale data marked when disconnected or when a read fails. The current React shell has no verified EventSource integration.

```js
const stream = new EventSource('http://127.0.0.1:3000/api/v1/events');
let dirty = false;
let fetching = false;
let disposed = false;

async function refresh() {
  dirty = true;
  if (fetching || disposed) return;
  fetching = true;
  try {
    while (dirty && !disposed) {
      dirty = false;
      await refreshFromRest();
    }
  } catch {
    markDataStale();
  } finally {
    fetching = false;
  }
}

stream.addEventListener('open', refresh);
stream.addEventListener('borrowing.pending', refresh);
stream.addEventListener('borrowing.confirmed', refresh);
stream.addEventListener('copy.returned', refresh);
stream.addEventListener('weight-event.resolution-required', refresh);
stream.addEventListener('error', () => markDataStale());

function dispose() {
  disposed = true;
  stream.close();
}
```

Each connection and reconnection triggers a fresh REST read. Fresh public candidate selections also emit one `borrowing.pending` frame per new loan after commit with the same payload as automatically resolved unique removals. Refresh pending borrowings and affected inventory for either source.

A fresh borrower confirmation emits one `borrowing.confirmed` frame after the loan and copy commit as borrowed. The public frame contains only the borrowing and copy IDs.

```text
event: borrowing.confirmed
data: {"borrowingId":"borrowing-uuid","copyId":"copy-uuid"}

```

An automatic return emits one `copy.returned` frame per closed loan after commit, in copy ID order. Confirmed and unconfirmed returns use the same event, including when a single return contains both. The payload identifies the original borrowing, copy, and validated return section.

```text
event: copy.returned
data: {"borrowingId":"borrowing-uuid","copyId":"copy-uuid","sectionId":"section-uuid"}

```

Use the confirmation and return events as invalidation hints to refresh pending borrowings, affected borrowing details or history, and relevant book and section inventory. Read the loan's current lifecycle from REST.

A newly recorded unresolved event emits one `weight-event.resolution-required` frame after the event and processed source reading commit. The payload contains the persisted event ID, section ID, direction, and resolution status. Both `removal` and `return` support `unmatched` and `awaiting_admin_resolution`. Public `awaiting_candidate_selection` applies to removals.

```text
event: weight-event.resolution-required
data: {"weightEventId":"weight-event-uuid","sectionId":"section-uuid","direction":"removal","resolutionStatus":"awaiting_candidate_selection"}

```

For unresolved removals, refresh `GET /api/v1/borrowings/pending` and relevant section and inventory resources. Use only the candidate combinations offered by the pending response. For unresolved returns, a connected client can show a generic review-required message. The public pending feed only recovers unresolved removals on reconnect. Administrators can retrieve and resolve outstanding events through the Phase 6 review endpoints.

Phase 5 retains the four documented SSE events. Inventory-wide and raw removal notifications are outside this workflow. A healthy stream can coexist with stale telemetry. Stable readings can update currentWeightGrams and weightMeasuredAt without a notification. Heartbeats update device status and lastSeenAt, while effectiveStatus can change on a REST read as contact ages. These changes have no Phase 5 SSE trigger.

PostgreSQL and REST remain authoritative. Retries, duplicate readings, rolled-back transactions, and operations that stop before recording an event stay silent. A successful candidate selection emits `borrowing.pending` for newly created loans. Notifications are best effort and offer no replay. Inventory, registration, device, and command notifications are later work. Use the existing two Vite origins in the simulator. Same-origin deployment is planned. Proxy configuration and streaming tests remain pending. See the [event contract](../../docs/API_CONTRACT.md#8-real-time-events).

Enter `quit` or press Ctrl+C to stop the HTTP server and remove the session’s fixtures. The simulator uses the integration suites’ PostgreSQL identity checks, server-side marker, and advisory lock, and requires empty migrated application tables. It refuses to start on an occupied test database and never falls back to the development `DATABASE_URL`. After a forced termination, dispose of the dedicated temporary database before restarting. Once the simulator exits, run `docker @simCompose down` from the repository root and clear the temporary shell configuration:

```powershell
docker @simCompose down
Remove-Item Env:SMART_BOOKSHELF_SIMULATOR, Env:SMART_BOOKSHELF_SIM_PORT, Env:SMART_BOOKSHELF_SIM_DATABASE_URL, Env:SMART_BOOKSHELF_TEST_PASSWORD
```

Use the [integration-test database setup](#database-integration-tests) to run `node --test --test-concurrency=1 tests/integration/hardware-simulator.test.js` from `software/backend`. Run the test serially with the other database write suites.

## Safe troubleshooting

### Docker and PostgreSQL

- For Docker readiness or port 5432 issues, use `docker compose ps` and `docker compose logs postgres` from `software/database`. Do not remove the `postgres_data` volume.

Changing `POSTGRES_PASSWORD` in a file does not update an initialized role. Use the existing credential or arrange an authorized role update. See [database recovery guidance](../database/README.md#stop-and-troubleshoot).

### Environment file and shell conflicts

Check both local files and the current shell for overrides without printing secrets. Use a fresh shell when changing targets. Confirm that the password is encoded in the URL and raw in Compose.

- If the seed refuses to run, verify the local `smart_bookshelf` URL and explicit seed opt-in. If it reports a fixture conflict, stop and inspect the row; do not delete or overwrite it.

### Prisma

- If Prisma cannot connect, check that the backend `.env` matches the local Compose database/user/password and that PostgreSQL is healthy. Do not print or paste `DATABASE_URL`.
- If migration status is not up to date, inspect the reported migration state. Do not run `prisma migrate reset` or `prisma db push`.

If the generated client is missing, verify the locked installation and repeat `npx.cmd prisma generate` from `software/backend`. Check [migration preflight](#registration-migration-preflight) before applying the registration correction to existing data.

### Backend startup

Run from `software/backend`. Check the configured port and stop any simulator using it or select another port. Verify health, then a database-backed read. A successful health response alone does not establish database readiness.

### Administrator authentication

Check that the operator CLI has an interactive terminal and its own approved URL without `schema=public`. For a rejected session, check expiry, revocation and account status. Log in again with an active account. Respect `Retry-After` on 429. Use the [operator procedures](#administrator-operator-commands) for authorized resets.

### Controller authentication

Check the controller configuration and restart after changes. For 401 verify the token text and digest, for 403 check the authorized UUID set, and for 404 check the logical device and retirement state. Missing or invalid provisioning can cause 503. Keep secrets out of logs.

### Network connectivity

Verify the host, HTTP port and network access from the client. A controller’s loopback address belongs to the controller. For browser failures, check the origin and the [simulator’s supported requests](#interactive-hardware-simulator). After SSE reconnect, refresh REST state.

### Weight readings and reconciliation

Retry an uncertain submission unchanged and recover missing sequences in order. Never invent measurements or reset sequences to bypass a rejection. After overload or a sensor fault restore safe physical conditions, cancel any interrupted registration and obtain fresh evidence for [reconciliation](#section-reconciliation). A healthy heartbeat alone does not clear a hold.

### LED commands

Check the LED assignment, effective heartbeat status, authorization and [capability allowlist](#automatic-locate-led-lifecycle). Verify command identity and expiry before acting. Retry an uncertain acknowledgement with its original payload. Never reactivate an expired lease.

### Test execution

- If tests reject the target, verify the loopback port, PostgreSQL version, test role, disposable server marker, migrations, and explicit test opt-in. The API and database suites accept a `smart_bookshelf_test` database name or suffixed variant. The seed suite uses the separate container's `smart_bookshelf` database.

Check for an active suite holding the advisory lock. Wait for it to finish. If interrupted, retain failure output and recreate only the dedicated disposable project after verifying its name. Never disable the guards.

## Controller reference

### Device heartbeat

Phase 3 introduced `POST /api/v1/devices/{deviceId}/heartbeat`. HTTP REST, bearer credentials, a 10-second heartbeat interval, and a 30-second offline threshold are provisional pending hardware-team confirmation. Use HTTPS with certificate validation on deployed networks. A physical Arduino must use the backend's reachable LAN or deployment hostname. Its localhost points to the Arduino itself.

1. Identify the existing non-retired logical device UUIDs assigned to each Arduino. Include each sensor and LED that controller may report. Provision one credential per physical controller.
2. Generate a 32-byte random token encoded as 64 hex characters. Give the token to the controller using the team's private provisioning channel. The server stores only the SHA-256 digest of the **token text**, including its original casing. For local PowerShell testing, these commands hold the token in memory and print only the digest:

   ```powershell
   $controllerToken = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLowerInvariant()
   $tokenDigest = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($controllerToken))).ToLowerInvariant()
   $tokenDigest
   ```

3. Configure the private server environment variable `SMART_BOOKSHELF_DEVICE_CONTROLLERS` with a JSON array, for example `[{"tokenDigest":"<64-character SHA-256 hex digest>","deviceIds":["22222222-2222-4222-8222-222222222222"]}]`. Replace all placeholders and use the exact logical UUIDs. Add more UUIDs to the same entry for a controller with multiple devices. Add entries for other controllers. Keep the token and digest configuration out of Git and logs. Restart the backend after provisioning, rotation, or revocation. Missing or invalid configuration disables hardware authentication while inventory and health still work.

If a logical UUID appears in multiple entries, each listed controller is authorized to act for it. Avoid unintended overlaps. Provision one owner per logical device for normal operation. Agree with the hardware team on any temporary overlap needed for handover or credential rotation before making exclusivity a configuration rule.

From the local lab host, with the server running and the token still in `$controllerToken`, send a fresh report using a provisioned test device:

```powershell
$deviceId = '22222222-2222-4222-8222-222222222222'
$heartbeat = @{
    deviceId = $deviceId
    status = 'online'
    firmwareVersion = '1.0.0'
    reportedAt = [DateTime]::UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'")
} | ConvertTo-Json -Compress
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:3000/api/v1/devices/$deviceId/heartbeat" `
    -Headers @{ Authorization = "Bearer $controllerToken" } -ContentType 'application/json' -Body $heartbeat
```

A successful `200` returns the logical `deviceId` and UTC `receivedAt`. Synchronize the controller's clock, send a fresh report for each logical device, and use `error` for a detected device fault. Keep one heartbeat in flight per device and send a fresh report on reconnect. Reports more than 30 seconds old or more than 5 seconds in the future return `409 HEARTBEAT_STALE`; correct the clock or generate a fresh report. Check provisioning on `401`, `403`, or `404`. Back off on `503`. Firmware version is validated without persistence. See the [API contract](../../docs/API_CONTRACT.md) for all error codes and the difference between recorded health and effective connectivity.

### Weight reading ingestion

Phase 4 implements authenticated `POST /api/v1/devices/{deviceId}/readings`. Provision the controller for the logical weight sensor UUID, then use its exact configured section UUID and source `sensorId`. The Arduino must use a network-reachable address. Keep its clock synchronized and use HTTPS for deployment. On the local backend host, with the provisioned values in the PowerShell variables:

```powershell
$reading = @{
    readingId = 'sensor-a-1042'
    deviceId = $deviceId
    sectionId = $sectionId
    sensorId = $sensorId
    weightGrams = 846.2
    stable = $true
    sequence = 1042
    measuredAt = [DateTime]::UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'")
} | ConvertTo-Json -Compress
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:3000/api/v1/devices/$deviceId/readings" `
    -Headers @{ Authorization = "Bearer $controllerToken" } -ContentType 'application/json' -Body $reading
```

Use the next sequence for an existing stream. New submissions return `201` with the database-generated `readingId`, original `deviceMessageId`, server `receivedAt`, and `processingStatus`. An identical retry returns `200` with the original identifiers and receipt time. Resend the same serialized body after a timeout. Persist unacknowledged messages and the contiguous sequence counter across reboot. A sequence conflict or gap must be resolved before proceeding. There is no automatic counter reset.

If retries cannot restore continuity, stop the affected stream and notify an administrator. There is no automatic stream reset. The administrator uses the authenticated reconciliation GET and POST described in [Section reconciliation](#section-reconciliation). Historical review can cover up to 32 eligible readings at a time and preserves measurements, sequence history, and the hold. Ordinary processing can resume after final reconciliation with fresh, trustworthy sensor evidence and verified physical inventory. Controller credentials do not authorize either administrative request.

Use nonnegative grams as a plain JSON decimal with up to three fractional digits. Administrators configure capacity per section. For legacy sections without an explicit limit, `SMART_BOOKSHELF_WEIGHT_CAPACITY_GRAMS` supplies the fallback and defaults to 20,000 g for local testing. Confirm real limits and precision against calibration. The provisional time window is 120 seconds past and 5 seconds future, inclusive. Valid stable observations queue and ordinarily update measured section weight. During audited registration they queue for authenticated review without updating the section measurement. Unstable observations consume their sequence and are ignored for ordinary processing. Unsafe timing is retained for review and requires reconciliation. Ingestion leaves verified baselines and inventory untouched. See the [API contract](../../docs/API_CONTRACT.md#phase-4-weight-reading-ingestion) for the full error list and timing rules.

### Public Locate

Send a bodyless `POST /api/v1/copies/{copyId}/locate` with an available physical copy UUID. The assigned section must have an active LED with a recent online heartbeat. To exercise the route against a disposable lab database, report a fresh online heartbeat for the assigned LED first, then use an available copy in that section:

```powershell
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:3000/api/v1/copies/$copyId/locate"
```

`202 Accepted` returns `{"commandId":"33333333-3333-4333-8333-333333333333","status":"queued"}`. Legacy LEDs receive the original 10-second pulse with a 30-second delivery window. An equivalent queued legacy command can be reused without extending its deadline. Upgraded LEDs use the copy-specific lifecycle below.

#### Automatic Locate LED lifecycle

List only verified, provisioned logical LED UUIDs in `SMART_BOOKSHELF_LOCATE_LEASE_DEVICE_IDS`, a JSON array with distinct IDs. Unset, empty, malformed, duplicate or unprovisioned IDs leave the legacy profile in use. Install and bench-test compatible firmware, let existing LED activity drain, then restart the backend with the approved allowlist. Drain leases before removing an upgraded ID from the list. Firmware version and heartbeat status do not enable the profile.

The Arduino starts a 30-second monotonic timer when it applies Locate ON. A verified removal replaces the deadline with resolved removal time plus 120 seconds. Borrowing confirmation requests immediate guarded OFF. A verified return before confirmation replaces the deadline with resolved return time plus 10 seconds. A timer expiry leaves the borrowing unchanged. Borrowing without Locate creates no LED action.

While a lease is active, send heartbeat and poll every 1–2 seconds. Heartbeat prepares durable commands from committed borrowing evidence. Keep polling read-only. Pending deadlines expire at `offAt`. A terminal return deadline remains deliverable until `offAt + 30 seconds` so an overdue command can switch OFF a still-active matching lease. Immediate release expires 30 seconds after confirmation. The controller must guard every change by lease ID, generation and revision, use trustworthy UTC for absolute deadlines, deduplicate actuation, persist its generation high-water mark, and boot OFF. A missed update or disconnection follows the installed local fail-safe timer. A late update cannot revive an expired lease. GPIO execution and timing still require Arduino integration verification. See the [API contract](../../docs/API_CONTRACT.md#upgraded-locate-led-lifecycle).

The public Locate policy assumes a controlled lab network. Legacy pulses can reuse an equivalent queued pulse and block incompatible unexpired commands. Upgraded Locate can reuse the latest eligible command for the same copy without extending its deadline. A different available copy on the same LED, or the same copy after an intervening removal and return, can create a higher generation while older commands remain stored and unexpired. Generation and revision checks protect delivery and actuation from obsolete commands. They do not limit request rate or strictly bound outstanding or retained rows. Command accumulation is a non-blocking limitation in the controlled university lab. Agree on a request-rate or command-creation limit before wider deployment.

Malformed input yields `400 VALIDATION_ERROR`, missing or archived copies yield `404 COPY_NOT_FOUND`, and unavailable copies or LEDs yield the documented `409` errors. A queued command provides no evidence of physical illumination. See the [Locate contract](../../docs/API_CONTRACT.md#phase-3-locate-implementation) for the full error list and provisional policies.

### Device command polling

After reporting a fresh online heartbeat for the authorized LED and queuing Locate for a copy in its section, poll the LED using its provisioned controller credential:

```powershell
Invoke-RestMethod -Method Get -Uri "http://127.0.0.1:3000/api/v1/devices/$deviceId/commands" `
    -Headers @{ Authorization = "Bearer $controllerToken" }
```

The response has an `items` array with up to 20 queued, unexpired legacy pulses ordered by issuance time and command UUID. An upgraded LED with no eligible legacy pulse can receive one queued, unexpired lease command from its newest generation and highest prepared revision. Each item includes `commandId`, `deviceId`, `sectionId`, `type`, `payload`, `issuedAt`, and `expiresAt`. A poll with no eligible commands returns `{"items":[]}`. Responses carry `Cache-Control: no-store`. The proposed 1–2 second poll interval, payload profile, limit, and delivery policy await hardware-team confirmation.

Keep heartbeat reporting separate from polling. An offline or faulted LED receives `409 LED_UNAVAILABLE`. Retry transport and temporary service failures with backoff and jitter. Check provisioning on authentication or authorization failures. Duplicate polls can return the same command ID. Firmware must deduplicate and honor expiry. A GET changes neither command lifecycle nor LED state. See the [command polling contract](../../docs/API_CONTRACT.md#phase-3-command-polling-implementation) for full HTTP and JSON examples and error codes.

Keep the backend and PostgreSQL host clocks synchronized. Polling compares deadlines against PostgreSQL time. Locate and acknowledgement use the Node.js process clock. Clock skew can cause disagreement around expiry or heartbeat freshness. Verify synchronization and exercise the boundary before deploying the backend and database on separate hosts.

### Device command acknowledgement

After an authenticated online heartbeat, queue Locate for a copy assigned to that LED and retrieve its command by authenticated polling. Set `$commandId` to the returned UUID, then acknowledge acceptance using the same controller credential:

```powershell
$ackUri = "http://127.0.0.1:3000/api/v1/devices/$deviceId/commands/$commandId/ack"
$headers = @{ Authorization = "Bearer $controllerToken" }
Invoke-RestMethod -Method Post -Uri $ackUri -Headers $headers -ContentType 'application/json' -Body '{"status":"accepted"}'
```

A `200` returns `commandId` and the recorded `status`. Accepted commands disappear from polling. Once firmware confirms acceptance and sufficient remaining time, it may start the timed LED operation. After successful automatic shutdown, report `{"status":"completed"}` to the same URL. Report `{"status":"failed","failureReason":"LED execution failed"}` for a known failure, or `{"status":"expired"}` once the server deadline has elapsed. Use generic reasons without private values or logs.

Retry a lost response with the same body. Terminal retries preserve the original result. An acceptance retry does not extend the deadline and stops succeeding when the remaining time is insufficient. Deduplicate physical execution by command ID. A successful response records the device's report and does not establish current LED output. Heartbeats remain independent. See the [acknowledgement contract](../../docs/API_CONTRACT.md#phase-3-command-acknowledgement-implementation) for the provisional transition matrix, deadlines, and error codes.

The first completion is eligible from `acceptedAt + durationMs` through the instant before `expiresAt`, using the validated stored payload. An earlier completion returns `409 COMMAND_COMPLETION_TOO_EARLY` and leaves the row unchanged. At the hard deadline a first completion returns `409 COMMAND_EXPIRED`. Failure may be reported before the timer would elapse. An identical completed retry still succeeds after expiry. Elapsed time is a consistency check on the report. It provides no physical output evidence.

## Public book catalog

`GET /api/v1/books` is public. Omit `q` or send a blank search to list all metadata. Search trims surrounding whitespace and matches literal substrings of title, author, or ISBN case-insensitively. The page size defaults to 20 and accepts integers from 1 to 100. Query parameters must be supplied at most once.

Books are ordered by ascending `bookId` and the response contains `items` and `nextCursor`. To advance, pass the returned opaque cursor with the same trimmed `q` value. You can change `limit` between pages. The cursor identifies the last book position for that search. Concurrent changes to the catalog may affect later pages. `nextCursor` is `null` on the last page. A search with no matches returns HTTP 200 with an empty `items` array and a null cursor.

Copy summaries contain `copyId`, `sectionId`, and `status`. Only available copies count toward `availableCopies`. All non-archived copies count toward `activeCopies`, including borrowed copies and those awaiting a borrower name. Catalog metadata remains visible with zero counts when no active copies exist.

Malformed catalog queries return `400 VALIDATION_ERROR`. Recognized temporary database connectivity failures return `503 SERVICE_UNAVAILABLE`. Unexpected failures return `500 INTERNAL_ERROR`. Errors contain a server-generated request ID.

`GET /api/v1/books/{bookId}` returns `bookId`, `title`, `author`, and `isbn`, including a null ISBN when it is unknown. `GET /api/v1/books/{bookId}/copies` lists the book's non-archived copies and uses the public copy-list representation described in section 9 of the contract. Registered weights are JSON numbers in grams. The section describes the assigned location, with measured weight and timestamp left null when unknown.

The nested copies collection provisionally uses `items` and `nextCursor`, sorts by ascending `copyId`, and shares the catalog's page size of 20 by default and 100 at most. Each cursor belongs to one book's copy list. The last page has a null cursor. An existing book with no active copies returns `200` with an empty collection. A malformed book UUID returns `400 VALIDATION_ERROR`, and a well-formed UUID with no book returns `404 BOOK_NOT_FOUND`. Confirm the nested collection format with the frontend team.

### Standalone copy reads

`GET /api/v1/copies` accepts optional `bookId`, `sectionId`, and `status` filters. A copy must match every supplied filter. Results use the public copy-list shape and sort by ascending `copyId`. The `limit` defaults to 20 and supports 1 through 100. Pass each opaque cursor with the same filters. You can change the page size between requests. The last page has a null cursor.

`GET /api/v1/copies/{copyId}` returns one object in the same shape as a list item. The provisional public policy hides archived copies, so `status=archived` returns an empty list and an archived copy ID returns the same `404 COPY_NOT_FOUND` as a missing ID. Malformed query values and copy IDs return `400 VALIDATION_ERROR`. Use the section as the recorded assignment and the copy status as its inventory status. Section measurements describe the whole section and stay null when unknown.

`GET /api/v1/copies/{copyId}/location` returns the copy's assigned section, recorded status, and book metadata. A borrowed or pending copy retains its assignment. The current implementation returns `lastVerifiedAt: null` because copy-specific physical verification is unavailable. Malformed copy IDs return `400 VALIDATION_ERROR`, and missing or archived IDs return `404 COPY_NOT_FOUND`.

### Bookcase reads

`GET /api/v1/bookcases` returns the section 9 hierarchy inside `items` and `nextCursor`. Use `limit` from 1 through 100 (default 20) and a bookcase-list cursor to advance. Bookcases sort by `bookcaseId`, shelves by `shelfNumber`, sections by `position`, and copy summaries by `copyId`, all ascending.

`GET /api/v1/bookcases/{bookcaseId}` returns one hierarchy in the same shape. An existing bookcase with no shelves has `shelves: []`. An invalid UUID returns `400 VALIDATION_ERROR`, and a missing bookcase returns `404 BOOKCASE_NOT_FOUND`. The detail shape and list pagination are provisional pending frontend agreement.

Both reads return recorded relationships, including empty collections and any incomplete shelf. Archived copies stay hidden. Section weights describe the section as a whole, with unknown weight and time represented by null. Copy summaries show recorded assignments and inventory statuses.

### Section reads

`GET /api/v1/sections/{sectionId}` returns the section hierarchy fields plus its parent `bookcase` and `shelf`, and `devices.weightSensor` and `devices.led`. Each device summary preserves recorded `status` and nullable `lastSeenAt` and adds provisional `effectiveStatus`. Use the latter for connectivity and `lastSeenAt` for last contact. Missing contact or contact older than 30 seconds gives `offline`; contact at exactly 30 seconds is fresh. A missing or retired-only assignment returns null. The read uses one server timestamp for both devices and does not update the database. Bookcase hierarchy responses keep their existing shape.

For example, a device can return `{"status":"online","effectiveStatus":"offline","lastSeenAt":"2026-12-10T12:00:29.000Z"}` when the clock is `2026-12-10T12:01:00Z`. Connectivity and acknowledgements provide no current LED output field. A heartbeat extension and a per-command status read remain unapproved proposals. See the [API contract](../../docs/API_CONTRACT.md) for section response and frontend integration details.

`GET /api/v1/sections/{sectionId}/copies` lists non-archived copies assigned to that section in the shared public-copy format. It returns `items` and `nextCursor`, sorts by ascending `copyId`, and takes `limit` from 1 to 100 (default 20) and a cursor specific to the section. An existing section with no active copies returns an empty page. Invalid input returns `400 VALIDATION_ERROR`, and a missing section returns `404 SECTION_NOT_FOUND`. Unknown measurements stay null regardless of assigned copies. The section detail shape and copy pagination are provisional pending frontend agreement.

### Pending borrowings

`GET /api/v1/borrowings/pending` is a public, read-only PostgreSQL feed for outstanding removals. Each open copy awaiting a borrower name has its own `borrowing` item with its `weightEventId`, book metadata and lifecycle timestamps. A `weight_event` item shows a removal requiring candidate selection or review. Review-only and invalid candidate evidence return an empty `candidateCombinations` array. The list excludes return events, terminal removal events and borrowings outside `awaiting_borrower_name`.

The provisional response is `{"items":[],"nextCursor":null}` when empty. Requests accept `limit` from 1 to 100 (default 20) and an opaque `cursor` from this feed. Results sort newest removal first, then borrowing items before event items, then by UUID within each type. Invalid or repeated parameters return `400 VALIDATION_ERROR`. Begin at page one on refresh, reconnect, or a relevant mutation. This API reads persisted state without invoking queue processing. [Mixed JSON example](../../docs/API_CONTRACT.md#retrieve-pending-removals-after-page-loadreconnect-public)

Run `node --test --test-concurrency=1 tests/integration/pending-borrowings.test.js` from `software/backend` with the disposable PostgreSQL test configuration.

### Borrowing details

`GET /api/v1/borrowings/{borrowingId}` reads one persisted borrowing by UUID, including `awaiting_borrower_name`, `borrowed`, `returned`, `returned_unconfirmed`, and `cancelled` records. A borrowing remains available after its copy is archived. The provisional response includes `borrowingId`, `copyId`, the removal `weightEventId`, `book` with `bookId`, `title`, `author` and `isbn`, `borrowerName`, `removedAt`, `confirmedAt`, `returnedAt`, and `lifecycleStatus`. Names and timestamps stay null where the record has no value.

The route returns `200` with `Cache-Control: no-store`, `400 VALIDATION_ERROR` for invalid UUIDs or any query parameters, and `404 BORROWING_NOT_FOUND` for an unknown valid UUID. The development response exposes the self-reported borrower name. Obtain privacy approval before public deployment. The existing borrowing integration suite covers this route and the pending feed. [JSON example](../../docs/API_CONTRACT.md#public-borrowing-details)

### Borrowing history

`GET /api/v1/borrowings/history` lists persisted loans in all five lifecycle statuses, including loans for archived copies. It returns `{"items":[],"nextCursor":null}` when no loans match. Each item uses the borrowing details fields, including the original removal `weightEventId` and current book metadata. Responses use `Cache-Control: no-store`. Public visibility of self-reported borrower names and the response conventions are provisional. Obtain privacy approval before public deployment.

Filter by physical copy UUID with `copyId`, or by `removedAt` with inclusive `from` and exclusive `to`. Use a valid UTC timestamp with trailing `Z`, seconds, and up to three fractional digits. If both bounds are supplied, `from` must be earlier. The page size defaults to 20 with a maximum of 100. Use the same normalized filters when passing a returned `nextCursor`. Invalid or repeated parameters return `400 VALIDATION_ERROR`. Rows sort by newest removal first, then borrowing UUID ascending. Each page is read in one PostgreSQL snapshot. Restart pagination after relevant changes.

Example request and response are in the [API contract](../../docs/API_CONTRACT.md#public-borrowing-history). Run the history tests with the pending and detail tests from `software/backend` using `node --test --test-concurrency=1 tests/integration/pending-borrowings.test.js` on disposable PostgreSQL.

### Borrower name confirmation

`POST /api/v1/borrowings/{borrowingId}/confirm` accepts `{"borrowerName":"Alex Morgan"}` as JSON with no query parameters. The backend trims surrounding whitespace and accepts Unicode names. The provisional limit is 120 Unicode code points. A blank name, disallowed controls, extra fields, or malformed ID returns `400 VALIDATION_ERROR`. The server sets `confirmedAt` and changes the existing borrowing and copy to `borrowed` in one transaction. Success returns `200` with `Cache-Control: no-store`. An identical retry with the trimmed name preserves the original timestamp while the loan remains open.

Confirmation uses the shared resolution locks. Queued or unsafe evidence can return `409 CONFIRMATION_DEFERRED` until the section is processed or reviewed. A terminal borrowing, a different name, or inconsistent provenance also returns a conflict. Lock contention returns retryable `503 BORROWING_LOCK_BUSY`. After success, refresh pending removals, borrowing details or history, and inventory. Borrower names are self-reported. Public deployment requires privacy approval. See the [confirmation contract](../../docs/API_CONTRACT.md#confirm-an-existing-pending-borrowing-public) for the exact response and error codes.

### Ambiguous removal copy selection

`POST /api/v1/weight-events/{weightEventId}/select-copies` takes `{"copyIds":["<copy UUID>"]}` and no query parameters. Supply 1–24 distinct UUIDs from one complete offered removal combination. Case and array order do not affect selection. The backend verifies the stored evidence, current matching candidates, sensor stream and verified baseline under the shared resolution locks. It resolves the existing event, creates one pending loan per selected copy, and advances the baseline to the persisted measurement in the same transaction. The original options and any newer observed weight are preserved.

The first selection returns `201`. An identical retry returns `200` with the original borrowing IDs and their persisted lifecycle values. Both use `Cache-Control: no-store`. Invalid requests return `400`, missing events return `404`, conflicts return `409`, and busy locks return retryable `503 SELECTION_LOCK_BUSY`. Refresh pending removals, borrowing reads, and inventory after success. The response and retry conventions are provisional. [Confirmation, retry and error examples](../../docs/API_CONTRACT.md#select-a-candidate-copy-for-an-ambiguous-removal-public)

In the simulator, run `process` after the HTTP selection to continue eligible queued readings. The selection commits before that queue attempt. Keep the matching and noise tolerances stable while an event remains unresolved because detection-time tolerances are not stored separately. Live automatic processing remains disabled.

## Model responsibilities

The schema defines 15 models:

| Model | Responsibility |
|---|---|
| `Book` | Bibliographic title, author, and optional ISBN. |
| `BookCopy` | One physical copy, its section, registered weight, status, and archive fields. |
| `Bookcase` | Bookcase identity and location. |
| `Shelf` | Numbered shelf belonging to a bookcase. |
| `Section` | Left/right shelf area, weight capacity, latest measured weight, verified baseline, evidence cutoff and reconciliation flag. |
| `Device` | Logical weight-sensor or LED assignment to a section; not a physical Arduino controller mapping. |
| `WeightReading` | Persisted device measurement and processing state. |
| `WeightEvent` | Weight difference and its resolution state. |
| `WeightEventCopy` | Association between a resolved weight event and the confirmed physical copies. |
| `Borrowing` | Removal, borrower confirmation, return, and cancellation timestamps/status. |
| `RegistrationSession` | Administrative measured-weight registration snapshots and state. |
| `DeviceCommand` | Persisted command target, payload, expiry, and lifecycle status. |
| `Admin` | Administrator account used for email and password authentication. |
| `AdminSession` | Administrator-owned opaque-token digest and issuance, expiry, and revocation timestamps. |
| `AuditLog` | Administrative action history with polymorphic entity reference. |

## Integrity and implementation status

### PostgreSQL-enforced constraints

The initial PostgreSQL migration provides primary keys, foreign keys with restrictive deletion, enum types, generated unique/index structures, **30 custom CHECK constraints**, and **three partial unique indexes**. The checks cover positive shelf numbers and copy weights; section position/side pairing; paired latest-measurement and baseline fields; reconciliation when no baseline exists; finite weights and event delta/direction; archive/status consistency; resolution, borrowing, registration, and device-command lifecycle/timestamp consistency; and nonblank required text.

The partial unique indexes are:

- `borrowings_one_open_per_copy_idx`: one copy row while `returned_at IS NULL` and lifecycle status is `awaiting_borrower_name` or `borrowed`.
- `devices_one_active_type_per_section_idx`: one non-retired device of each type per section.
- `registration_sessions_one_active_per_section_idx`: one registration in `awaiting_baseline`, `awaiting_book`, or `awaiting_stable_reading` per section.

The initial [migration](prisma/migrations/20261210172756_init_database/migration.sql) contains those checks and indexes. The forward-only [registration correction](prisma/migrations/20261210190000_registration_reading_dependencies/migration.sql) adds a 31st check. A completion request requires a before-reading, and an after-reading requires both. The original reading/weight pair check still applies. Early failures can retain no readings, the before-reading alone, or the before-reading with a completion request.

The additive [admin session migration](prisma/migrations/20261211172301_admin_session_foundation/migration.sql) creates `admin_sessions` without rewriting administrators. An administrator may have multiple sessions. The required foreign key restricts administrator deletion while sessions reference the administrator. The three new checks require a lowercase 64-character hexadecimal SHA-256 digest, expiry after issuance, and a nullable revocation timestamp at or after issuance. All timestamps use `TIMESTAMPTZ(3)`. Revocation after expiry is valid.

The unique `token_hash` index serves token-digest lookup. The composite `(admin_id, revoked_at)` index covers per-admin lookup and revoking sessions where `revoked_at` is null, without a separate `admin_id` index. The `expires_at` index supports future maintenance. The table stores no raw bearer token or session status enum.

The fourth [section capacity migration](prisma/migrations/20261213090000_section_weight_capacity/migration.sql) adds nullable capacity and a persistent evidence cutoff. Existing sections receive no assumed physical rating.

### Registration migration preflight

Prisma schema validation covers the Prisma definitions. PostgreSQL enforces these SQL checks and partial-index predicates after deployment. Keep applied migrations intact. Before deploying the correction to an existing database, use this read-only check and investigate any returned IDs through the normal data review process.

```sql
SELECT registration_id
FROM registration_sessions
WHERE (completion_requested_at IS NOT NULL AND before_reading_id IS NULL)
   OR (after_reading_id IS NOT NULL AND completion_requested_at IS NULL);
```

### Prisma-represented structure

`schema.prisma` describes the models, fields, nullability, scalar types, enums, defaults, relations, primary keys, ordinary unique constraints, and indexes. `prisma validate` validates this schema. The deployed PostgreSQL migration is what enforces the resulting database structure. Changes to Prisma models require a reviewed migration; do not use `prisma db push` for this project workflow.

## Administrative operations

### Administrator book metadata

Use the administrator Bearer token and uncompressed UTF-8 `application/json` (maximum 8 KiB) with no query parameters. `POST /api/v1/books` requires title and author and accepts an optional ISBN. It returns 201 with the server-generated UUID and persisted metadata. `PATCH /api/v1/books/{bookId}` accepts any nonempty subset of title, author, and ISBN. It preserves omitted fields and accepts null to clear ISBN. Both return exactly `bookId`, `title`, `author`, and `isbn`. Duplicate ISBNs and duplicate metadata are allowed.

The write transaction reauthorizes the administrator. PATCH takes a row lock before reading the previous state. Actual writes commit with `book.create` or `book.update` audit evidence, and an unchanged PATCH returns 200 without adding an audit record. These routes manage metadata only. Public catalogue reads remain available without authentication, metadata creation starts with zero physical copies, and clients refresh the relevant REST views after saving. See the [request, response, and error contract](../../docs/API_CONTRACT.md#administrator-book-metadata).

### Administrator bookcase metadata

`POST /api/v1/bookcases` creates a bookcase and returns 201. `PATCH /api/v1/bookcases/{bookcaseId}` updates name or location and returns 200. Both require the administrator Bearer token and uncompressed UTF-8 `application/json` (maximum 8 KiB), with no query parameters. The response has exactly `bookcaseId`, `name`, and `location`. Creation requires a name and defaults omitted location to null. PATCH preserves omitted fields and accepts null to clear location. Names may repeat. The UUID identifies the bookcase.

The write transaction reauthorizes the administrator. PATCH takes a PostgreSQL `FOR NO KEY UPDATE` lock before reading its previous values. That lock serializes metadata writers and remains compatible with child foreign-key key-share locks. Changes commit with their `bookcase.create` or `bookcase.update` audit rows. A no-op PATCH returns 200 and leaves audit history intact.

Public bookcase reads keep their existing hierarchy shape and show a newly created bookcase with an empty shelf array. Name and location edits preserve dependent records. Clients refresh the relevant REST resources after saving. See the [complete contract](../../docs/API_CONTRACT.md#administrator-bookcase-metadata).

### Administrator shelf creation and renumbering

`POST /api/v1/bookcases/{bookcaseId}/shelves` returns 201 after creating the shelf and its two sections in one transaction. `PATCH /api/v1/shelves/{shelfId}` returns 200 with the shelf and existing sections. Both require administrator Bearer authentication, uncompressed UTF-8 JSON up to 8 KiB, no query parameters, and a single `shelfNumber` field. Supply a positive integer literal from 1 to 2147483647. Numbers are unique per bookcase.

The server generates all IDs. Position 1 is left and position 2 is right. New sections have unknown measurements, no verified baseline, and `requiresReconciliation: true`. Renumbering leaves sections and dependent records intact. Incomplete shelves remain readable and return `409 SHELF_STRUCTURE_INVALID` on PATCH. Creation writes one shelf audit row and two section audit rows. A changed PATCH writes one shelf audit row. A no-op leaves audit history intact.

Hierarchy writers acquire the administrator lock through transactional authorization, then the Bookcase row, then the Shelf row where applicable. PATCH reads the parent identifier before locking and rechecks the association under lock. Frontends refresh the relevant REST views after saving. Standalone section creation and deletion remain proposed. See the [complete contract](../../docs/API_CONTRACT.md#administrator-shelf-creation-and-renumbering).

### Administrator device listing and registration

`GET /api/v1/admin/devices` lists logical devices with recorded and effective health. Send the administrator Bearer token and omit the body. The optional filters are `sectionId`, `type`, and `lifecycle` (defaults to `active`). Pages sort by ascending device UUID and use a filter-bound cursor. Retired devices retain their recorded history and report effective status offline.

`POST /api/v1/admin/devices` requires the administrator Bearer token, uncompressed UTF-8 JSON up to 8 KiB, and no query parameters. A valid two-section shelf and a free active type slot are required. The transaction locks the administrator, weight resolution, Bookcase, Shelf, and Section in that order. Active physical-copy registration blocks the write. A sensor puts the section on reconciliation hold and preserves its observed weight and baseline provenance. An LED preserves the existing weight state. The logical device and its audit row commit with any resulting section audit row.

Logical registration supplies a UUID and starts offline with null contact and retirement timestamps. An operator must separately add that UUID to the approved controller scope in `SMART_BOOKSHELF_DEVICE_CONTROLLERS` and restart the backend before the controller can use the hardware routes. Physical installation, heartbeat, calibration, and baseline reconciliation have separate requirements. Refresh the device and inventory REST views after registration. See the [complete contract](../../docs/API_CONTRACT.md#administrator-device-listing-and-logical-registration).

### Device retirement and LED maintenance

`DELETE /api/v1/admin/devices/{deviceId}` idempotently retires a logical assignment and returns an empty 204. It retains controller history, blocks fresh retirement during physical-copy registration, and sets a reconciliation hold for a weight sensor. An LED with an unexpired outstanding command cannot be retired. Physical disconnection remains an operator action.

`POST /api/v1/admin/sections/{sectionId}/led` queues the existing timed ON pulse with `{"state":"on","durationMs":10000}`. It keeps the legacy pulse acknowledgement rules and conflicts with a potentially illuminated Locate lease. Automatic releases apply only to borrowing-driven Locate leases. Device retirement also checks for potentially illuminated leases. Refresh relevant REST views after the administrative action. See the [API contract](../../docs/API_CONTRACT.md#administrator-device-retirement).

### Administrative inventory and operational review

The copy correction and archive routes write audited changes and hold affected sections while preserving historical locations and measurements. Event review is available through the protected list and detail. The event action route supports audited invalid-detection dismissal, selection of an offered removal, selection of an offered original-section return, and confirmation of restored physical inventory. Use the dashboard for bounded counts. For early LED release on confirmation, see the [automatic Locate LED lifecycle](#automatic-locate-led-lifecycle).

For an ambiguous return, the operator verifies exactly one complete offered set with `select_return`. All selected copies must come from the detecting section and have open loans from that section. The backend rechecks the full candidate search and the original evidence before closing the loans. Refresh the event, section, inventory and borrowing views after a fresh decision.

For a misplaced return, remove the book from the detecting section and use `confirm_restored_inventory` with a fresh stable reading and the exact IDs of the recorded copies still physically present. Then obtain another stable reading and reconcile that section. Return the misplaced copy to its original section through the ordinary workflow. An unmatched change can use the same restoration action once the section actually matches recorded inventory. See the [API contract](../../docs/API_CONTRACT.md#advanced-administrator-weight-event-decisions).

### Section reconciliation

F02 uses administrator-configured section weight, with the old environment setting only as a legacy fallback. Configure the destination section before commissioning a sensor. Available and borrowed copies all reserve their registered grams. A physical overload stays in the reading history and advances the message sequence without becoming trustworthy. Remove an unregistered overweight item, cancel its registration, and reconcile from a fresh safe reading. After a sensor fault, an online heartbeat alone cannot authorize a capacity reduction or resume interrupted registration. Restore the inventory, cancel the interrupted registration with `sensor_failure` and reconcile from fresh evidence, even during initial commissioning. For inventories larger than 32, use the paginated checklist and confirm its complete physical set via the count and digest described in the API contract. For cancellation include the physically restored target. For cancellation and restoration retries retain the original reading, confirmation mode, count, digest and inventory snapshot token. Legacy digest-only audits return 409 because they lack complete replay evidence.

After confirming the recorded inventory is physically present, obtain an administrator preview from `GET /api/v1/admin/sections/{sectionId}/reconciliation`. Compare individual copy IDs, review outstanding readings, resolve open weight events separately, and wait for a fresh stable observation from the current sensor. POST the preview's snapshot token, selected reading ID, exact present-copy IDs and reviewed-reading IDs, with explicit physical inventory confirmation. Empty sets are valid. A conflicting preview requires a fresh GET.

A successful confirmation establishes a new baseline and clears the hold. It keeps all readings and events, audits each reading disposition and the confirmed inventory, and leaves copies and loans unchanged. Refresh section, hierarchy, inventory, review and dashboard views after success. The 32-entry reading and event review bounds stay in force. See the [API contract](../../docs/API_CONTRACT.md#administrator-section-reconciliation).

If queued reading evidence exceeds 32 entries, inspect the optional `historicalReview` offer. For each offered batch, review those readings and POST `operation: "review_history"`, the nested snapshot token, and the exact offered reading UUIDs to the same reconciliation endpoint. Each batch audits at most 32 dispositions, preserves the readings, and keeps the section on hold. Refetch after each successful batch or conflict. Once the remaining evidence fits, wait for a stable observation measured and received after the last batch, verify the physical inventory, and submit the normal final confirmation. Protected evidence, open events, and other collection limits still apply.

### Borrowing cancellation

For an erroneous pending or confirmed loan, explicitly hold its original section using the existing administrative Section endpoint. Obtain a fresh stable reading and use the reconciliation preview to verify the exact physical inventory with the loaned copy included. Send the reading, verified copy IDs, confirmation, and reason `incorrect_borrowing` to `POST /api/v1/admin/borrowings/{borrowingId}/cancel`. The copy must be physically present. A copy brought back after a legitimate borrowing uses ordinary return processing.

Cancellation preserves the original loan history and leaves the section on hold. After cancellation, obtain a new reading and reconcile before ordinary weight matching resumes. Refresh borrowing, pending, inventory, section, and reconciliation REST views. See the [API contract](../../docs/API_CONTRACT.md#administrator-borrowing-cancellation).

### Physical book registration

With an effectively online sensor and administrator session, start registration with confirmed physical inventory. For a pristine section, start before sending readings and capture a stable zero observation. For a commissioned section, capture a stable weight consistent with its verified baseline. Use the authenticated completion actions `capture_before`, `placed`, and `finalize` in order, and get a new stable reading after `placed`. Each transition returns the persisted registration detail. A retryable evidence conflict calls for another stable observation.

The session lasts 15 minutes. Expiry preserves the evidence and holds the section for authenticated cancellation. Any authorized administrator can resume an unexpired session or cancel it. Cancellation preserves readings and leaves the section on reconciliation hold. Refresh affected REST resources after finalization or cancellation. See the [API contract](../../docs/API_CONTRACT.md#physical-copy-registration-writes).

### Administrator device corrections and reassignment

`PATCH /api/v1/admin/devices/{deviceId}` accepts a nonempty subset of `sectionId`, `hardwareAddress`, and `sensorId` and returns the existing device projection with 200. It requires administrator Bearer authentication, uncompressed UTF-8 JSON up to 8 KiB, and no query parameters. A valid no-op for a non-retired device adds no audit record.

Effective corrections require an unused logical device outside the running controller scope. The check shares the startup configuration with hardware authentication and fails closed if it is missing or invalid. This covers one backend instance. Before reprovisioning, operators must verify prior assignments are out of use and coordinate every instance. Physical use may be absent from database history. Used devices require the future retirement-and-replacement workflow.

The transaction reauthorizes the administrator and takes the shared weight-resolution lock, then locks affected Bookcases, Shelves, Sections, and finally the Device. Each hierarchy level locks in UUID order. Both shelves and registration states are rechecked. The destination assignment index prevents duplicates. Sensor corrections preserve measurements and baselines and place both affected sections on hold. LED corrections preserve weight state. Deletion checks device audit snapshots for the original assignment. Refresh the device and inventory REST views after saving. See the [complete contract and conflict precedence](../../docs/API_CONTRACT.md#administrator-device-corrections-and-reassignment).

### Administrator section reconciliation hold

`PATCH /api/v1/sections/{sectionId}` accepts only `{"requiresReconciliation":true}`. Send the administrator Bearer token and uncompressed UTF-8 JSON up to 8 KiB, with no query parameters. The 200 response contains `sectionId`, `shelfId`, `position`, `side`, and `requiresReconciliation`. An active registration returns `409 SECTION_REGISTRATION_ACTIVE`, even when the flag is already set.

The service reauthorizes inside the transaction, takes the shared weight-resolution lock, and locks Bookcase, Shelf, and Section in that order. The target Section lock serializes with sensor ingestion and blocks concurrent registration FK references while the state is checked. A changed request writes both persisted snapshots with `section.update` and reason `manual_reconciliation_required`. An eligible no-op adds no audit row.

The existing reconciliation guards defer automatic processing and fresh decisions that require safe weight evidence. Sensor ingestion can continue to record observations and queue readings. The hold itself preserves measurement and baseline provenance, inventory, assignments, and history. Device assignment belongs to Step 6. Reconciliation completion and baseline establishment require a later workflow. The PATCH response provides the hold state to its caller. Public reads keep their current projection, and clients refresh relevant REST resources after success. No SSE notification is emitted. See the [complete contract](../../docs/API_CONTRACT.md#administrator-section-reconciliation-hold).

### Safe bookcase and shelf deletion

The administrator-only DELETE routes accept a resource UUID, no body and no query parameters. They return an empty `204` after commit. Delete a bookcase only after explicitly deleting every shelf. A shelf must have its two expected sections and pass the dependency and commissioning checks. The administrator must verify the physical shelf is unused. The database checks recorded evidence only.

Shelf deletion takes the shared weight-resolution advisory lock after transactional administrator authorization. It then locks Bookcase, Shelf, and Section rows, ordering sections by UUID. Bookcase deletion locks the Bookcase and verifies it has zero shelves. `FOR UPDATE` prevents new foreign-key references from passing while eligibility and deletion are in progress. Existing restrictive foreign keys are the final integrity check. Reassignment and inventory correction features must preserve attributable historical-use evidence on the original section.

Deletion appends before-state audit records with SQL NULL new snapshots. Resource deletes and the audit rows commit together. Refresh the relevant inventory reads after success. See the [deletion contract and conflict precedence](../../docs/API_CONTRACT.md#safe-bookcase-and-shelf-deletion).

### Administrative audit logging

`recordAdminAudit(transaction, authorization, policy, evidence)` inserts one internal audit row through the existing Prisma transaction and returns its generated `auditId`. Start an interactive transaction and call `authorizeAdminTransaction` with the server-owned context from administrator middleware. Reject absent authorization before any business work. The audit writer accepts only that authorization result with the same transaction client and uses the actor captured at authorization. Take applicable domain locks after the administrator lock. Read the previous persisted projection, make the business change, and pass the new persisted projection to the writer. Let any business or audit error escape the transaction callback so PostgreSQL rolls back both writes. The service uses the database default for `createdAt` (PostgreSQL transaction time).

- Define a server-owned policy for each action. Use lower snake case for `entityType` and form `action` as `entity_type.create`, `entity_type.update`, or `entity_type.delete`. The `entityId` is a UUID and must match the identity field in every supplied snapshot.
- Select exact, typed fields from persisted rows using that policy. Creation has SQL NULL for `previousData` and a populated `newData`. Update requires both. Nullable projected fields use JSON null, and JavaScript dates serialize as UTC ISO strings. Each snapshot is limited to 8,192 UTF-8 bytes. Invalid or oversized evidence fails instead of being truncated.
- Use null or a server-allowlisted lower snake case reason code of at most 64 characters. Select the code in trusted application logic. Free-form notes, raw request bodies, passwords and hashes, credentials, authorization headers, tokens and digests, and database connection details must stay out of both snapshots and reasons. Omit borrower names and unnecessary personal data. Use the existing borrowing UUID and appropriate status fields when future audit evidence needs a borrowing reference. Review the provenance of each allowlisted text field. A type check cannot determine whether a text value contains a secret.
- Deletion requires the prior persisted snapshot and SQL NULL as the new value. Reserve `entity_type.archive` for a future soft archive with both persisted snapshots.
- The writer is insert-only. The existing PostgreSQL schema permits a sufficiently privileged role to update, delete, or truncate audit rows. For deployment, separately approve a non-owner runtime role with only the required table privileges, audit insert and the limited read privilege needed for its returned ID. Keep update, delete, and truncate privileges with controlled database authority. Administrative access or future audit retrieval requires its own access policy.
- For operator actions, prefer a durable deployment or operator audit sink with the authenticated operator principal, target administrator ID if known, action, outcome, and timestamp. Use a separate security-event stream for authentication, with an optional verified actor and a separate subject identifier where justified. Unverified attempts can have no actor. For logout, use the verified session actor when available and record the outcome without tokens or digests. If the deployment lacks a durable sink, a separately approved security-event model is needed. Keep this table for authenticated business mutations.

No audit API or SSE event is provided. Future administrative endpoint contracts must specify the exact request, response, validation, authorization, errors, and audit effects before implementation.

## Weight processing

### Measured weight and verified baseline

`Section.currentWeightGrams` and `weightMeasuredAt` represent the latest measured section weight and its time. `baselineWeightGrams`, `baselineVerifiedAt`, and `baselineReadingId` represent a separately reconciled reference for later matching. Unknown values remain `NULL`; a new reading does not automatically advance a baseline. `requiresReconciliation` defaults to `true`. A verified baseline is not proof of physical-copy identity.

The internal `classifyQueuedWeightReading` service takes a Prisma transaction, section ID, and persisted reading ID. It locks the section and then its current active sensor, checks baseline provenance and weight, and returns a signed decimal delta or an explicit blocked reason. Gates cover reconciliation, registration, unresolved events, reading eligibility and assignment, earlier queued or unsafe readings, and sequence and timestamp consistency. A previously accepted reading stays eligible by order rather than by a fresh wall-clock age check. Registration-linked inputs remain out of ordinary detection, and a verified completed registration can supply the baseline through its matching after-reading.

Set `SMART_BOOKSHELF_WEIGHT_NOISE_GRAMS` to a nonnegative plain decimal with up to three fractional digits and nine whole-number digits. The default 5 g is provisional for controlled testing. A delta magnitude at or below that tolerance is `no_change`; larger negative or positive deltas are `possible_removal` or `possible_return`. Copy matching uses a separate tolerance. Classification never moves the baseline or consumes the queue. It is not wired to live ingestion. Event processing must revalidate in the same transaction that writes event and inventory state.

### Internal individual and combination matching

`matchQueuedWeightReading` validates the reading and baseline through the internal classifier, then reads eligible physical copies in the caller's Prisma transaction. It performs no writes. Removal uses available local copies without open loans. Return searches eligible pending and confirmed open loans across all sections, and flags a sole foreign or mixed-section candidate for review. Inconsistent loan and copy state blocks matching. Active registration remains a classification gate.

The matching tolerance is controlled separately by `SMART_BOOKSHELF_WEIGHT_MATCH_GRAMS`, with a provisional 5 g default. The matcher compares exact registered decimals against the absolute classified delta. It enumerates distinct subsets in UUID order and prunes totals above the tolerance band and branches that cannot reach the lower bound. For 350, 450, and 600 g copies, an 800 g decrease matches the first two copies. Adding an 800 g copy makes that decrease ambiguous.

The provisional limits are 24 eligible candidates, 100,000 explored states, and 64 retained matches. Because all copy weights are positive, a copy heavier than the target plus tolerance cannot participate. The resolver excludes these copies from the search while retaining inventory consistency checks. A search exceeding a limit reports `search_limit_exceeded` and retained matches are partial. Complete unmatched and ambiguous results are distinct. These settings, the calibrated matching tolerance, and the installation-wide return comparison policy require team confirmation. See the [matching contract](../../docs/API_CONTRACT.md#phase-4-internal-candidate-matching).

Matching holds the detecting section and sensor locks via classification. The write paths serialize candidate-changing resolutions with the shared advisory lock, recheck affected copies and loans, and scope writes to the original section. Direct and queue-driven returns also lock foreign sections without waiting before checking known foreign evidence. Live ingestion leaves matching and resolution to explicitly invoked processing.

### Internal atomic removal resolution

`resolveUniqueRemoval` takes a section ID and a persisted reading ID. It locks that section, its active sensor, the reading, and the section's full copy and borrowing set in deterministic UUID order. It runs matching under those locks and rechecks the winning copies. If inventory is busy it defers without writes, which avoids waiting on a copy lock held by Locate while retaining the section lock. Future inventory, borrowing, and registration writers must use the section-first protocol.

A complete unique removal commits the resolved event, one confirmed association and one pending borrowing per copy, copy status updates, the processed reading, and its measured weight as the new verified baseline together. Borrowing removal time is the measurement time. Event and baseline verification timestamps are the server resolution time. A future-skewed measurement defers until the server can verify it without assigning a future timestamp. The latest observed weight and timestamp are preserved, including a newer queued observation.

A successful retry returns the original event and copy IDs as `already_resolved` after checking the persisted history. Ambiguity, incomplete searches, returns and blocked readings leave records unchanged when presented to the removal resolver. See the [atomic removal contract](../../docs/API_CONTRACT.md#phase-4-internal-unique-removal-resolution).

### Internal atomic return resolution

`resolveUniqueReturn` accepts a persisted reading only when a complete installation-wide search yields one original-section combination. Each existing loan must agree with the copy's status and have a resolved removal event in the detecting section with a confirmed association for that copy. Foreign, mixed-section, ambiguous and incomplete matches remain unresolved.

Confirmed loans close as `returned`; pending loans close as `returned_unconfirmed`. Both retain their original borrower data and removal history. Copies become `available` without changing assignments. One transaction writes the return event, all confirmed associations, the loan closures, copy updates, processed reading, and measured baseline. Measurement time becomes `returnedAt` only if it follows removal and confirmation. A newer stable observation remains intact. Historical retries use `returnEventId` and leave any later loan alone.

Both resolvers take advisory lock `(170024, 5)` before section, sensor, reading, copy and borrowing locks. This coordinates installation-wide candidate-set changes. Advisory lock waits are limited to two seconds, while local inventory locks use NOWAIT to avoid waiting on Locate. Ordinary ingestion and inventory reads do not take the advisory lock. Borrower confirmation and candidate selection already follow this protocol. Future registration and administrative writers that affect detection eligibility must use it as well.

Return and removal resolution remain internal. Database write coordination does not order physical events from different sections. An unresolved or not-yet-processed removal may hide a competing return candidate, so live processing remains disabled. See the [atomic return contract](../../docs/API_CONTRACT.md#phase-4-internal-unique-original-section-return-resolution).

### Internal unresolved event persistence

`recordUnresolvedWeightEvent` uses the same transaction, advisory lock, classifier and matcher as the resolvers. It records complete ambiguous removals as `awaiting_candidate_selection`, complete unmatched changes as `unmatched`, and ambiguous returns, wrong-section return candidates, and incomplete searches as `awaiting_admin_resolution`. Blocked, insignificant, or uniquely resolvable readings do not create an unresolved event. A matching baseline or continuity problem must be resolved separately.

Complete matches retain nested candidate summaries in deterministic order. Return candidates include the original section ID for review. Unmatched and incomplete searches store empty lists. The event stores the selected measured weight and exact delta, with a server detection time and null resolution time. The reading becomes `processed` to indicate durable detection. Event resolution and confirmed copy associations are separate. A verified retry preserves the event ID, evidence, and timestamps. The transaction preserves inventory, borrowings, observations, and the verified baseline.

Later stable readings still queue, and the unresolved event blocks matching. Phase 5 introduced public candidate selection. Phase 6 added authenticated administrative resolution. See the [unresolved event contract](../../docs/API_CONTRACT.md#phase-4-internal-unresolved-event-persistence).

### Internal ordered queue processing

Use `processWeightQueue({ sectionIds, limit })` explicitly in a controlled backend run. The default budget is 20 committed readings and the maximum is 100. The processor visits sorted section UUIDs and handles one queued sensor sequence per transaction. An unresolved event, invalid baseline, unsafe sequence, registration or contention stops the affected section for that invocation. Independent selected sections may continue. A transient failure rolls back only its current reading. Resume after an operator establishes a valid verified anchor and resolves the outstanding conditions. Merely deleting an unresolved event leaves meaningful processed evidence beyond that anchor and blocks replay.

With an initial 1,400 g verified baseline and available 350 g, 450 g and 600 g copies, sequences 41–43 at 1,050 g, 600 g and 950 g remove the first two copies and return the first. The final baseline is 950 g, with one open borrowing and one returned unconfirmed. Newer observations remain untouched. Insignificant readings are processed without events and leave the baseline fixed so accumulated drift remains detectable.

Before committing a unique local return, the processor checks the other sections for evidence that could hide a competing removal. Under the existing locks, a foreign stream can be shown non-conflicting when the normal classifier sees only unchanged readings or the complete matcher proves an independent original-section return followed by unchanged readings. The entire tail is checked against one fixed weight. It is not limited by the queue's per-invocation budget. The proof leaves the foreign stream untouched, so run the ordinary queue again for any remaining readings. Address genuine evidence conflicts through the existing review and reconciliation workflow. Delayed reports can still arrive after commit. Live ingestion remains disconnected from the processor pending hardware agreement on clock, ordering, delivery recovery and progress guarantees. See the [ordered processing contract](../../docs/API_CONTRACT.md#phase-4-internal-ordered-queue-processing).

### Application responsibilities and remaining integration work

Database constraints alone cannot enforce every workflow. The application handles the following responsibilities.

- Enforcing exactly two sections per shelf. Unique position/side constraints do not prevent a shelf from having fewer sections.
- Validate that the selected baseline reading is stable, fresh, from the correct section and sensor, and agrees with the stored baseline weight. Validate reading, event, section, and copy associations in the same transaction that changes inventory or advances the baseline.
- Section-level transactional locking for matching, registration, and reconciliation.
- The controlled queue uses the matcher and supports administrative reconciliation. Live queue activation remains an integration task.
- Borrowing creation, mandatory-name confirmation, return/cancellation processing, and copy-status transitions.
- Registration lifecycle and baseline initialization/advancement; reconciliation procedures.
- Device authentication and provisioning, command delivery, acknowledgement, idempotency and expiry processing.
- Transactional administrative corrections with allowlisted audit snapshots.

Remaining integration and deployment tasks include the following.

- Confirm device and sensor identity and the scope of sequence numbers across device restarts and replacement. Test freshness, ordering, and replay handling using the agreed rules. The database deduplicates a repeated message ID for one device; equal sequences with distinct message IDs are possible.
- Enforce append-only audit history through runtime permissions or SQL protections.
- Before deployment, provision a least-privilege application role separately from database bootstrap and migration authority. The local Compose bootstrap role is a superuser.

The backend uses SSE for frontend notifications and authenticated HTTP REST for controllers. MQTT was a design proposal. Verify device identity and sequence persistence on physical hardware during integration. The API contract distinguishes implemented notification behavior from later proposals.
