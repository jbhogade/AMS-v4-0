"""Unit tests for the SQL database backup helpers (parity with the .NET API).

These tests do not touch a real SQL Server; they verify the folder-access
plumbing (icacls grant/revoke) and the service-account fallback, which is the
part that previously failed when copying out of SQL Server's Program Files
Backup folder.
"""

import unittest
from unittest import mock

try:
    from ams.db import AmsDb
except Exception:  # pragma: no cover - Django/pyodbc missing in a minimal env
    AmsDb = None


@unittest.skipIf(AmsDb is None, "Django/pyodbc is not installed")
class BackupFolderAccessTests(unittest.TestCase):
    def test_grant_uses_modify_ace_inherited_to_children(self):
        with mock.patch.object(AmsDb, "_run_icacls") as run:
            AmsDb._grant_folder_access(r"C:\proj\SQL-DB-Backup", r"NT SERVICE\MSSQL$SQLEXPRESS")
        run.assert_called_once()
        args = run.call_args[0]
        self.assertEqual(args[1], "/grant")
        self.assertEqual(args[2], r"NT SERVICE\MSSQL$SQLEXPRESS:(OI)(CI)M")

    def test_revoke_removes_the_account(self):
        with mock.patch.object(AmsDb, "_run_icacls") as run:
            AmsDb._revoke_folder_access(r"C:\proj\SQL-DB-Backup", r"NT SERVICE\MSSQL$SQLEXPRESS")
        run.assert_called_once()
        args = run.call_args[0]
        self.assertEqual(args[1], "/remove")
        self.assertEqual(args[2], r"NT SERVICE\MSSQL$SQLEXPRESS")

    def test_service_account_falls_back_to_virtual_account(self):
        conn = mock.MagicMock()
        cur = conn.cursor.return_value
        # First query (dm_server_services) raises; second (InstanceName) returns.
        cur.execute.side_effect = [Exception("no view server state"), None]
        cur.fetchone.side_effect = [("SQLEXPRESS",)]
        account = AmsDb._try_get_sql_service_account(conn)
        self.assertEqual(account, r"NT SERVICE\MSSQL$SQLEXPRESS")

    def test_service_account_default_instance(self):
        conn = mock.MagicMock()
        cur = conn.cursor.return_value
        cur.execute.side_effect = [Exception("no view server state"), None]
        cur.fetchone.side_effect = [(None,)]
        account = AmsDb._try_get_sql_service_account(conn)
        self.assertEqual(account, r"NT SERVICE\MSSQLSERVER")

    def test_service_account_returns_none_when_unresolvable(self):
        conn = mock.MagicMock()
        cur = conn.cursor.return_value
        cur.execute.side_effect = Exception("boom")
        self.assertIsNone(AmsDb._try_get_sql_service_account(conn))


if __name__ == "__main__":
    unittest.main()
