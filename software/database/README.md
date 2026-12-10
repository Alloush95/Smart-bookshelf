# Local PostgreSQL development database

This directory contains the local PostgreSQL 17 development environment. The Compose service starts an empty database; it does not create application tables, migrations, or seed data.

## Start

From PowerShell at the repository root:

```powershell
Set-Location software\database
Copy-Item .env.example .env
```

Edit `.env` and replace the password placeholder with a strong, locally generated password. `.env` is ignored by Git; do not commit it or share its contents.

Start PostgreSQL and check its health:

```powershell
docker compose up -d
docker compose ps
docker compose exec postgres pg_isready -U smart_bookshelf_user -d smart_bookshelf
```

The database is published on `127.0.0.1:5432` only. Use the database name, user, and password from the local `.env` when configuring a client.

## Stop

```powershell
docker compose down
```

This stops and removes the Compose container but preserves the named `postgres_data` volume for the next start. Do not use the `--volumes` option when stopping if you want to retain database files.
