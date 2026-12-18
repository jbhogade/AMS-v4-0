# SQL Server instance auto-detect (removed)

Status: removed with the legacy backend. This feature no longer exists.

## What it did

On API startup, probe `Server=` from the config file, then `.\SQLEXPRESS`,
`localhost\SQLEXPRESS`, and `localhost`. Use the first instance that answers,
and rewrite only `Server=` in the config file when it differs. If none answer,
the file is left unchanged and login stays 503.

## Current behavior

The Django backend reads `AMS_DB_SERVER` from `.env`; there is no startup
instance probe or config-file rewrite. If SQL Server is unreachable, login
stays 503 as before.
