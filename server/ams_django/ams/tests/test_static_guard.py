"""Unit tests for the Django static-file guard (parity with the .NET guard)."""

import unittest

try:
    from ams.views import _is_blocked_path
except Exception:  # pragma: no cover - Django missing in a minimal env
    _is_blocked_path = None


@unittest.skipIf(_is_blocked_path is None, "Django is not installed")
class StaticGuardTests(unittest.TestCase):
    def test_blocks_backend_sources_and_secrets(self):
        for path in (
            "server/AMS.API/appsettings.json",
            "server/ams_django/.env",
            "database/AMS-TEST.sql",
            ".git/config",
            ".env",
        ):
            self.assertTrue(_is_blocked_path(path), path)

    def test_blocks_database_backups(self):
        for path in (
            "SQL-DB-Backup/AMS-Test-20261208-120000.bak",
            "sql-db-backup/x.bak",
            "somewhere/dump.BAK",
        ):
            self.assertTrue(_is_blocked_path(path), path)

    def test_allows_frontend_assets(self):
        for path in ("index.html", "js/app.js", "css/main.css", "pages/assets.html"):
            self.assertFalse(_is_blocked_path(path), path)

    def test_normalises_leading_slash_and_backslash(self):
        self.assertTrue(_is_blocked_path("/server/secret"))
        self.assertTrue(_is_blocked_path("server\\secret"))
        self.assertFalse(_is_blocked_path("/index.html"))


if __name__ == "__main__":
    unittest.main()
