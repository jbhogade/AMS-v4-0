# AMS-Django (Django backend)

Behavioral twin of `server/AMS.API` (.NET), sharing the same SQL Server
`AMS-v4-0` database. Runs side-by-side with the .NET API and serves the
unchanged AMS-v4-0 frontend same-origin.

> **On Windows?** Follow [`SETUP-WINDOWS.md`](SETUP-WINDOWS.md) for the full
> software list and step-by-step process. HTTP: `run-django.bat`. HTTPS:
> `run-django-https.bat`.

## Setup

From this folder (`server/ams_django`):

```bash
# Create a virtual environment
python -m venv venv

# Activate it (Windows)
venv\Scripts\activate

# Activate it (Linux / macOS)
# source venv/bin/activate

python -m pip install --upgrade pip
pip install -r requirements.txt

# Windows
copy .env.example .env

# Linux / macOS
# cp .env.example .env
```

Edit `.env` (`AMS_DB_SERVER`, driver, optional SQL auth). System dependency
on Debian/Ubuntu: Microsoft ODBC Driver 18 for SQL Server + `unixodbc-dev`.

## Run

```bash
python manage.py migrate              # ODBC Driver 18: TrustServerCertificate via extra_params
python manage.py initdb               # optional: create/seed the database
```

### HTTP

`runserver` is HTTP only (`runserver_plus` is not installed). From VS Code
or any terminal:

```bash
run-django.bat
python manage.py runserver
python manage.py runserver 0.0.0.0:8010
```

`0.0.0.0` is only the bind address. Do not put it in the browser. Open
**http://127.0.0.1:8010/** on this PC, or **http://YOUR_LAN_IP:8010/** from
other devices (`ipconfig` -> IPv4 Address). Allow the port in Windows Firewall.

### HTTPS

HTTPS cannot use `manage.py runserver`. From VS Code, use uvicorn (or
`run-django-https.bat`). Stop HTTP first if that port is already in use.
`make_https_cert.py` creates `cert.pem` / `key.pem` if they are missing
(includes this PC's LAN IPs). Recreate after an IP change:

```bash
python make_https_cert.py --force
```

```bash
run-django-https.bat
run-django-https.bat 0.0.0.0:8010
python make_https_cert.py
python -m uvicorn ams_django.asgi:application --host 0.0.0.0 --port 8010 --ssl-certfile cert.pem --ssl-keyfile key.pem
```

Open **https://127.0.0.1:8010/** on this PC, or **https://YOUR_LAN_IP:8010/**
from other devices (not `https://0.0.0.0:8010`). The browser will warn on
the self-signed cert; click Advanced, then Continue.

Startup is lazy: the first request runs the idempotent bootstrap (create
database, schema, seed users, migrate legacy collections, seed lookups), so the
server works even if `database/Setup-AMS-v4-0.bat` was never run. Logs a warning
and serves API errors as 503 if SQL Server is unreachable.

## Configuration (env vars)

| Variable | Default | Meaning |
|---|---|---|
| `AMS_DB_SERVER` | `localhost` | SQL Server host |
| `AMS_DB_NAME` | `AMS-v4-0` | database name |
| `AMS_DB_DRIVER` | `ODBC Driver 18 for SQL Server` | ODBC driver name (use `ODBC Driver 17 for SQL Server` if that's what's installed) |
| `AMS_DB_USER` / `AMS_DB_PASSWORD` | (empty) | SQL auth; unset => trusted connection |
| `AMS_DB_TRUST_CERT` | `yes` | `TrustServerCertificate` |
| `AMS_DB_CONNECT_TIMEOUT` | `15` | login timeout (seconds) |
| `AMS_JWT_KEY` | .NET default | HS256 signing key (must match .NET if you want tokens to be interchangeable) |
| `AMS_JWT_ISSUER` / `AMS_JWT_AUDIENCE` | `AMS-API` / `AMS-App` | JWT iss/aud |
| `AMS_JWT_EXPIRY_MINUTES` | `480` | token lifetime |
| `AMS_ALLOWED_HOSTS` | `*` | comma-separated allowed hosts |
| `AMS_DJANGO_SECRET_KEY` | dev default | Django secret |

## Tests

```bash
python -m unittest discover -s ams/tests -t .   # unit tests always run;
                                                # DB integration tests skip when
                                                # AMS-v4-0 is unreachable
```

## Notes

- No ORM models / migrations: the collection engine is raw SQL
  (`ams/db.py`), an exact port of `AmsDb.cs`. `runserver` is overridden to skip
  the migration check so the server starts when SQL Server is down.
- Passwords use Argon2id (PHC string, byte-compatible with the .NET
  `HashUtils`). Legacy PBKDF2-SHA256 rows still verify, so existing
  `ams_users` rows work in both backends.
- Keep the schema DDL in `ams/db.py` in sync with `database/AMS-v4-0.sql` and
  `AmsDb.cs`.
