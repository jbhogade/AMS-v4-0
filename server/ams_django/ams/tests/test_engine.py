"""Unit tests for the collection engine (no database required)."""

import unittest

from ams.db import (
    ALLOWED_KEYS,
    TABLE_DEFS,
    KEY_INDEX,
    KNOWN_USER_ROLES,
    ColumnDef,
    TableDef,
    _full_name_compute,
    _base_mobile_display_id,
    _mobile_history_reason,
    build_mobile_history_record,
    is_valid_user_role,
    AmsDb,
)

DB = AmsDb(
    "DRIVER={ODBC Driver 18 for SQL Server};SERVER=localhost;DATABASE=AMS-v4-0;"
    "TrustServerCertificate=yes;Connection Timeout=3"
)


class RegistryTests(unittest.TestCase):
    def test_expected_collection_keys(self):
        expected = {
            "assets", "employees", "assetTypes", "assetMakes", "assetCategories",
            "sites", "departments", "designations", "vendors", "consumables",
            "spareParts", "accessories", "mobiles", "company", "roleAccess", "accessRights",
            "reportPrefs", "users", "exitRecords", "consumableLog", "sparePartLog",
            "simCards", "simOperators", "simPlans", "consumableCategories",
            "consumableUnits", "sparePartCategories", "vendorCategories", "printTerms",
            "assignmentEvents", "mobileHistory", "activityLog", "notifications", "portalPrefs",
        }
        self.assertEqual(ALLOWED_KEYS, expected)
        self.assertEqual(len(TABLE_DEFS), len(expected))
        for d in TABLE_DEFS:
            self.assertIsNotNone(KEY_INDEX.get(d.key))

    def test_document_collections_have_fixed_keys(self):
        for key in ("company", "roleAccess", "reportPrefs", "accessRights", "portalPrefs"):
            d = KEY_INDEX[key]
            self.assertTrue(d.is_document)
            self.assertIsNotNone(d.fixed_key)

    def test_log_collections_have_no_key_field(self):
        for key in ("consumableLog", "sparePartLog", "assignmentEvents", "mobileHistory", "activityLog", "notifications"):
            self.assertIsNone(KEY_INDEX[key].key_field)

    def test_assignment_columns_promoted(self):
        asset_cols = {c.sql for c in KEY_INDEX["assets"].columns}
        mobile_cols = {c.sql for c in KEY_INDEX["mobiles"].columns}
        sim_cols = {c.sql for c in KEY_INDEX["simCards"].columns}
        event_cols = {c.sql for c in KEY_INDEX["assignmentEvents"].columns}
        log_cols = {c.sql for c in KEY_INDEX["activityLog"].columns}
        self.assertIn("assigned_to_subordinate", asset_cols)
        self.assertIn("assigned_date", asset_cols)
        self.assertIn("assigned_to_subordinate", mobile_cols)
        self.assertIn("assigned_date", mobile_cols)
        self.assertIn("assigned_to_subordinate", sim_cols)
        self.assertIn("item_kind", event_cols)
        self.assertIn("item_key", event_cols)
        self.assertIn("log_time", log_cols)
        self.assertIn("message", log_cols)

    def test_employees_table_has_site_column(self):
        cols = {c.sql for c in KEY_INDEX["employees"].columns}
        self.assertIn("site", cols)
        self.assertIn("department", cols)
        self.assertIn("status", cols)
        self.assertIn("emp_id_company", cols)

    def test_promoted_form_columns(self):
        self.assertIn("purchase_site", {c.sql for c in KEY_INDEX["assets"].columns})
        self.assertIn("purchase_site", {c.sql for c in KEY_INDEX["mobiles"].columns})
        self.assertIn("remarks", {c.sql for c in KEY_INDEX["simCards"].columns})
        self.assertIn("vendor", {c.sql for c in KEY_INDEX["consumables"].columns})
        self.assertIn("vendor", {c.sql for c in KEY_INDEX["spareParts"].columns})
        self.assertIn("log_type", {c.sql for c in KEY_INDEX["consumableLog"].columns})
        self.assertIn("asset_base_id", {c.sql for c in KEY_INDEX["sparePartLog"].columns})
        self.assertIn("linked_employee", {c.sql for c in KEY_INDEX["users"].columns})
        self.assertIn("hr_admin_contact", {c.sql for c in KEY_INDEX["company"].columns})

    def test_asset_makes_typed_by_type(self):
        d = KEY_INDEX["assetMakes"]
        self.assertEqual(d.key_field, "makeCode")
        cols = {c.sql for c in d.columns}
        self.assertIn("make_code", cols)
        self.assertIn("asset_type", cols)
        self.assertIn("name", cols)

    def test_asset_type_category_and_used_on(self):
        type_cols = {c.sql for c in KEY_INDEX["assetTypes"].columns}
        self.assertIn("category", type_cols)
        cat_cols = {c.sql for c in KEY_INDEX["assetCategories"].columns}
        self.assertIn("used_on", cat_cols)


class ColumnValueTests(unittest.TestCase):
    def test_full_name_compute_prefers_name(self):
        self.assertEqual(_full_name_compute({"name": "Ravi Kumar", "firstName": "Ravi"}), "Ravi Kumar")

    def test_full_name_compute_parts(self):
        rec = {"firstName": "John", "middleName": "Q", "lastName": "Public"}
        self.assertEqual(_full_name_compute(rec), "John Q Public")

    def test_full_name_compute_blank(self):
        self.assertIsNone(_full_name_compute({}))
        self.assertIsNone(_full_name_compute({"firstName": "  "}))

    def test_string_column_extraction(self):
        col = ColumnDef("name", "name")
        self.assertEqual(DB._column_value({"name": "Printer"}, col), "Printer")
        self.assertIsNone(DB._column_value({}, col))
        self.assertIsNone(DB._column_value({"name": None}, col))

    def test_int_column_extraction(self):
        col = ColumnDef("qty", "qty", type="int")
        self.assertEqual(DB._column_value({"qty": 5}, col), 5)
        self.assertIsNone(DB._column_value({"qty": "abc"}, col))
        self.assertIsNone(DB._column_value({"qty": None}, col))

    def test_bit_column_extraction(self):
        col = ColumnDef("active", "active", type="bit")
        self.assertIs(DB._column_value({"active": True}, col), True)
        self.assertIs(DB._column_value({"active": False}, col), False)
        self.assertIs(DB._column_value({"active": "true"}, col), True)
        self.assertIsNone(DB._column_value({}, col))

    def test_numeric_string_coercion(self):
        col = ColumnDef("vendor_id", "vendorId")
        self.assertEqual(DB._column_value({"vendorId": 42}, col), "42")


class RecordKeyTests(unittest.TestCase):
    def test_uses_key_field(self):
        d = TableDef("assets", "ams_assets", key_field="id")
        self.assertEqual(DB._resolve_record_key({"id": "AST-001"}, d), "AST-001")

    def test_blank_key_field_generates(self):
        d = TableDef("assets", "ams_assets", key_field="id")
        key = DB._resolve_record_key({"id": ""}, d)
        self.assertEqual(len(key), 32)

    def test_log_entries_generate_keys(self):
        d = TableDef("consumableLog", "ams_consumable_log", key_field=None)
        key = DB._resolve_record_key({"note": "x"}, d)
        self.assertEqual(len(key), 32)


class UserRoleTests(unittest.TestCase):
    def test_known_roles_are_valid(self):
        for role in KNOWN_USER_ROLES:
            self.assertTrue(is_valid_user_role(role))

    def test_truncated_and_blank_roles_are_rejected(self):
        for role in ("S", "s", "", None, "Root", "Supreme"):
            self.assertFalse(is_valid_user_role(role))


class MobileHistoryTests(unittest.TestCase):
    def test_collection_promotes_event_columns(self):
        d = KEY_INDEX["mobileHistory"]
        self.assertEqual(d.table, "ams_mobile_history")
        self.assertIsNone(d.key_field)
        cols = {c.sql for c in d.columns}
        for expected in ("event_date", "action", "mobile_id", "display_id",
                         "ams_asset_id", "assigned_to", "emp_id", "emp_name",
                         "status_after", "reason", "note", "source",
                         "actor_username", "actor_role"):
            self.assertIn(expected, cols)
        # every promoted column maps to a real record field except computed ones
        for col in d.columns:
            self.assertTrue(col.json, f"column {col.sql} has no json field mapping")

    def test_base_display_id_prefers_explicit_display_id(self):
        self.assertEqual(_base_mobile_display_id({"displayId": "MOB00002", "id": "MOB00002HODEPT"}), "MOB00002")

    def test_base_display_id_strips_computed_suffix(self):
        self.assertEqual(_base_mobile_display_id({"id": "MOB00002HODEPT"}), "MOB00002")
        self.assertEqual(_base_mobile_display_id({"id": "LT00007"}), "LT00007")
        self.assertEqual(_base_mobile_display_id({}), "")

    def test_reason_parsed_after_reason_marker(self):
        self.assertEqual(_mobile_history_reason("Reason: Damaged / Faulty - screen", ""), "Damaged / Faulty - screen")

    def test_bare_or_empty_reason_is_none(self):
        self.assertIsNone(_mobile_history_reason("Reason: ", ""))
        self.assertIsNone(_mobile_history_reason("", ""))
        self.assertIsNone(_mobile_history_reason("Reason:   -  ", ""))

    def test_reason_falls_back_to_plain_note(self):
        self.assertEqual(_mobile_history_reason("screen dead", ""), "screen dead")

    def test_history_record_shape(self):
        mobile = {
            "id": "MOB00004HODEPT", "displayId": "MOB00004", "amsAssetId": "AMS-MOB-4",
            "status": "Replaced", "assignedTo": None,
        }
        hist = {
            "date": "2026-03-15", "action": "Replaced by MOB00005",
            "note": "Reason: Damaged / Faulty - screen broken",
            "empId": "00001", "empName": "Alice Admin", "empDept": "IT",
            "assetIdFull": "MOB00004HODEPT", "statusLabel": "Replaced",
        }
        rec = build_mobile_history_record(mobile, hist)
        self.assertEqual(rec["mobileId"], "MOB00004")
        self.assertEqual(rec["displayId"], "MOB00004")
        self.assertEqual(rec["date"], "2026-03-15")
        self.assertEqual(rec["action"], "Replaced by MOB00005")
        self.assertEqual(rec["reason"], "Damaged / Faulty - screen broken")
        self.assertEqual(rec["note"], "Reason: Damaged / Faulty - screen broken")
        self.assertEqual(rec["statusLabel"], "Replaced")
        self.assertEqual(rec["assetIdFull"], "MOB00004HODEPT")
        self.assertEqual(rec["source"], "history")
        self.assertIsNone(rec["assignedToSubordinate"])

    def test_history_record_status_falls_back_to_mobile_status(self):
        rec = build_mobile_history_record({"id": "MOB00008", "status": "Not Working"}, {"action": "Not Working"})
        self.assertEqual(rec["statusLabel"], "Not Working")
        self.assertEqual(rec["mobileId"], "MOB00008")

    def test_history_record_accessories_list_joined(self):
        rec = build_mobile_history_record({"id": "MOB00002"}, {"action": "Assigned", "accessories": ["Charger", "Cover"]})
        self.assertEqual(rec["accessories"], "Charger, Cover")

    def test_history_record_tolerates_non_dict_input(self):
        rec = build_mobile_history_record(None, None)
        self.assertEqual(rec["action"], "")
        self.assertEqual(rec["mobileId"], "")
        self.assertIsNone(rec["reason"])


if __name__ == "__main__":
    unittest.main()
