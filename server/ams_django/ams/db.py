"""Raw-SQL engine for AMS-v4-0. Schema DDL, the collection registry, wholesale
replace preserving row_id order, duplicate-key detection, seed users/lookups
and legacy migration all run against the SQL Server database.
"""

import hashlib
import json
import logging
import os
import re
import uuid
from datetime import datetime

import pyodbc

import ams.crypto as crypto

logger = logging.getLogger(__name__)

KNOWN_USER_ROLES = (
    "Standard User",
    "Viewer (Read-Only)",
    "Admin",
    "Super Root",
    "Supreme Root",
)


def is_valid_user_role(role):
    return bool(role) and role in KNOWN_USER_ROLES


def _looks_like_real_secret(value):
    """A real hash is an Argon2id PHC string or hex; a real salt is hex.
    AMS-v4-0.sql placeholders look like ``<hash-set-by-api>``."""
    if not value or str(value).startswith("<"):
        return False
    if str(value).startswith("$argon2id$"):
        return True
    try:
        bytes.fromhex(str(value))
        return True
    except ValueError:
        return False


REPAIR_TRUNCATED_ROLES_SQL = """
IF OBJECT_ID(N'dbo.ams_users', N'U') IS NOT NULL
   AND OBJECT_ID(N'dbo.ams_user_profiles', N'U') IS NOT NULL
BEGIN
    UPDATE u
    SET u.role = restored.full_role
    FROM dbo.ams_users u
    CROSS APPLY (
        SELECT TOP (1) candidate AS full_role
        FROM (
            SELECT p.role AS candidate
            FROM dbo.ams_user_profiles p
            WHERE p.record_key = u.username OR p.username = u.username
            UNION ALL
            SELECT JSON_VALUE(p.data_json, '$.role')
            FROM dbo.ams_user_profiles p
            WHERE (p.record_key = u.username OR p.username = u.username)
              AND p.data_json IS NOT NULL
              AND ISJSON(p.data_json) = 1
        ) src
        WHERE candidate IN (N'Standard User', N'Viewer (Read-Only)', N'Admin', N'Super Root', N'Supreme Root')
    ) restored
    WHERE u.role NOT IN (N'Standard User', N'Viewer (Read-Only)', N'Admin', N'Super Root', N'Supreme Root');

    UPDATE p
    SET p.role = u.role,
        p.data_json = CASE
            WHEN p.data_json IS NOT NULL AND ISJSON(p.data_json) = 1
            THEN JSON_MODIFY(p.data_json, '$.role', u.role)
            ELSE p.data_json
        END
    FROM dbo.ams_user_profiles p
    INNER JOIN dbo.ams_users u ON p.record_key = u.username OR p.username = u.username
    WHERE ISNULL(p.role, N'') NOT IN (N'Standard User', N'Viewer (Read-Only)', N'Admin', N'Super Root', N'Supreme Root')
      AND u.role IN (N'Standard User', N'Viewer (Read-Only)', N'Admin', N'Super Root', N'Supreme Root');
END
"""

MOBILE_HISTORY_SOURCE = "history"


def _base_mobile_display_id(rec):
    """Mirror of frontend amsBaseDisplayId(): displayId, else the leading
    letters+digits prefix of id (e.g. MOB00002 from MOB00002HODEPT)."""
    if not isinstance(rec, dict):
        return ""
    display_id = rec.get("displayId")
    if isinstance(display_id, str) and display_id.strip():
        return display_id.strip()
    raw_id = rec.get("id")
    if isinstance(raw_id, str) and raw_id.strip():
        m = re.match(r"^[A-Za-z]+\d+", raw_id.strip())
        return m.group(0) if m else raw_id.strip()
    return ""


def _mobile_history_reason(note, remarks):
    """Extract the text after 'Reason:' from a note/remarks pair (None when
    missing or empty). Mirrors amsMobileReportReasonFromText()."""
    raw = str(note or "").strip() or str(remarks or "").strip()
    if not raw:
        return None
    m = re.search(r"Reason\s*:\s*(.*)$", raw, re.IGNORECASE)
    val = (m.group(1) if m else raw).strip()
    if not val or re.fullmatch(r"[-|.\s]*", val) or re.match(r"Reason\s*:", val, re.IGNORECASE):
        return None
    return val[:500]


def _accessories_text(value):
    if isinstance(value, list):
        return ", ".join(str(v) for v in value if v)
    return str(value) if value else ""


def build_mobile_history_record(mobile, hist):
    """Shape one history event the way the frontend's mobileHistory
    collection expects (js/dummy-data.js amsMobileHistoryRecord)."""
    mobile = mobile if isinstance(mobile, dict) else {}
    hist = hist if isinstance(hist, dict) else {}
    base_id = _base_mobile_display_id(mobile)
    note = hist.get("note") or ""
    remarks = hist.get("remarks") or ""
    f = lambda v: str(v) if v is not None else ""
    return {
        "mobileId": base_id,
        "displayId": f(mobile.get("displayId")) or base_id,
        "amsAssetId": f(mobile.get("amsAssetId")),
        "date": f(hist.get("date")),
        "action": f(hist.get("action")),
        "assignedTo": f(mobile.get("assignedTo") or hist.get("assignedTo")),
        "empId": f(hist.get("empId")),
        "empName": f(hist.get("empName")),
        "empDept": f(hist.get("empDept")),
        "assignedToSubordinate": hist.get("assignedToSubordinate") or None,
        "assignedSubText": hist.get("assignedSubText") or None,
        "accessories": _accessories_text(hist.get("accessories")),
        "statusLabel": f(hist.get("statusLabel") or mobile.get("status")),
        "assetIdFull": f(hist.get("assetIdFull") or mobile.get("id")),
        "note": f(note),
        "remarks": f(remarks),
        "reason": _mobile_history_reason(note, remarks),
        "source": MOBILE_HISTORY_SOURCE,
        "actorUsername": "",
        "actorRole": "",
    }


# ---------------------------------------------------------------------------
# Idempotent DDL (tables, indexes and the EnsureSchemaAsync ALTER guards)
# ---------------------------------------------------------------------------

SCHEMA_TABLES_SQL = """
IF OBJECT_ID(N'dbo.ams_users', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_users (
        username        NVARCHAR(100)  NOT NULL PRIMARY KEY,
        password_hash   NVARCHAR(256)  NOT NULL,
        password_salt   NVARCHAR(64)   NOT NULL,
        role            NVARCHAR(50)   NOT NULL,
        linked_employee NVARCHAR(100)  NULL,
        email           NVARCHAR(200)  NULL,
        remarks         NVARCHAR(500)  NULL,
        active          BIT            NOT NULL DEFAULT 1,
        display_name    NVARCHAR(200)  NULL,
        contact_no      NVARCHAR(50)   NULL,
        address         NVARCHAR(500)  NULL,
        dob             NVARCHAR(20)   NULL,
        gender          NVARCHAR(20)   NULL,
        site            NVARCHAR(200)  NULL,
        token_version   INT            NOT NULL DEFAULT 0,
        must_change_password BIT       NOT NULL DEFAULT 0
    );
END;

IF OBJECT_ID(N'dbo.ams_password_history', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_password_history (
        id             INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        username       NVARCHAR(100)  NOT NULL,
        password_hash  NVARCHAR(256)  NOT NULL,
        password_salt  NVARCHAR(100)  NOT NULL,
        set_at         DATETIME2      NOT NULL DEFAULT SYSUTCDATETIME()
    );
END;

IF OBJECT_ID(N'dbo.ams_security_log', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_security_log (
        log_id      BIGINT IDENTITY(1,1) NOT NULL,
        event_time  DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        event_type  NVARCHAR(50)  NOT NULL,
        username    NVARCHAR(100) NULL,
        actor       NVARCHAR(100) NULL,
        detail      NVARCHAR(500) NULL,
        ip_address  NVARCHAR(64)  NULL,
        CONSTRAINT PK_ams_security_log PRIMARY KEY (log_id)
    );
END;

IF OBJECT_ID(N'dbo.ams_error_log', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_error_log (
        error_id       BIGINT IDENTITY(1,1) NOT NULL,
        error_time     DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        source         NVARCHAR(20)  NOT NULL,
        level          NVARCHAR(20)  NOT NULL,
        category       NVARCHAR(50)  NOT NULL,
        page           NVARCHAR(200) NULL,
        actor_role     NVARCHAR(50)  NOT NULL,
        actor_username NVARCHAR(100) NULL,
        endpoint       NVARCHAR(200) NULL,
        message        NVARCHAR(1000) NOT NULL,
        detail         NVARCHAR(MAX) NULL,
        ip_address     NVARCHAR(64)  NULL,
        CONSTRAINT PK_ams_error_log PRIMARY KEY (error_id)
    );
END;

IF OBJECT_ID(N'dbo.ams_user_sessions', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_user_sessions (
        jti         NVARCHAR(64)  NOT NULL PRIMARY KEY,
        username    NVARCHAR(100) NOT NULL,
        expires_at  DATETIME2     NOT NULL,
        revoked_at  DATETIME2     NULL,
        created_at  DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME()
    );
END;

IF OBJECT_ID(N'dbo.ams_collections', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_collections (
        collection_key NVARCHAR(100) NOT NULL PRIMARY KEY,
        data_json      NVARCHAR(MAX) NOT NULL,
        updated_at     DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME()
    );
END;

IF OBJECT_ID(N'dbo.ams_user_profiles', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_user_profiles (
        row_id       BIGINT IDENTITY(1,1) NOT NULL,
        record_key   NVARCHAR(200) NOT NULL,
        username         NVARCHAR(100) NULL,
        role             NVARCHAR(50)  NULL,
        display_name     NVARCHAR(200) NULL,
        email            NVARCHAR(200) NULL,
        contact_no       NVARCHAR(50)  NULL,
        address          NVARCHAR(500) NULL,
        dob              NVARCHAR(20)  NULL,
        gender           NVARCHAR(20)  NULL,
        site             NVARCHAR(200) NULL,
        linked_employee  NVARCHAR(100) NULL,
        remarks          NVARCHAR(500) NULL,
        active           BIT           NOT NULL DEFAULT 1,
        data_json    NVARCHAR(MAX) NOT NULL,
        updated_at   DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_user_profiles PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_asset_types', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_asset_types (
        row_id     BIGINT IDENTITY(1,1) NOT NULL,
        record_key NVARCHAR(200) NOT NULL,
        name       NVARCHAR(200) NULL,
        shortform  NVARCHAR(20)  NULL,
        category   NVARCHAR(200) NULL,
        active     BIT           NOT NULL DEFAULT 1,
        data_json  NVARCHAR(MAX) NOT NULL,
        updated_at DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_asset_types PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_asset_makes', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_asset_makes (
        row_id     BIGINT IDENTITY(1,1) NOT NULL,
        record_key NVARCHAR(200) NOT NULL,
        make_code  NVARCHAR(50)  NULL,
        name       NVARCHAR(200) NULL,
        asset_type NVARCHAR(200) NULL,
        active     BIT           NOT NULL DEFAULT 1,
        data_json  NVARCHAR(MAX) NOT NULL,
        updated_at DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_asset_makes PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_asset_categories', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_asset_categories (
        row_id     BIGINT IDENTITY(1,1) NOT NULL,
        record_key NVARCHAR(200) NOT NULL,
        name       NVARCHAR(200) NULL,
        used_on    NVARCHAR(50)  NULL,
        active     BIT           NOT NULL DEFAULT 1,
        data_json  NVARCHAR(MAX) NOT NULL,
        updated_at DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_asset_categories PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_sites', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_sites (
        row_id     BIGINT IDENTITY(1,1) NOT NULL,
        record_key NVARCHAR(200) NOT NULL,
        name       NVARCHAR(200) NULL,
        shortform  NVARCHAR(20)  NULL,
        address    NVARCHAR(500) NULL,
        active     BIT           NOT NULL DEFAULT 1,
        data_json  NVARCHAR(MAX) NOT NULL,
        updated_at DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_sites PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_departments', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_departments (
        row_id     BIGINT IDENTITY(1,1) NOT NULL,
        record_key NVARCHAR(200) NOT NULL,
        name       NVARCHAR(200) NULL,
        shortform  NVARCHAR(20)  NULL,
        active     BIT           NOT NULL DEFAULT 1,
        data_json  NVARCHAR(MAX) NOT NULL,
        updated_at DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_departments PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_designations', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_designations (
        row_id     BIGINT IDENTITY(1,1) NOT NULL,
        record_key NVARCHAR(200) NOT NULL,
        name       NVARCHAR(200) NULL,
        active     BIT           NOT NULL DEFAULT 1,
        data_json  NVARCHAR(MAX) NOT NULL,
        updated_at DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_designations PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_accessories', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_accessories (
        row_id     BIGINT IDENTITY(1,1) NOT NULL,
        record_key NVARCHAR(200) NOT NULL,
        acc_code   NVARCHAR(50)  NULL,
        name       NVARCHAR(200) NULL,
        asset_type NVARCHAR(200) NULL,
        site       NVARCHAR(200) NULL,
        active     BIT           NOT NULL DEFAULT 1,
        data_json  NVARCHAR(MAX) NOT NULL,
        updated_at DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_accessories PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_vendors', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_vendors (
        row_id     BIGINT IDENTITY(1,1) NOT NULL,
        record_key NVARCHAR(200) NOT NULL,
        vendor_id      NVARCHAR(50)  NULL,
        name           NVARCHAR(200) NULL,
        category       NVARCHAR(250) NULL,
        city           NVARCHAR(200) NULL,
        contact_person NVARCHAR(200) NULL,
        phone          NVARCHAR(50)  NULL,
        email          NVARCHAR(200) NULL,
        gstin          NVARCHAR(20)  NULL,
        remarks        NVARCHAR(500) NULL,
        active         BIT           NOT NULL DEFAULT 1,
        data_json  NVARCHAR(MAX) NOT NULL,
        updated_at DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_vendors PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_sim_operators', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_sim_operators (
        row_id     BIGINT IDENTITY(1,1) NOT NULL,
        record_key NVARCHAR(200) NOT NULL,
        name       NVARCHAR(200) NULL,
        helpline   NVARCHAR(50)  NULL,
        website    NVARCHAR(300) NULL,
        active     BIT           NOT NULL DEFAULT 1,
        data_json  NVARCHAR(MAX) NOT NULL,
        updated_at DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_sim_operators PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_sim_plans', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_sim_plans (
        row_id      BIGINT IDENTITY(1,1) NOT NULL,
        record_key  NVARCHAR(200) NOT NULL,
        name        NVARCHAR(200) NULL,
        plan_type   NVARCHAR(100) NULL,
        description NVARCHAR(500) NULL,
        active      BIT           NOT NULL DEFAULT 1,
        data_json   NVARCHAR(MAX) NOT NULL,
        updated_at  DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_sim_plans PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_consumable_categories', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_consumable_categories (
        row_id      BIGINT IDENTITY(1,1) NOT NULL,
        record_key  NVARCHAR(200) NOT NULL,
        name        NVARCHAR(200) NULL,
        description NVARCHAR(500) NULL,
        active      BIT           NOT NULL DEFAULT 1,
        data_json   NVARCHAR(MAX) NOT NULL,
        updated_at  DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_consumable_categories PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_consumable_units', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_consumable_units (
        row_id      BIGINT IDENTITY(1,1) NOT NULL,
        record_key  NVARCHAR(200) NOT NULL,
        name        NVARCHAR(200) NULL,
        description NVARCHAR(500) NULL,
        active      BIT           NOT NULL DEFAULT 1,
        data_json   NVARCHAR(MAX) NOT NULL,
        updated_at  DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_consumable_units PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_spare_part_categories', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_spare_part_categories (
        row_id      BIGINT IDENTITY(1,1) NOT NULL,
        record_key  NVARCHAR(200) NOT NULL,
        name        NVARCHAR(200) NULL,
        description NVARCHAR(500) NULL,
        active      BIT           NOT NULL DEFAULT 1,
        data_json   NVARCHAR(MAX) NOT NULL,
        updated_at  DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_spare_part_categories PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_vendor_categories', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_vendor_categories (
        row_id      BIGINT IDENTITY(1,1) NOT NULL,
        record_key  NVARCHAR(200) NOT NULL,
        name        NVARCHAR(200) NULL,
        description NVARCHAR(500) NULL,
        active      BIT           NOT NULL DEFAULT 1,
        data_json   NVARCHAR(MAX) NOT NULL,
        updated_at  DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_vendor_categories PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_print_terms', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_print_terms (
        row_id      BIGINT IDENTITY(1,1) NOT NULL,
        record_key  NVARCHAR(200) NOT NULL,
        term_id     NVARCHAR(20)  NULL,
        rule_text   NVARCHAR(1000) NULL,
        used_on     NVARCHAR(50)  NULL,
        sort_order  INT           NULL,
        active      BIT           NOT NULL DEFAULT 1,
        data_json   NVARCHAR(MAX) NOT NULL,
        updated_at  DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_print_terms PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_assets (
        row_id         BIGINT IDENTITY(1,1) NOT NULL,
        record_key     NVARCHAR(200) NOT NULL,
        asset_id       NVARCHAR(200) NULL,
        ams_asset_id   NVARCHAR(200) NULL,
        display_id     NVARCHAR(200) NULL,
        name           NVARCHAR(300) NULL,
        status         NVARCHAR(100) NULL,
        asset_type     NVARCHAR(200) NULL,
        category       NVARCHAR(200) NULL,
        make           NVARCHAR(200) NULL,
        site           NVARCHAR(200) NULL,
        current_site   NVARCHAR(200) NULL,
        purchase_site  NVARCHAR(200) NULL,
        assigned_to    NVARCHAR(200) NULL,
        assigned_to_subordinate NVARCHAR(200) NULL,
        assigned_sub_text NVARCHAR(300) NULL,
        assigned_date  NVARCHAR(20)  NULL,
        model          NVARCHAR(200) NULL,
        serial_number  NVARCHAR(200) NULL,
        vendor         NVARCHAR(200) NULL,
        purchase_date  NVARCHAR(20)  NULL,
        warranty_end   NVARCHAR(20)  NULL,
        purchase_cost  NVARCHAR(50)  NULL,
        data_json      NVARCHAR(MAX) NOT NULL,
        updated_at     DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_assets PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_mobiles (
        row_id         BIGINT IDENTITY(1,1) NOT NULL,
        record_key     NVARCHAR(200) NOT NULL,
        asset_id       NVARCHAR(200) NULL,
        ams_asset_id   NVARCHAR(200) NULL,
        display_id     NVARCHAR(200) NULL,
        name           NVARCHAR(300) NULL,
        status         NVARCHAR(100) NULL,
        asset_type     NVARCHAR(200) NULL,
        category       NVARCHAR(200) NULL,
        make           NVARCHAR(200) NULL,
        site           NVARCHAR(200) NULL,
        current_site   NVARCHAR(200) NULL,
        purchase_site  NVARCHAR(200) NULL,
        assigned_to    NVARCHAR(200) NULL,
        assigned_to_subordinate NVARCHAR(200) NULL,
        assigned_sub_text NVARCHAR(300) NULL,
        assigned_date  NVARCHAR(20)  NULL,
        model          NVARCHAR(200) NULL,
        model_number   NVARCHAR(200) NULL,
        serial_number  NVARCHAR(200) NULL,
        imei1          NVARCHAR(50)  NULL,
        imei2          NVARCHAR(50)  NULL,
        battery_no     NVARCHAR(100) NULL,
        charger_no     NVARCHAR(100) NULL,
        sim_mobile_no  NVARCHAR(50)  NULL,
        vendor         NVARCHAR(200) NULL,
        purchase_date  NVARCHAR(20)  NULL,
        warranty_end   NVARCHAR(20)  NULL,
        purchase_cost  NVARCHAR(50)  NULL,
        data_json      NVARCHAR(MAX) NOT NULL,
        updated_at     DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_mobiles PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_mobile_history', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_mobile_history (
        row_id                  BIGINT IDENTITY(1,1) NOT NULL,
        record_key              NVARCHAR(200) NOT NULL,
        event_date              NVARCHAR(20)  NULL,
        action                  NVARCHAR(200) NULL,
        mobile_id               NVARCHAR(200) NULL,
        display_id              NVARCHAR(200) NULL,
        ams_asset_id            NVARCHAR(200) NULL,
        assigned_to             NVARCHAR(200) NULL,
        emp_id                  NVARCHAR(100) NULL,
        emp_name                NVARCHAR(300) NULL,
        emp_dept                NVARCHAR(200) NULL,
        assigned_to_subordinate NVARCHAR(200) NULL,
        assigned_sub_text       NVARCHAR(300) NULL,
        accessories             NVARCHAR(500) NULL,
        status_after            NVARCHAR(100) NULL,
        item_id_full            NVARCHAR(200) NULL,
        reason                  NVARCHAR(500) NULL,
        remarks                 NVARCHAR(1000) NULL,
        note                    NVARCHAR(1000) NULL,
        source                  NVARCHAR(50)  NULL,
        actor_username          NVARCHAR(100) NULL,
        actor_role              NVARCHAR(50)  NULL,
        data_json               NVARCHAR(MAX) NOT NULL,
        updated_at              DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_mobile_history PRIMARY KEY (row_id)
    );
END;

IF OBJECT_ID(N'dbo.ams_employees', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_employees (
        row_id      BIGINT IDENTITY(1,1) NOT NULL,
        record_key  NVARCHAR(200) NOT NULL,
        ams_id         NVARCHAR(100) NULL,
        emp_id         NVARCHAR(100) NULL,
        emp_id_company NVARCHAR(100) NULL,
        full_name      NVARCHAR(300) NULL,
        department  NVARCHAR(200) NULL,
        designation NVARCHAR(200) NULL,
        site           NVARCHAR(200) NULL,
        status         NVARCHAR(50)  NULL,
        contact        NVARCHAR(50)  NULL,
        email          NVARCHAR(200) NULL,
        manager_ams_id NVARCHAR(200) NULL,
        data_json      NVARCHAR(MAX) NOT NULL,
        updated_at     DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_employees PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_consumables', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_consumables (
        row_id        BIGINT IDENTITY(1,1) NOT NULL,
        record_key    NVARCHAR(200) NOT NULL,
        consumable_id NVARCHAR(50)  NULL,
        name          NVARCHAR(300) NULL,
        category      NVARCHAR(200) NULL,
        unit          NVARCHAR(100) NULL,
        site          NVARCHAR(200) NULL,
        qty           INT           NULL,
        reorder_level INT           NULL,
        restock_date  NVARCHAR(20)  NULL,
        warranty_date NVARCHAR(20)  NULL,
        unit_cost     NVARCHAR(50)  NULL,
        vendor        NVARCHAR(200) NULL,
        remarks       NVARCHAR(500) NULL,
        data_json     NVARCHAR(MAX) NOT NULL,
        updated_at    DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_consumables PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_consumable_log', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_consumable_log (
        row_id        BIGINT IDENTITY(1,1) NOT NULL,
        record_key    NVARCHAR(200) NOT NULL,
        log_date      NVARCHAR(20)  NULL,
        consumable_id NVARCHAR(50)  NULL,
        name          NVARCHAR(300) NULL,
        site          NVARCHAR(200) NULL,
        log_type      NVARCHAR(50)  NULL,
        qty           INT           NULL,
        by_whom       NVARCHAR(300) NULL,
        remarks       NVARCHAR(500) NULL,
        data_json     NVARCHAR(MAX) NOT NULL,
        updated_at    DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_consumable_log PRIMARY KEY (row_id)
    );
END;

IF OBJECT_ID(N'dbo.ams_spare_parts', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_spare_parts (
        row_id        BIGINT IDENTITY(1,1) NOT NULL,
        record_key    NVARCHAR(200) NOT NULL,
        part_id       NVARCHAR(50)  NULL,
        name          NVARCHAR(300) NULL,
        category      NVARCHAR(200) NULL,
        asset_type    NVARCHAR(200) NULL,
        site          NVARCHAR(200) NULL,
        qty           INT           NULL,
        reorder_level INT           NULL,
        restock_date  NVARCHAR(20)  NULL,
        warranty_date NVARCHAR(20)  NULL,
        unit_cost     NVARCHAR(50)  NULL,
        vendor        NVARCHAR(200) NULL,
        remarks       NVARCHAR(500) NULL,
        data_json     NVARCHAR(MAX) NOT NULL,
        updated_at    DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_spare_parts PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_spare_part_log (
        row_id            BIGINT IDENTITY(1,1) NOT NULL,
        record_key        NVARCHAR(200) NOT NULL,
        log_date          NVARCHAR(20)  NULL,
        part_id           NVARCHAR(50)  NULL,
        name              NVARCHAR(300) NULL,
        site              NVARCHAR(200) NULL,
        log_type          NVARCHAR(50)  NULL,
        qty               INT           NULL,
        by_whom           NVARCHAR(300) NULL,
        remarks           NVARCHAR(500) NULL,
        asset_base_id     NVARCHAR(200) NULL,
        asset_id_snapshot NVARCHAR(200) NULL,
        data_json         NVARCHAR(MAX) NOT NULL,
        updated_at        DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_spare_part_log PRIMARY KEY (row_id)
    );
END;

IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_sim_cards (
        row_id        BIGINT IDENTITY(1,1) NOT NULL,
        record_key    NVARCHAR(200) NOT NULL,
        sim_id        NVARCHAR(50)  NULL,
        mobile_number NVARCHAR(50)  NULL,
        operator      NVARCHAR(200) NULL,
        plan_name     NVARCHAR(200) NULL,
        status           NVARCHAR(50)  NULL,
        assigned_to      NVARCHAR(200) NULL,
        iccid            NVARCHAR(50)  NULL,
        activation_date  NVARCHAR(20)  NULL,
        vendor           NVARCHAR(200) NULL,
        cost             NVARCHAR(50)  NULL,
        assigned_date    NVARCHAR(20)  NULL,
        assigned_to_subordinate NVARCHAR(200) NULL,
        assigned_sub_text NVARCHAR(300) NULL,
        linked_mobile_id NVARCHAR(200) NULL,
        personal_mobile  BIT           NULL,
        site             NVARCHAR(200) NULL,
        remarks          NVARCHAR(500) NULL,
        data_json        NVARCHAR(MAX) NOT NULL,
        updated_at       DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_sim_cards PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_exit_records', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_exit_records (
        row_id     BIGINT IDENTITY(1,1) NOT NULL,
        record_key NVARCHAR(200) NOT NULL,
        exit_id    NVARCHAR(50)  NULL,
        ams_id     NVARCHAR(100) NULL,
        emp_name   NVARCHAR(300) NULL,
        data_json  NVARCHAR(MAX) NOT NULL,
        updated_at DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_exit_records PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_company', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_company (
        row_id           BIGINT IDENTITY(1,1) NOT NULL,
        record_key       NVARCHAR(100) NOT NULL,
        name             NVARCHAR(300) NULL,
        address          NVARCHAR(500) NULL,
        slogan           NVARCHAR(300) NULL,
        hr_admin_contact NVARCHAR(200) NULL,
        head_title       NVARCHAR(200) NULL,
        head_contact     NVARCHAR(200) NULL,
        data_json        NVARCHAR(MAX) NOT NULL,
        updated_at       DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_company PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_documents', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_documents (
        row_id     BIGINT IDENTITY(1,1) NOT NULL,
        record_key NVARCHAR(100) NOT NULL,
        data_json  NVARCHAR(MAX) NOT NULL,
        updated_at DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_documents PRIMARY KEY (record_key)
    );
END;

IF OBJECT_ID(N'dbo.ams_assignment_events', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_assignment_events (
        row_id                  BIGINT IDENTITY(1,1) NOT NULL,
        record_key              NVARCHAR(200) NOT NULL,
        event_date              NVARCHAR(20)  NULL,
        action                  NVARCHAR(200) NULL,
        item_kind               NVARCHAR(50)  NULL,
        item_key                NVARCHAR(200) NULL,
        assigned_to             NVARCHAR(200) NULL,
        emp_id                  NVARCHAR(100) NULL,
        emp_name                NVARCHAR(300) NULL,
        emp_dept                NVARCHAR(200) NULL,
        assigned_to_subordinate NVARCHAR(200) NULL,
        assigned_sub_text       NVARCHAR(300) NULL,
        accessories             NVARCHAR(500) NULL,
        status_after            NVARCHAR(100) NULL,
        item_id_full            NVARCHAR(200) NULL,
        remarks                 NVARCHAR(500) NULL,
        actor_username          NVARCHAR(100) NULL,
        actor_role              NVARCHAR(50)  NULL,
        data_json               NVARCHAR(MAX) NOT NULL,
        updated_at              DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_assignment_events PRIMARY KEY (row_id)
    );
END;

IF OBJECT_ID(N'dbo.ams_activity_log', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_activity_log (
        row_id          BIGINT IDENTITY(1,1) NOT NULL,
        record_key      NVARCHAR(200) NOT NULL,
        log_time        NVARCHAR(40)  NULL,
        actor_role      NVARCHAR(50)  NULL,
        actor_username  NVARCHAR(100) NULL,
        page            NVARCHAR(200) NULL,
        log_type        NVARCHAR(50)  NULL,
        message         NVARCHAR(1000) NULL,
        data_json       NVARCHAR(MAX) NOT NULL,
        updated_at      DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_activity_log PRIMARY KEY (row_id)
    );
END;

IF OBJECT_ID(N'dbo.ams_notifications', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_notifications (
        row_id         BIGINT IDENTITY(1,1) NOT NULL,
        record_key     NVARCHAR(200) NOT NULL,
        notif_time     NVARCHAR(40)  NULL,
        notif_type     NVARCHAR(50)  NULL,
        message        NVARCHAR(1000) NULL,
        actor_username NVARCHAR(100) NULL,
        actor_role     NVARCHAR(50)  NULL,
        page           NVARCHAR(200) NULL,
        data_json      NVARCHAR(MAX) NOT NULL,
        updated_at     DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_notifications PRIMARY KEY (row_id)
    );
END;

IF OBJECT_ID(N'dbo.ams_user_preferences', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_user_preferences (
        username        NVARCHAR(100)  NOT NULL PRIMARY KEY,
        theme           NVARCHAR(50)   NULL,
        sidebar_pinned  BIT            NOT NULL DEFAULT 0,
        updated_at      DATETIME2      NOT NULL DEFAULT SYSUTCDATETIME()
    );
END;
"""

SCHEMA_ALTERS_SQL = """
IF COL_LENGTH(N'dbo.ams_users', N'display_name') IS NULL
    ALTER TABLE dbo.ams_users ADD display_name NVARCHAR(200) NULL;
IF COL_LENGTH(N'dbo.ams_users', N'contact_no') IS NULL
    ALTER TABLE dbo.ams_users ADD contact_no NVARCHAR(50) NULL;
IF COL_LENGTH(N'dbo.ams_users', N'address') IS NULL
    ALTER TABLE dbo.ams_users ADD address NVARCHAR(500) NULL;
IF COL_LENGTH(N'dbo.ams_users', N'dob') IS NULL
    ALTER TABLE dbo.ams_users ADD dob NVARCHAR(20) NULL;
IF COL_LENGTH(N'dbo.ams_users', N'gender') IS NULL
    ALTER TABLE dbo.ams_users ADD gender NVARCHAR(20) NULL;
IF COL_LENGTH(N'dbo.ams_users', N'site') IS NULL
    ALTER TABLE dbo.ams_users ADD site NVARCHAR(200) NULL;
IF COL_LENGTH(N'dbo.ams_users', N'token_version') IS NULL
    ALTER TABLE dbo.ams_users ADD token_version INT NOT NULL DEFAULT 0;
IF COL_LENGTH(N'dbo.ams_users', N'must_change_password') IS NULL
BEGIN
    ALTER TABLE dbo.ams_users ADD must_change_password BIT NOT NULL DEFAULT 0;
    /* Dynamic SQL so the column added above is visible to the compiler:
       T-SQL resolves column names for the whole batch before running it. */
    EXEC(N'UPDATE dbo.ams_users
           SET must_change_password = 1
           WHERE username NOT IN (N''operator.sys'', N''testadmin'', N''admin'');');
END;
IF OBJECT_ID(N'dbo.ams_password_history', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_password_history (
        id             INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        username       NVARCHAR(100)  NOT NULL,
        password_hash  NVARCHAR(256)  NOT NULL,
        password_salt  NVARCHAR(100)  NOT NULL,
        set_at         DATETIME2      NOT NULL DEFAULT SYSUTCDATETIME()
    );
END;
IF OBJECT_ID(N'dbo.ams_password_history', N'U') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM dbo.ams_password_history)
    AND OBJECT_ID(N'dbo.ams_users', N'U') IS NOT NULL
BEGIN
    INSERT INTO dbo.ams_password_history (username, password_hash, password_salt)
    SELECT username, password_hash, password_salt
    FROM dbo.ams_users
    WHERE password_hash IS NOT NULL AND password_salt IS NOT NULL;
END;
IF OBJECT_ID(N'dbo.ams_user_profiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_user_profiles', N'email') IS NULL
    ALTER TABLE dbo.ams_user_profiles ADD email NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_user_profiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_user_profiles', N'contact_no') IS NULL
    ALTER TABLE dbo.ams_user_profiles ADD contact_no NVARCHAR(50) NULL;
IF OBJECT_ID(N'dbo.ams_user_profiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_user_profiles', N'address') IS NULL
    ALTER TABLE dbo.ams_user_profiles ADD address NVARCHAR(500) NULL;
IF OBJECT_ID(N'dbo.ams_user_profiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_user_profiles', N'dob') IS NULL
    ALTER TABLE dbo.ams_user_profiles ADD dob NVARCHAR(20) NULL;
IF OBJECT_ID(N'dbo.ams_user_profiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_user_profiles', N'gender') IS NULL
    ALTER TABLE dbo.ams_user_profiles ADD gender NVARCHAR(20) NULL;
IF OBJECT_ID(N'dbo.ams_user_profiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_user_profiles', N'site') IS NULL
    ALTER TABLE dbo.ams_user_profiles ADD site NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_assets', N'status') IS NULL
    ALTER TABLE dbo.ams_assets ADD status NVARCHAR(100) NULL;
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_assets', N'current_site') IS NULL
    ALTER TABLE dbo.ams_assets ADD current_site NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_employees', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_employees', N'status') IS NULL
    ALTER TABLE dbo.ams_employees ADD status NVARCHAR(50) NULL;
IF OBJECT_ID(N'dbo.ams_employees', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_employees', N'site') IS NULL
    ALTER TABLE dbo.ams_employees ADD site NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_employees', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_employees', N'contact') IS NULL
    ALTER TABLE dbo.ams_employees ADD contact NVARCHAR(50) NULL;
IF OBJECT_ID(N'dbo.ams_employees', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_employees', N'email') IS NULL
    ALTER TABLE dbo.ams_employees ADD email NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_employees', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_employees', N'manager_ams_id') IS NULL
    ALTER TABLE dbo.ams_employees ADD manager_ams_id NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_assets', N'model') IS NULL
    ALTER TABLE dbo.ams_assets ADD model NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_assets', N'serial_number') IS NULL
    ALTER TABLE dbo.ams_assets ADD serial_number NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_assets', N'vendor') IS NULL
    ALTER TABLE dbo.ams_assets ADD vendor NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_assets', N'purchase_date') IS NULL
    ALTER TABLE dbo.ams_assets ADD purchase_date NVARCHAR(20) NULL;
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_assets', N'warranty_end') IS NULL
    ALTER TABLE dbo.ams_assets ADD warranty_end NVARCHAR(20) NULL;
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_assets', N'purchase_cost') IS NULL
    ALTER TABLE dbo.ams_assets ADD purchase_cost NVARCHAR(50) NULL;
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'model') IS NULL
    ALTER TABLE dbo.ams_mobiles ADD model NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'model_number') IS NULL
    ALTER TABLE dbo.ams_mobiles ADD model_number NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'serial_number') IS NULL
    ALTER TABLE dbo.ams_mobiles ADD serial_number NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'imei1') IS NULL
    ALTER TABLE dbo.ams_mobiles ADD imei1 NVARCHAR(50) NULL;
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'imei2') IS NULL
    ALTER TABLE dbo.ams_mobiles ADD imei2 NVARCHAR(50) NULL;
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'battery_no') IS NULL
    ALTER TABLE dbo.ams_mobiles ADD battery_no NVARCHAR(100) NULL;
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'charger_no') IS NULL
    ALTER TABLE dbo.ams_mobiles ADD charger_no NVARCHAR(100) NULL;
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'sim_mobile_no') IS NULL
    ALTER TABLE dbo.ams_mobiles ADD sim_mobile_no NVARCHAR(50) NULL;
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'vendor') IS NULL
    ALTER TABLE dbo.ams_mobiles ADD vendor NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'purchase_date') IS NULL
    ALTER TABLE dbo.ams_mobiles ADD purchase_date NVARCHAR(20) NULL;
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'warranty_end') IS NULL
    ALTER TABLE dbo.ams_mobiles ADD warranty_end NVARCHAR(20) NULL;
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'purchase_cost') IS NULL
    ALTER TABLE dbo.ams_mobiles ADD purchase_cost NVARCHAR(50) NULL;
IF OBJECT_ID(N'dbo.ams_vendors', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_vendors', N'contact_person') IS NULL
    ALTER TABLE dbo.ams_vendors ADD contact_person NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_vendors', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_vendors', N'phone') IS NULL
    ALTER TABLE dbo.ams_vendors ADD phone NVARCHAR(50) NULL;
IF OBJECT_ID(N'dbo.ams_vendors', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_vendors', N'email') IS NULL
    ALTER TABLE dbo.ams_vendors ADD email NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_vendors', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_vendors', N'gstin') IS NULL
    ALTER TABLE dbo.ams_vendors ADD gstin NVARCHAR(20) NULL;
IF OBJECT_ID(N'dbo.ams_vendors', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_vendors', N'remarks') IS NULL
    ALTER TABLE dbo.ams_vendors ADD remarks NVARCHAR(500) NULL;
IF OBJECT_ID(N'dbo.ams_vendors', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_vendors', N'category') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_vendors', N'category') < 500
    ALTER TABLE dbo.ams_vendors ALTER COLUMN category NVARCHAR(250) NULL;
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'status') IS NULL
    ALTER TABLE dbo.ams_sim_cards ADD status NVARCHAR(50) NULL;
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'iccid') IS NULL
    ALTER TABLE dbo.ams_sim_cards ADD iccid NVARCHAR(50) NULL;
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'activation_date') IS NULL
    ALTER TABLE dbo.ams_sim_cards ADD activation_date NVARCHAR(20) NULL;
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'vendor') IS NULL
    ALTER TABLE dbo.ams_sim_cards ADD vendor NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'cost') IS NULL
    ALTER TABLE dbo.ams_sim_cards ADD cost NVARCHAR(50) NULL;
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'assigned_date') IS NULL
    ALTER TABLE dbo.ams_sim_cards ADD assigned_date NVARCHAR(20) NULL;
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'linked_mobile_id') IS NULL
    ALTER TABLE dbo.ams_sim_cards ADD linked_mobile_id NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'personal_mobile') IS NULL
    ALTER TABLE dbo.ams_sim_cards ADD personal_mobile BIT NULL;
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'plan_name') IS NULL
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'plan') IS NULL
    ALTER TABLE dbo.ams_sim_cards ADD plan_name NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'plan_name') IS NULL
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'plan') IS NOT NULL
    EXEC sp_rename N'dbo.ams_sim_cards.plan', N'plan_name', 'COLUMN';
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'site') IS NULL
    ALTER TABLE dbo.ams_sim_cards ADD site NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_accessories', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_accessories', N'site') IS NULL
    ALTER TABLE dbo.ams_accessories ADD site NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_asset_makes', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_asset_makes', N'make_code') IS NULL
    ALTER TABLE dbo.ams_asset_makes ADD make_code NVARCHAR(50) NULL;
IF OBJECT_ID(N'dbo.ams_asset_makes', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_asset_makes', N'asset_type') IS NULL
    ALTER TABLE dbo.ams_asset_makes ADD asset_type NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_asset_types', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_asset_types', N'category') IS NULL
    ALTER TABLE dbo.ams_asset_types ADD category NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_asset_categories', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_asset_categories', N'used_on') IS NULL
    ALTER TABLE dbo.ams_asset_categories ADD used_on NVARCHAR(50) NULL;
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_assets', N'purchase_site') IS NULL
    ALTER TABLE dbo.ams_assets ADD purchase_site NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'purchase_site') IS NULL
    ALTER TABLE dbo.ams_mobiles ADD purchase_site NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_employees', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_employees', N'emp_id_company') IS NULL
    ALTER TABLE dbo.ams_employees ADD emp_id_company NVARCHAR(100) NULL;
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'remarks') IS NULL
    ALTER TABLE dbo.ams_sim_cards ADD remarks NVARCHAR(500) NULL;
IF OBJECT_ID(N'dbo.ams_consumables', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_consumables', N'restock_date') IS NULL
    ALTER TABLE dbo.ams_consumables ADD restock_date NVARCHAR(20) NULL;
IF OBJECT_ID(N'dbo.ams_consumables', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_consumables', N'warranty_date') IS NULL
    ALTER TABLE dbo.ams_consumables ADD warranty_date NVARCHAR(20) NULL;
IF OBJECT_ID(N'dbo.ams_consumables', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_consumables', N'unit_cost') IS NULL
    ALTER TABLE dbo.ams_consumables ADD unit_cost NVARCHAR(50) NULL;
IF OBJECT_ID(N'dbo.ams_consumables', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_consumables', N'vendor') IS NULL
    ALTER TABLE dbo.ams_consumables ADD vendor NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_consumables', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_consumables', N'remarks') IS NULL
    ALTER TABLE dbo.ams_consumables ADD remarks NVARCHAR(500) NULL;
IF OBJECT_ID(N'dbo.ams_spare_parts', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_spare_parts', N'restock_date') IS NULL
    ALTER TABLE dbo.ams_spare_parts ADD restock_date NVARCHAR(20) NULL;
IF OBJECT_ID(N'dbo.ams_spare_parts', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_spare_parts', N'warranty_date') IS NULL
    ALTER TABLE dbo.ams_spare_parts ADD warranty_date NVARCHAR(20) NULL;
IF OBJECT_ID(N'dbo.ams_spare_parts', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_spare_parts', N'unit_cost') IS NULL
    ALTER TABLE dbo.ams_spare_parts ADD unit_cost NVARCHAR(50) NULL;
IF OBJECT_ID(N'dbo.ams_spare_parts', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_spare_parts', N'vendor') IS NULL
    ALTER TABLE dbo.ams_spare_parts ADD vendor NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_spare_parts', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_spare_parts', N'remarks') IS NULL
    ALTER TABLE dbo.ams_spare_parts ADD remarks NVARCHAR(500) NULL;
IF OBJECT_ID(N'dbo.ams_consumable_log', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_consumable_log', N'log_date') IS NULL
    ALTER TABLE dbo.ams_consumable_log ADD log_date NVARCHAR(20) NULL;
IF OBJECT_ID(N'dbo.ams_consumable_log', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_consumable_log', N'consumable_id') IS NULL
    ALTER TABLE dbo.ams_consumable_log ADD consumable_id NVARCHAR(50) NULL;
IF OBJECT_ID(N'dbo.ams_consumable_log', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_consumable_log', N'name') IS NULL
    ALTER TABLE dbo.ams_consumable_log ADD name NVARCHAR(300) NULL;
IF OBJECT_ID(N'dbo.ams_consumable_log', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_consumable_log', N'site') IS NULL
    ALTER TABLE dbo.ams_consumable_log ADD site NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_consumable_log', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_consumable_log', N'log_type') IS NULL
    ALTER TABLE dbo.ams_consumable_log ADD log_type NVARCHAR(50) NULL;
IF OBJECT_ID(N'dbo.ams_consumable_log', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_consumable_log', N'qty') IS NULL
    ALTER TABLE dbo.ams_consumable_log ADD qty INT NULL;
IF OBJECT_ID(N'dbo.ams_consumable_log', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_consumable_log', N'by_whom') IS NULL
    ALTER TABLE dbo.ams_consumable_log ADD by_whom NVARCHAR(300) NULL;
IF OBJECT_ID(N'dbo.ams_consumable_log', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_consumable_log', N'remarks') IS NULL
    ALTER TABLE dbo.ams_consumable_log ADD remarks NVARCHAR(500) NULL;
IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_spare_part_log', N'log_date') IS NULL
    ALTER TABLE dbo.ams_spare_part_log ADD log_date NVARCHAR(20) NULL;
IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_spare_part_log', N'part_id') IS NULL
    ALTER TABLE dbo.ams_spare_part_log ADD part_id NVARCHAR(50) NULL;
IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_spare_part_log', N'name') IS NULL
    ALTER TABLE dbo.ams_spare_part_log ADD name NVARCHAR(300) NULL;
IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_spare_part_log', N'site') IS NULL
    ALTER TABLE dbo.ams_spare_part_log ADD site NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_spare_part_log', N'log_type') IS NULL
    ALTER TABLE dbo.ams_spare_part_log ADD log_type NVARCHAR(50) NULL;
IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_spare_part_log', N'qty') IS NULL
    ALTER TABLE dbo.ams_spare_part_log ADD qty INT NULL;
IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_spare_part_log', N'by_whom') IS NULL
    ALTER TABLE dbo.ams_spare_part_log ADD by_whom NVARCHAR(300) NULL;
IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_spare_part_log', N'remarks') IS NULL
    ALTER TABLE dbo.ams_spare_part_log ADD remarks NVARCHAR(500) NULL;
IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_spare_part_log', N'asset_base_id') IS NULL
    ALTER TABLE dbo.ams_spare_part_log ADD asset_base_id NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_spare_part_log', N'asset_id_snapshot') IS NULL
    ALTER TABLE dbo.ams_spare_part_log ADD asset_id_snapshot NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_company', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_company', N'address') IS NULL
    ALTER TABLE dbo.ams_company ADD address NVARCHAR(500) NULL;
IF OBJECT_ID(N'dbo.ams_company', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_company', N'slogan') IS NULL
    ALTER TABLE dbo.ams_company ADD slogan NVARCHAR(300) NULL;
IF OBJECT_ID(N'dbo.ams_company', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_company', N'hr_admin_contact') IS NULL
    ALTER TABLE dbo.ams_company ADD hr_admin_contact NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_company', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_company', N'head_title') IS NULL
    ALTER TABLE dbo.ams_company ADD head_title NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_company', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_company', N'head_contact') IS NULL
    ALTER TABLE dbo.ams_company ADD head_contact NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_user_profiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_user_profiles', N'linked_employee') IS NULL
    ALTER TABLE dbo.ams_user_profiles ADD linked_employee NVARCHAR(100) NULL;
IF OBJECT_ID(N'dbo.ams_user_profiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_user_profiles', N'remarks') IS NULL
    ALTER TABLE dbo.ams_user_profiles ADD remarks NVARCHAR(500) NULL;
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_assets', N'assigned_to_subordinate') IS NULL
    ALTER TABLE dbo.ams_assets ADD assigned_to_subordinate NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_assets', N'assigned_sub_text') IS NULL
    ALTER TABLE dbo.ams_assets ADD assigned_sub_text NVARCHAR(300) NULL;
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_assets', N'assigned_date') IS NULL
    ALTER TABLE dbo.ams_assets ADD assigned_date NVARCHAR(20) NULL;
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'assigned_to_subordinate') IS NULL
    ALTER TABLE dbo.ams_mobiles ADD assigned_to_subordinate NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'assigned_sub_text') IS NULL
    ALTER TABLE dbo.ams_mobiles ADD assigned_sub_text NVARCHAR(300) NULL;
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'assigned_date') IS NULL
    ALTER TABLE dbo.ams_mobiles ADD assigned_date NVARCHAR(20) NULL;
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'assigned_to_subordinate') IS NULL
    ALTER TABLE dbo.ams_sim_cards ADD assigned_to_subordinate NVARCHAR(200) NULL;
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'assigned_sub_text') IS NULL
    ALTER TABLE dbo.ams_sim_cards ADD assigned_sub_text NVARCHAR(300) NULL;

IF OBJECT_ID(N'dbo.ams_error_log', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_error_log (
        error_id       BIGINT IDENTITY(1,1) NOT NULL,
        error_time     DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        source         NVARCHAR(20)  NOT NULL,
        level          NVARCHAR(20)  NOT NULL,
        category       NVARCHAR(50)  NOT NULL,
        page           NVARCHAR(200) NULL,
        actor_role     NVARCHAR(50)  NOT NULL,
        actor_username NVARCHAR(100) NULL,
        endpoint       NVARCHAR(200) NULL,
        message        NVARCHAR(1000) NOT NULL,
        detail         NVARCHAR(MAX) NULL,
        ip_address     NVARCHAR(64)  NULL,
        CONSTRAINT PK_ams_error_log PRIMARY KEY (error_id)
    );
END;
IF OBJECT_ID(N'dbo.ams_error_log', N'U') IS NOT NULL
    EXEC(N'UPDATE dbo.ams_error_log SET actor_role = N''System Log'' WHERE actor_role <> N''System Log'' OR actor_role IS NULL;');

IF OBJECT_ID(N'dbo.ams_activity_log', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_activity_log', N'actor_role') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_activity_log', N'message') IS NOT NULL
    EXEC(N'UPDATE dbo.ams_activity_log
           SET actor_role = N''System Log''
           WHERE (actor_role IS NULL OR actor_role <> N''System Log'')
             AND (
                    message LIKE N''Database unavailable%''
                 OR message LIKE N''Cannot reach the AMS-%''
                 OR message LIKE N''API error 5%''
                 OR message LIKE N''HTTP 5%''
                 OR message LIKE N''SQL backup failed%''
             );');
IF OBJECT_ID(N'dbo.ams_notifications', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_notifications', N'actor_role') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_notifications', N'message') IS NOT NULL
    EXEC(N'UPDATE dbo.ams_notifications
           SET actor_role = N''System Log''
           WHERE (actor_role IS NULL OR actor_role <> N''System Log'')
             AND (
                    message LIKE N''Database unavailable%''
                 OR message LIKE N''Cannot reach the AMS-%''
                 OR message LIKE N''API error 5%''
                 OR message LIKE N''HTTP 5%''
                 OR message LIKE N''SQL backup failed%''
             );');
"""

SCHEMA_INDEXES_SQL = """
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_assets_status' AND object_id = OBJECT_ID(N'dbo.ams_assets'))
    AND COL_LENGTH(N'dbo.ams_assets', N'status') IS NOT NULL
    CREATE INDEX IX_ams_assets_status ON dbo.ams_assets(status);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_assets_type' AND object_id = OBJECT_ID(N'dbo.ams_assets'))
    AND COL_LENGTH(N'dbo.ams_assets', N'asset_type') IS NOT NULL
    CREATE INDEX IX_ams_assets_type ON dbo.ams_assets(asset_type);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_assets_site' AND object_id = OBJECT_ID(N'dbo.ams_assets'))
    AND COL_LENGTH(N'dbo.ams_assets', N'current_site') IS NOT NULL
    CREATE INDEX IX_ams_assets_site ON dbo.ams_assets(current_site);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_employees_department' AND object_id = OBJECT_ID(N'dbo.ams_employees'))
    AND COL_LENGTH(N'dbo.ams_employees', N'department') IS NOT NULL
    CREATE INDEX IX_ams_employees_department ON dbo.ams_employees(department);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_employees_status' AND object_id = OBJECT_ID(N'dbo.ams_employees'))
    AND COL_LENGTH(N'dbo.ams_employees', N'status') IS NOT NULL
    CREATE INDEX IX_ams_employees_status ON dbo.ams_employees(status);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_employees_site' AND object_id = OBJECT_ID(N'dbo.ams_employees'))
    AND COL_LENGTH(N'dbo.ams_employees', N'site') IS NOT NULL
    CREATE INDEX IX_ams_employees_site ON dbo.ams_employees(site);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_consumables_site' AND object_id = OBJECT_ID(N'dbo.ams_consumables'))
    AND COL_LENGTH(N'dbo.ams_consumables', N'site') IS NOT NULL
    CREATE INDEX IX_ams_consumables_site ON dbo.ams_consumables(site);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_spare_parts_site' AND object_id = OBJECT_ID(N'dbo.ams_spare_parts'))
    AND COL_LENGTH(N'dbo.ams_spare_parts', N'site') IS NOT NULL
    CREATE INDEX IX_ams_spare_parts_site ON dbo.ams_spare_parts(site);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_sim_cards_operator' AND object_id = OBJECT_ID(N'dbo.ams_sim_cards'))
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'operator') IS NOT NULL
    CREATE INDEX IX_ams_sim_cards_operator ON dbo.ams_sim_cards(operator);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_sim_cards_status' AND object_id = OBJECT_ID(N'dbo.ams_sim_cards'))
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'status') IS NOT NULL
    CREATE INDEX IX_ams_sim_cards_status ON dbo.ams_sim_cards(status);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_sim_cards_linked_mobile' AND object_id = OBJECT_ID(N'dbo.ams_sim_cards'))
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'linked_mobile_id') IS NOT NULL
    CREATE INDEX IX_ams_sim_cards_linked_mobile ON dbo.ams_sim_cards(linked_mobile_id);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_mobiles_imei1' AND object_id = OBJECT_ID(N'dbo.ams_mobiles'))
    AND COL_LENGTH(N'dbo.ams_mobiles', N'imei1') IS NOT NULL
    CREATE INDEX IX_ams_mobiles_imei1 ON dbo.ams_mobiles(imei1);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_mobiles_sim_mobile_no' AND object_id = OBJECT_ID(N'dbo.ams_mobiles'))
    AND COL_LENGTH(N'dbo.ams_mobiles', N'sim_mobile_no') IS NOT NULL
    CREATE INDEX IX_ams_mobiles_sim_mobile_no ON dbo.ams_mobiles(sim_mobile_no);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_employees_email' AND object_id = OBJECT_ID(N'dbo.ams_employees'))
    AND COL_LENGTH(N'dbo.ams_employees', N'email') IS NOT NULL
    CREATE INDEX IX_ams_employees_email ON dbo.ams_employees(email);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_sim_cards_site' AND object_id = OBJECT_ID(N'dbo.ams_sim_cards'))
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'site') IS NOT NULL
    CREATE INDEX IX_ams_sim_cards_site ON dbo.ams_sim_cards(site);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_accessories_site' AND object_id = OBJECT_ID(N'dbo.ams_accessories'))
    AND COL_LENGTH(N'dbo.ams_accessories', N'site') IS NOT NULL
    CREATE INDEX IX_ams_accessories_site ON dbo.ams_accessories(site);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_asset_makes_asset_type' AND object_id = OBJECT_ID(N'dbo.ams_asset_makes'))
    AND COL_LENGTH(N'dbo.ams_asset_makes', N'asset_type') IS NOT NULL
    CREATE INDEX IX_ams_asset_makes_asset_type ON dbo.ams_asset_makes(asset_type);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_asset_types_category' AND object_id = OBJECT_ID(N'dbo.ams_asset_types'))
    AND COL_LENGTH(N'dbo.ams_asset_types', N'category') IS NOT NULL
    CREATE INDEX IX_ams_asset_types_category ON dbo.ams_asset_types(category);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_asset_categories_used_on' AND object_id = OBJECT_ID(N'dbo.ams_asset_categories'))
    AND COL_LENGTH(N'dbo.ams_asset_categories', N'used_on') IS NOT NULL
    CREATE INDEX IX_ams_asset_categories_used_on ON dbo.ams_asset_categories(used_on);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_assets_purchase_site' AND object_id = OBJECT_ID(N'dbo.ams_assets'))
    AND COL_LENGTH(N'dbo.ams_assets', N'purchase_site') IS NOT NULL
    CREATE INDEX IX_ams_assets_purchase_site ON dbo.ams_assets(purchase_site);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_mobiles_purchase_site' AND object_id = OBJECT_ID(N'dbo.ams_mobiles'))
    AND COL_LENGTH(N'dbo.ams_mobiles', N'purchase_site') IS NOT NULL
    CREATE INDEX IX_ams_mobiles_purchase_site ON dbo.ams_mobiles(purchase_site);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_consumable_log_consumable_id' AND object_id = OBJECT_ID(N'dbo.ams_consumable_log'))
    AND COL_LENGTH(N'dbo.ams_consumable_log', N'consumable_id') IS NOT NULL
    CREATE INDEX IX_ams_consumable_log_consumable_id ON dbo.ams_consumable_log(consumable_id);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_spare_part_log_part_id' AND object_id = OBJECT_ID(N'dbo.ams_spare_part_log'))
    AND COL_LENGTH(N'dbo.ams_spare_part_log', N'part_id') IS NOT NULL
    CREATE INDEX IX_ams_spare_part_log_part_id ON dbo.ams_spare_part_log(part_id);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_mobile_history_mobile' AND object_id = OBJECT_ID(N'dbo.ams_mobile_history'))
    AND COL_LENGTH(N'dbo.ams_mobile_history', N'mobile_id') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobile_history', N'event_date') IS NOT NULL
    CREATE INDEX IX_ams_mobile_history_mobile ON dbo.ams_mobile_history(mobile_id, event_date);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_mobile_history_action' AND object_id = OBJECT_ID(N'dbo.ams_mobile_history'))
    AND COL_LENGTH(N'dbo.ams_mobile_history', N'action') IS NOT NULL
    CREATE INDEX IX_ams_mobile_history_action ON dbo.ams_mobile_history(action);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_assignment_events_item' AND object_id = OBJECT_ID(N'dbo.ams_assignment_events'))
    AND COL_LENGTH(N'dbo.ams_assignment_events', N'item_kind') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_assignment_events', N'item_key') IS NOT NULL
    CREATE INDEX IX_ams_assignment_events_item ON dbo.ams_assignment_events(item_kind, item_key);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_assignment_events_assigned_to' AND object_id = OBJECT_ID(N'dbo.ams_assignment_events'))
    AND COL_LENGTH(N'dbo.ams_assignment_events', N'assigned_to') IS NOT NULL
    CREATE INDEX IX_ams_assignment_events_assigned_to ON dbo.ams_assignment_events(assigned_to);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_activity_log_time' AND object_id = OBJECT_ID(N'dbo.ams_activity_log'))
    AND COL_LENGTH(N'dbo.ams_activity_log', N'log_time') IS NOT NULL
    CREATE INDEX IX_ams_activity_log_time ON dbo.ams_activity_log(log_time);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_notifications_time' AND object_id = OBJECT_ID(N'dbo.ams_notifications'))
    AND COL_LENGTH(N'dbo.ams_notifications', N'notif_time') IS NOT NULL
    CREATE INDEX IX_ams_notifications_time ON dbo.ams_notifications(notif_time);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_security_log_time' AND object_id = OBJECT_ID(N'dbo.ams_security_log'))
    AND OBJECT_ID(N'dbo.ams_security_log', N'U') IS NOT NULL
    CREATE INDEX IX_ams_security_log_time ON dbo.ams_security_log(event_time);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_error_log_time' AND object_id = OBJECT_ID(N'dbo.ams_error_log'))
    AND OBJECT_ID(N'dbo.ams_error_log', N'U') IS NOT NULL
    CREATE INDEX IX_ams_error_log_time ON dbo.ams_error_log(error_time DESC);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_user_sessions_expiry' AND object_id = OBJECT_ID(N'dbo.ams_user_sessions'))
    AND OBJECT_ID(N'dbo.ams_user_sessions', N'U') IS NOT NULL
    CREATE INDEX IX_ams_user_sessions_expiry ON dbo.ams_user_sessions(expires_at);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_user_sessions_active' AND object_id = OBJECT_ID(N'dbo.ams_user_sessions'))
    AND OBJECT_ID(N'dbo.ams_user_sessions', N'U') IS NOT NULL
    CREATE INDEX IX_ams_user_sessions_active ON dbo.ams_user_sessions(username, revoked_at, expires_at);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_password_history_username_id' AND object_id = OBJECT_ID(N'dbo.ams_password_history'))
    AND OBJECT_ID(N'dbo.ams_password_history', N'U') IS NOT NULL
    CREATE INDEX IX_ams_password_history_username_id ON dbo.ams_password_history(username, id DESC);
"""

SEED_USERS = [
    {
        "username": "operator.sys",
        "password": os.environ.get("AMS_SEED_OPERATOR_PASSWORD", "Sr#Ops@2026"),
        "role": "Supreme Root",
        "email": "operator.sys@ams.local",
        "remarks": "Portal account (looks like a low-level operator login, but holds Supreme Root rights).",
        "display_name": "Operator",
    },
    {
        "username": "testadmin",
        "password": os.environ.get("AMS_SEED_ADMIN_PASSWORD", "Admin@#$12345"),
        "role": "Super Root",
        "email": "testadmin@ams.local",
        "remarks": "Super Root account for creating other users (cannot create Supreme Root).",
        "display_name": "Test Admin",
    },
]

SEED_LOOKUPS = {
    "simOperators": """[
        {"name":"Jio","helpline":"198","website":"https://www.jio.com","active":true},
        {"name":"Airtel","helpline":"198","website":"https://www.airtel.in","active":true},
        {"name":"Vodafone Idea","helpline":"199","website":"https://www.myvi.in","active":true},
        {"name":"BSNL","helpline":"1503","website":"https://www.bsnl.co.in","active":true},
        {"name":"MTNL","helpline":"1503","website":"https://www.mtnl.co.in","active":true}
    ]""",
    "simPlans": """[
        {"name":"Prepaid","planType":"Prepaid","description":"","active":true},
        {"name":"Postpaid","planType":"Postpaid","description":"","active":true},
        {"name":"Corporate Plan","planType":"Corporate","description":"","active":true}
    ]""",
    "consumableCategories": """[
        {"name":"Printer Supplies","description":"","active":true},
        {"name":"Cables","description":"","active":true},
        {"name":"Peripherals","description":"","active":true},
        {"name":"Stationery","description":"","active":true},
        {"name":"IT Accessories","description":"","active":true}
    ]""",
    "consumableUnits": """[
        {"name":"Nos","description":"Number of pieces","active":true},
        {"name":"Box","description":"","active":true},
        {"name":"Pack","description":"","active":true},
        {"name":"Ream","description":"","active":true},
        {"name":"Meter","description":"","active":true}
    ]""",
    "sparePartCategories": """[
        {"name":"Internal Component","description":"","active":true},
        {"name":"Toner / Ink","description":"","active":true},
        {"name":"Mechanical Part","description":"","active":true}
    ]""",
    "vendorCategories": """[
        {"name":"Assets","description":"Supplies assets / capital equipment","active":true},
        {"name":"Consumables","description":"Supplies consumable items","active":true},
        {"name":"Spare Parts","description":"Supplies spare / repair parts","active":true},
        {"name":"Services","description":"Provides services (AMC, repair, etc.)","active":true},
        {"name":"All","description":"General supplier - multiple categories","active":true}
    ]""",
    "printTerms": """[
        {"termId":"PT-001","text":"The employee acknowledges receipt of the above asset(s) in the condition noted, unless otherwise stated.","usedOn":"Asset Issue Form","sortOrder":10,"active":true},
        {"termId":"PT-002","text":"The asset(s) remain company property and must be returned upon request, transfer, or exit.","usedOn":"Asset Issue Form","sortOrder":20,"active":true},
        {"termId":"PT-003","text":"The employee is responsible for the safekeeping and proper use of the asset(s).","usedOn":"Asset Issue Form","sortOrder":30,"active":true},
        {"termId":"PT-004","text":"Any loss, theft, or damage must be reported to IT/Admin immediately.","usedOn":"Asset Issue Form","sortOrder":40,"active":true},
        {"termId":"PT-005","text":"This form must be retained for company records and produced upon asset return or audit.","usedOn":"Asset Issue Form","sortOrder":50,"active":true},
        {"termId":"PT-006","text":"The exiting employee confirms that all company asset(s) listed above have been returned in the condition stated.","usedOn":"Asset Handover Form","sortOrder":10,"active":true},
        {"termId":"PT-007","text":"The IT/Admin representative confirms physical verification of all returned asset(s).","usedOn":"Asset Handover Form","sortOrder":20,"active":true},
        {"termId":"PT-008","text":"Any asset(s) lost or found damaged beyond normal wear may be subject to recovery as per company policy.","usedOn":"Asset Handover Form","sortOrder":30,"active":true},
        {"termId":"PT-009","text":"This form serves as the official record of asset handover and must be retained for audit purposes.","usedOn":"Asset Handover Form","sortOrder":40,"active":true},
        {"termId":"PT-010","text":"The employee acknowledges receipt of the above mobile(s) in the condition noted, unless otherwise stated.","usedOn":"Mobile Issue Form","sortOrder":10,"active":true},
        {"termId":"PT-011","text":"The mobile(s) remain company property and must be returned upon request, transfer, or exit.","usedOn":"Mobile Issue Form","sortOrder":20,"active":true},
        {"termId":"PT-012","text":"The employee is responsible for the safekeeping and proper use of the mobile(s).","usedOn":"Mobile Issue Form","sortOrder":30,"active":true},
        {"termId":"PT-013","text":"Any loss, theft, or damage must be reported to IT/Admin immediately.","usedOn":"Mobile Issue Form","sortOrder":40,"active":true},
        {"termId":"PT-014","text":"This form must be retained for company records and produced upon mobile return or audit.","usedOn":"Mobile Issue Form","sortOrder":50,"active":true},
        {"termId":"PT-015","text":"The employee acknowledges receipt of the above SIM card(s) in working condition, unless otherwise stated.","usedOn":"SIM Card Issue Form","sortOrder":10,"active":true},
        {"termId":"PT-016","text":"The SIM card(s) remain company property and must be returned upon request, transfer, or exit.","usedOn":"SIM Card Issue Form","sortOrder":20,"active":true},
        {"termId":"PT-017","text":"The employee is responsible for the safekeeping and proper use of the SIM card(s).","usedOn":"SIM Card Issue Form","sortOrder":30,"active":true},
        {"termId":"PT-018","text":"Any loss, theft, or misuse must be reported to IT/Admin immediately.","usedOn":"SIM Card Issue Form","sortOrder":40,"active":true},
        {"termId":"PT-019","text":"This form must be retained for company records and produced upon SIM return or audit.","usedOn":"SIM Card Issue Form","sortOrder":50,"active":true}
    ]""",
    "portalPrefs": """{"portalName":"Asset Manager","fontSize":"md","pageSize":20,"toastEnabled":true,"idleTimeoutMinutes":10}""",
}


# ---------------------------------------------------------------------------
# Collection registry (collection key -> table + typed column mapping)
# ---------------------------------------------------------------------------


class ColumnDef:
    __slots__ = ("sql", "json", "type", "compute")

    def __init__(self, sql, json, type="nvarchar", compute=None):
        self.sql = sql
        self.json = json
        self.type = type
        self.compute = compute


class TableDef:
    __slots__ = ("key", "table", "key_field", "fixed_key", "is_document", "columns")

    def __init__(self, key, table, key_field=None, fixed_key=None, is_document=False, columns=None):
        self.key = key
        self.table = table
        self.key_field = key_field
        self.fixed_key = fixed_key
        self.is_document = is_document
        self.columns = columns or []


def _full_name_compute(rec):
    """employees.full_name: prefer 'name', else join firstName/middleName/lastName."""
    name = rec.get("name")
    if isinstance(name, str) and name.strip():
        return name
    parts = [rec.get("firstName") or "", rec.get("middleName") or "", rec.get("lastName") or ""]
    full = " ".join(p for p in parts if isinstance(p, str) and p.strip())
    return full or None


def _build_table_defs():
    c = lambda sql, json=None, type="nvarchar", compute=None: ColumnDef(sql, json, type, compute)

    defs = [
        TableDef("assets", "ams_assets", key_field="id", columns=[
            c("asset_id", "id"), c("ams_asset_id", "amsAssetId"),
            c("display_id", "displayId"), c("name", "name"),
            c("status", "status"), c("asset_type", "type"),
            c("category", "category"), c("make", "make"),
            c("site", "site"), c("current_site", "currentSite"),
            c("purchase_site", "purchaseSite"),
            c("assigned_to", "assignedTo"),
            c("assigned_to_subordinate", "assignedToSubordinate"),
            c("assigned_sub_text", "assignedSubText"),
            c("assigned_date", "assignedDate"),
            c("model", "model"), c("serial_number", "serialNumber"),
            c("vendor", "vendor"), c("purchase_date", "purchaseDate"),
            c("warranty_end", "warrantyEnd"), c("purchase_cost", "purchaseCost"),
        ]),
        TableDef("mobiles", "ams_mobiles", key_field="id", columns=[
            c("asset_id", "id"), c("ams_asset_id", "amsAssetId"),
            c("display_id", "displayId"), c("name", "name"),
            c("status", "status"), c("asset_type", "type"),
            c("category", "category"), c("make", "make"),
            c("site", "site"), c("current_site", "currentSite"),
            c("purchase_site", "purchaseSite"),
            c("assigned_to", "assignedTo"),
            c("assigned_to_subordinate", "assignedToSubordinate"),
            c("assigned_sub_text", "assignedSubText"),
            c("assigned_date", "assignedDate"),
            c("model", "model"), c("model_number", "modelNumber"),
            c("serial_number", "serialNumber"),
            c("imei1", "imei1"), c("imei2", "imei2"),
            c("battery_no", "batteryNo"), c("charger_no", "chargerNo"),
            c("sim_mobile_no", "simMobileNo"), c("vendor", "vendor"),
            c("purchase_date", "purchaseDate"), c("warranty_end", "warrantyEnd"),
            c("purchase_cost", "purchaseCost"),
        ]),
        TableDef("employees", "ams_employees", key_field="amsId", columns=[
            c("ams_id", "amsId"), c("emp_id", "empId"),
            c("emp_id_company", "empIdCompany"),
            c("full_name", None, compute=_full_name_compute),
            c("department", "department"), c("designation", "designation"),
            c("site", "site"),
            c("status", "status"),
            c("contact", "contact"), c("email", "email"),
            c("manager_ams_id", "managerAmsId"),
        ]),
        TableDef("assetTypes", "ams_asset_types", key_field="name", columns=[
            c("name", "name"), c("shortform", "shortform"), c("category", "category"), c("active", "active", "bit"),
        ]),
        TableDef("assetMakes", "ams_asset_makes", key_field="makeCode", columns=[
            c("make_code", "makeCode"), c("name", "name"), c("asset_type", "assetType"), c("active", "active", "bit"),
        ]),
        TableDef("assetCategories", "ams_asset_categories", key_field="name", columns=[
            c("name", "name"), c("used_on", "usedOn"), c("active", "active", "bit"),
        ]),
        TableDef("sites", "ams_sites", key_field="name", columns=[
            c("name", "name"), c("shortform", "shortform"), c("address", "address"), c("active", "active", "bit"),
        ]),
        TableDef("departments", "ams_departments", key_field="name", columns=[
            c("name", "name"), c("shortform", "shortform"), c("active", "active", "bit"),
        ]),
        TableDef("designations", "ams_designations", key_field="name", columns=[
            c("name", "name"), c("active", "active", "bit"),
        ]),
        TableDef("accessories", "ams_accessories", key_field="accCode", columns=[
            c("acc_code", "accCode"), c("name", "name"), c("asset_type", "assetType"), c("site", "site"), c("active", "active", "bit"),
        ]),
        TableDef("vendors", "ams_vendors", key_field="name", columns=[
            c("vendor_id", "vendorId"), c("name", "name"), c("category", "category"), c("city", "city"),
            c("contact_person", "contactPerson"), c("phone", "phone"), c("email", "email"),
            c("gstin", "gstin"), c("remarks", "remarks"), c("active", "active", "bit"),
        ]),
        TableDef("simOperators", "ams_sim_operators", key_field="name", columns=[
            c("name", "name"), c("helpline", "helpline"), c("website", "website"), c("active", "active", "bit"),
        ]),
        TableDef("simPlans", "ams_sim_plans", key_field="name", columns=[
            c("name", "name"), c("plan_type", "planType"), c("description", "description"), c("active", "active", "bit"),
        ]),
        TableDef("consumableCategories", "ams_consumable_categories", key_field="name", columns=[
            c("name", "name"), c("description", "description"), c("active", "active", "bit"),
        ]),
        TableDef("consumableUnits", "ams_consumable_units", key_field="name", columns=[
            c("name", "name"), c("description", "description"), c("active", "active", "bit"),
        ]),
        TableDef("sparePartCategories", "ams_spare_part_categories", key_field="name", columns=[
            c("name", "name"), c("description", "description"), c("active", "active", "bit"),
        ]),
        TableDef("vendorCategories", "ams_vendor_categories", key_field="name", columns=[
            c("name", "name"), c("description", "description"), c("active", "active", "bit"),
        ]),
        TableDef("printTerms", "ams_print_terms", key_field="termId", columns=[
            c("term_id", "termId"), c("rule_text", "text"), c("used_on", "usedOn"),
            c("sort_order", "sortOrder", "int"), c("active", "active", "bit"),
        ]),
        TableDef("consumables", "ams_consumables", key_field="consumableId", columns=[
            c("consumable_id", "consumableId"), c("name", "name"),
            c("category", "category"), c("unit", "unit"), c("site", "site"),
            c("qty", "qty", "int"), c("reorder_level", "reorderLevel", "int"),
            c("restock_date", "restockDate"), c("warranty_date", "warrantyDate"),
            c("unit_cost", "unitCost"), c("vendor", "vendor"), c("remarks", "remarks"),
        ]),
        TableDef("consumableLog", "ams_consumable_log", key_field=None, columns=[
            c("log_date", "date"), c("consumable_id", "consumableId"),
            c("name", "name"), c("site", "site"), c("log_type", "type"),
            c("qty", "qty", "int"), c("by_whom", "by"), c("remarks", "remarks"),
        ]),
        TableDef("spareParts", "ams_spare_parts", key_field="partId", columns=[
            c("part_id", "partId"), c("name", "name"),
            c("category", "category"), c("asset_type", "assetType"),
            c("site", "site"), c("qty", "qty", "int"),
            c("reorder_level", "reorderLevel", "int"),
            c("restock_date", "restockDate"), c("warranty_date", "warrantyDate"),
            c("unit_cost", "unitCost"), c("vendor", "vendor"), c("remarks", "remarks"),
        ]),
        TableDef("sparePartLog", "ams_spare_part_log", key_field=None, columns=[
            c("log_date", "date"), c("part_id", "partId"),
            c("name", "name"), c("site", "site"), c("log_type", "type"),
            c("qty", "qty", "int"), c("by_whom", "by"), c("remarks", "remarks"),
            c("asset_base_id", "assetBaseId"), c("asset_id_snapshot", "assetIdSnapshot"),
        ]),
        TableDef("simCards", "ams_sim_cards", key_field="simId", columns=[
            c("sim_id", "simId"), c("mobile_number", "mobileNumber"),
            c("operator", "operator"), c("plan_name", "plan"),
            c("status", "status"), c("assigned_to", "assignedTo"),
            c("iccid", "iccid"), c("activation_date", "activationDate"),
            c("vendor", "vendor"), c("cost", "cost"),
            c("assigned_date", "assignedDate"),
            c("assigned_to_subordinate", "assignedToSubordinate"),
            c("assigned_sub_text", "assignedSubText"),
            c("linked_mobile_id", "linkedMobileId"),
            c("personal_mobile", "personalMobile", "bit"), c("site", "site"),
            c("remarks", "remarks"),
        ]),
        TableDef("users", "ams_user_profiles", key_field="username", columns=[
            c("username", "username"), c("role", "role"), c("display_name", "displayName"),
            c("email", "email"), c("contact_no", "contactNo"), c("address", "address"),
            c("dob", "dob"), c("gender", "gender"), c("site", "site"),
            c("linked_employee", "linkedEmployee"),
            c("remarks", "remarks"), c("active", "active", "bit"),
        ]),
        TableDef("exitRecords", "ams_exit_records", key_field="exitId", columns=[
            c("exit_id", "exitId"), c("ams_id", "amsId"), c("emp_name", "empName"),
        ]),
        TableDef("mobileHistory", "ams_mobile_history", key_field=None, columns=[
            c("event_date", "date"), c("action", "action"),
            c("mobile_id", "mobileId"), c("display_id", "displayId"),
            c("ams_asset_id", "amsAssetId"), c("assigned_to", "assignedTo"),
            c("emp_id", "empId"), c("emp_name", "empName"), c("emp_dept", "empDept"),
            c("assigned_to_subordinate", "assignedToSubordinate"),
            c("assigned_sub_text", "assignedSubText"),
            c("accessories", "accessories"), c("status_after", "statusLabel"),
            c("item_id_full", "assetIdFull"), c("reason", "reason"),
            c("remarks", "remarks"), c("note", "note"), c("source", "source"),
            c("actor_username", "actorUsername"), c("actor_role", "actorRole"),
        ]),
        TableDef("assignmentEvents", "ams_assignment_events", key_field=None, columns=[
            c("event_date", "date"), c("action", "action"),
            c("item_kind", "itemKind"), c("item_key", "itemKey"),
            c("assigned_to", "assignedTo"), c("emp_id", "empId"),
            c("emp_name", "empName"), c("emp_dept", "empDept"),
            c("assigned_to_subordinate", "assignedToSubordinate"),
            c("assigned_sub_text", "assignedSubText"),
            c("accessories", "accessories"), c("status_after", "statusLabel"),
            c("item_id_full", "assetIdFull"), c("remarks", "remarks"),
            c("actor_username", "actorUsername"), c("actor_role", "actorRole"),
        ]),
        TableDef("activityLog", "ams_activity_log", key_field=None, columns=[
            c("log_time", "time"), c("actor_role", "actorRole"),
            c("actor_username", "actorUsername"), c("page", "page"),
            c("log_type", "type"), c("message", "message"),
        ]),
        TableDef("notifications", "ams_notifications", key_field=None, columns=[
            c("notif_time", "time"), c("notif_type", "type"),
            c("message", "message"), c("actor_username", "actorUsername"),
            c("actor_role", "actorRole"), c("page", "page"),
        ]),
        TableDef("company", "ams_company", fixed_key="company", is_document=True, columns=[
            c("name", "companyName"), c("address", "address"), c("slogan", "slogan"),
            c("hr_admin_contact", "hrAdminContact"), c("head_title", "headTitle"),
            c("head_contact", "headContact"),
        ]),
        TableDef("roleAccess", "ams_documents", fixed_key="roleAccess", is_document=True, columns=[]),
        TableDef("reportPrefs", "ams_documents", fixed_key="reportPrefs", is_document=True, columns=[]),
        TableDef("accessRights", "ams_documents", fixed_key="accessRights", is_document=True, columns=[]),
        TableDef("portalPrefs", "ams_documents", fixed_key="portalPrefs", is_document=True, columns=[]),
    ]
    return defs


TABLE_DEFS = _build_table_defs()
ALLOWED_KEYS = {d.key for d in TABLE_DEFS}
KEY_INDEX = {d.key: d for d in TABLE_DEFS}


class CollectionSaveError(Exception):
    def __init__(self, collection, key_field, key_value):
        super().__init__(f"Duplicate {key_field} '{key_value}' in collection '{collection}'.")


VALID_THEMES = (
    "obsidian", "slate", "midnight", "emerald",
    "amethyst", "copper", "arctic",
)
DEFAULT_THEME = "obsidian"


# ---------------------------------------------------------------------------
# Engine
# ---------------------------------------------------------------------------


class AmsDb:
    def __init__(self, conn_string):
        self.conn_string = conn_string
        self.db_name = "AMS-v4-0"
        self.master_conn_string = re.sub(r"(?i)DATABASE=[^;]*", "DATABASE=master", conn_string)

    # ---- connection helpers -------------------------------------------------
    def connect(self, conn_string=None):
        return pyodbc.connect(conn_string or self.conn_string)

    @staticmethod
    def scalar(conn, sql, params=None):
        cur = conn.cursor()
        cur.execute(sql, params or [])
        row = cur.fetchone()
        return row[0] if row else None

    @staticmethod
    def exec(conn, sql, params=None):
        cur = conn.cursor()
        cur.execute(sql, params or [])
        conn.commit()

    @staticmethod
    def execute(conn, sql, params=None):
        """Execute without committing (for callers that own the transaction)."""
        cur = conn.cursor()
        cur.execute(sql, params or [])

    # ---- init ---------------------------------------------------------------
    def initialize(self):
        self.ensure_database_exists()
        self.ensure_schema()
        self.ensure_seed_users()
        self.repair_truncated_user_roles()
        self.migrate_legacy_collections()
        self.ensure_seed_lookups()
        self.backfill_mobile_history()

    def ensure_database_exists(self):
        try:
            conn = pyodbc.connect(self.master_conn_string)
            try:
                self.exec(conn, f"IF DB_ID(?) IS NULL CREATE DATABASE [{self.db_name}];", [self.db_name])
            finally:
                conn.close()
        except pyodbc.Error:
            # Permission denied to create a database - the user should run
            # Setup-AMS-v4-0.bat (sqlcmd) as administrator. The schema step
            # below still runs against the existing database.
            pass

    def ensure_schema(self):
        conn = pyodbc.connect(self.conn_string)
        try:
            self.exec(conn, SCHEMA_TABLES_SQL)
            self.exec(conn, SCHEMA_ALTERS_SQL)
            self.exec(conn, SCHEMA_INDEXES_SQL)
        finally:
            conn.close()

    def repair_truncated_user_roles(self):
        """Restore login roles truncated to a single character by the old
        ISNULL(?, role) update. Only unknown roles are rewritten; valid
        roles and future users are left unchanged."""
        conn = pyodbc.connect(self.conn_string)
        try:
            self.exec(conn, REPAIR_TRUNCATED_ROLES_SQL)
        finally:
            conn.close()

    def ensure_seed_users(self):
        conn = pyodbc.connect(self.conn_string)
        try:
            for seed in SEED_USERS:
                cur = conn.cursor()
                cur.execute(
                    "SELECT password_hash, password_salt FROM dbo.ams_users WHERE username = ?",
                    [seed["username"]],
                )
                row = cur.fetchone()
                existing_hash = row[0] if row else None
                existing_salt = row[1] if row else None
                # Never reset an existing account's password/role/active flag on
                # startup: an admin may have changed or deactivated it, and
                # rewriting it would restore a known password after every
                # restart. Only placeholder rows (from AMS-v4-0.sql) are fixed.
                if (
                    existing_hash is not None
                    and _looks_like_real_secret(existing_hash)
                    and _looks_like_real_secret(existing_salt)
                ):
                    continue
                salt = crypto.new_salt()
                digest = crypto.hash_password(seed["password"], salt)
                if existing_hash is not None:
                    self.exec(
                        conn,
                        "UPDATE dbo.ams_users SET password_hash = ?, password_salt = ?, role = ?, active = 1, must_change_password = 0 WHERE username = ?",
                        [digest, salt, seed["role"], seed["username"]],
                    )
                else:
                    self.exec(
                        conn,
                        "INSERT INTO dbo.ams_users (username, password_hash, password_salt, role, linked_employee, email, remarks, active, display_name, must_change_password) "
                        "VALUES (?, ?, ?, ?, NULL, ?, ?, 1, ?, 0);",
                        [seed["username"], digest, salt, seed["role"], seed["email"], seed["remarks"], seed["display_name"]],
                    )
                    self.record_password_history(conn, seed["username"], digest, salt)
        finally:
            conn.close()

    def migrate_legacy_collections(self):
        conn = pyodbc.connect(self.conn_string)
        try:
            legacy_exists = (
                self.scalar(conn, "SELECT COUNT(1) FROM sys.tables WHERE name = 'ams_collections'") or 0
            ) > 0
            if not legacy_exists:
                return
            for d in TABLE_DEFS:
                count = self.scalar(conn, f"SELECT COUNT(1) FROM dbo.{d.table}") or 0
                if count > 0:
                    continue
                legacy = self.scalar(
                    conn,
                    "SELECT data_json FROM dbo.ams_collections WHERE collection_key = ?",
                    [d.key],
                )
                if not legacy:
                    continue
                try:
                    root = json.loads(legacy)
                    if d.is_document and not isinstance(root, dict):
                        continue
                    if not d.is_document and not isinstance(root, list):
                        continue
                    self.save_collection(d.key, legacy)
                except (ValueError, json.JSONDecodeError):
                    continue
        finally:
            conn.close()

    def ensure_seed_lookups(self):
        conn = pyodbc.connect(self.conn_string)
        try:
            for key, data in SEED_LOOKUPS.items():
                d = KEY_INDEX.get(key)
                if d is None:
                    continue
                count = self.scalar(conn, f"SELECT COUNT(1) FROM dbo.{d.table}") or 0
                if count > 0:
                    continue
                self.save_collection(key, data)
        finally:
            conn.close()

    def backfill_mobile_history(self):
        """Populate dbo.ams_mobile_history once from history arrays already
        stored inside dbo.ams_mobiles.data_json. Runs only while the history
        table is empty, so a re-init never duplicates rows and every later
        event is appended live by the API (mobileHistory collection)."""
        conn = pyodbc.connect(self.conn_string)
        try:
            existing = self.scalar(conn, "SELECT COUNT(1) FROM dbo.ams_mobile_history") or 0
            if existing > 0:
                return 0
            cur = conn.cursor()
            cur.execute("SELECT record_key, data_json FROM dbo.ams_mobiles ORDER BY row_id")
            rows = cur.fetchall()
            inserted = 0
            for mobile_key, data_json in rows:
                try:
                    mobile = json.loads(data_json)
                except (TypeError, ValueError):
                    continue
                if not isinstance(mobile, dict):
                    continue
                history = mobile.get("history")
                if not isinstance(history, list):
                    continue
                for hist in history:
                    if not isinstance(hist, dict):
                        continue
                    rec = build_mobile_history_record(mobile, hist)
                    self._insert_row(conn, KEY_INDEX["mobileHistory"],
                                     mobile_key or uuid.uuid4().hex, rec)
                    inserted += 1
            conn.commit()
            return inserted
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    # ---- collections ---------------------------------------------------------
    def get_collections_version(self):
        """Row count + newest updated_at per table, hashed into an ETag so the
        bulk endpoint can answer 304 Not Modified."""
        parts = []
        for d in TABLE_DEFS:
            parts.append(
                f"SELECT N'{d.key}' AS k, COUNT_BIG(*) AS c, "
                "DATEDIFF_BIG(MICROSECOND, '1970-01-01', "
                f"COALESCE(MAX(updated_at), '1970-01-01')) AS t FROM dbo.{d.table}"
            )
        sql = "\nUNION ALL\n".join(parts) + "\nORDER BY k;"
        conn = pyodbc.connect(self.conn_string)
        try:
            cur = conn.cursor()
            cur.execute(sql)
            rows = cur.fetchall()
        finally:
            conn.close()
        version = "".join(f"{k}:{int(c)}:{int(t)}\n" for k, c, t in rows)
        return hashlib.sha256(version.encode("utf-8")).hexdigest()[:32]

    def get_all_collections(self):
        """Return every collection in ONE database round-trip so startup does
        not pay ~28 separate connection/query costs."""
        parts = []
        for d in TABLE_DEFS:
            if d.is_document:
                parts.append(
                    f"SELECT N'{d.key}' AS collection_key, data_json, CAST(0 AS BIGINT) AS row_id "
                    f"FROM dbo.{d.table} WHERE record_key = N'{d.fixed_key}'"
                )
            else:
                parts.append(
                    f"SELECT N'{d.key}' AS collection_key, data_json, row_id FROM dbo.{d.table}"
                )
        sql = "\nUNION ALL\n".join(parts) + "\nORDER BY collection_key, row_id;"

        rows_by_key = {}
        docs = {}
        conn = pyodbc.connect(self.conn_string)
        try:
            cur = conn.cursor()
            cur.execute(sql)
            for key, data_json, _row_id in cur.fetchall():
                if data_json is None:
                    continue
                d = KEY_INDEX.get(key)
                if d is not None and d.is_document:
                    docs[key] = data_json
                else:
                    rows_by_key.setdefault(key, []).append(data_json)
        finally:
            conn.close()

        result = {}
        for d in TABLE_DEFS:
            if d.is_document:
                if d.key in docs:
                    result[d.key] = docs[d.key]
            else:
                rows = rows_by_key.get(d.key) or []
                result[d.key] = "[]" if not rows else "[" + ",".join(rows) + "]"
        return result

    def get_collection(self, key):
        d = KEY_INDEX.get(key)
        if d is None:
            return None
        conn = pyodbc.connect(self.conn_string)
        try:
            if d.is_document:
                result = self.scalar(
                    conn,
                    f"SELECT data_json FROM dbo.{d.table} WHERE record_key = ?",
                    [d.fixed_key],
                )
                return result
            jsons = []
            cur = conn.cursor()
            cur.execute(f"SELECT data_json FROM dbo.{d.table} ORDER BY row_id")
            for row in cur.fetchall():
                jsons.append(row[0])
            if not jsons:
                return "[]"
            return "[" + ",".join(jsons) + "]"
        finally:
            conn.close()

    def save_collection(self, key, data_json):
        d = KEY_INDEX.get(key)
        if d is None:
            return
        conn = pyodbc.connect(self.conn_string)
        try:
            if d.is_document:
                self.execute(conn, f"DELETE FROM dbo.{d.table} WHERE record_key = ?", [d.fixed_key])
                doc = json.loads(data_json)
                if isinstance(doc, dict):
                    self._insert_row(conn, d, d.fixed_key, doc)
                conn.commit()
            else:
                self.execute(conn, f"DELETE FROM dbo.{d.table}")
                doc = json.loads(data_json)
                if isinstance(doc, list):
                    seen = set()
                    for rec in doc:
                        if not isinstance(rec, dict):
                            continue
                        record_key = self._resolve_record_key(rec, d)
                        if d.key_field and record_key.lower() in seen:
                            raise CollectionSaveError(key, d.key_field, record_key)
                        seen.add(record_key.lower())
                        self._insert_row(conn, d, record_key, rec)
                conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    @staticmethod
    def _resolve_record_key(rec, d):
        if d.key_field and isinstance(rec.get(d.key_field), str):
            v = rec[d.key_field]
            if v and v.strip():
                return v
        return uuid.uuid4().hex

    @staticmethod
    def _column_value(rec, col):
        if col.compute is not None:
            return col.compute(rec)
        if not col.json:
            return None
        if col.json not in rec or rec[col.json] is None:
            return None
        value = rec[col.json]
        if col.type == "int":
            return int(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None
        if col.type == "bit":
            return bool(value) if isinstance(value, bool) else (value is True or value == "true")
        if isinstance(value, bool):
            return "true" if value else "false"
        if isinstance(value, (int, float)):
            return str(value)
        return value if isinstance(value, str) else None

    def _insert_row(self, conn, d, record_key, rec):
        cols = ["record_key"]
        vals = [record_key]
        for col in d.columns:
            value = self._column_value(rec, col)
            cols.append(col.sql)
            vals.append(value)
        cols.append("data_json")
        vals.append(json.dumps(rec, ensure_ascii=False))
        placeholders = ", ".join("?" * len(vals))
        self.execute(
            conn,
            f"INSERT INTO dbo.{d.table} ({', '.join(cols)}) VALUES ({placeholders});",
            vals,
        )

    # ---- users / login -------------------------------------------------------
    _USER_COLUMNS = (
        "username, password_hash, password_salt, role, linked_employee, email, remarks, active, "
        "display_name, contact_no, address, dob, gender, site, token_version, must_change_password"
    )

    def get_user_preferences(self, username):
        """Return the per-user UI preferences row (theme, sidebar pin)."""
        conn = pyodbc.connect(self.conn_string)
        try:
            cur = conn.cursor()
            cur.execute(
                "SELECT theme, sidebar_pinned FROM dbo.ams_user_preferences WHERE username = ?;",
                [username],
            )
            row = cur.fetchone()
            theme = row[0] if row and row[0] in VALID_THEMES else DEFAULT_THEME
            pinned = bool(row[1]) if row else False
            return {"theme": theme, "sidebarPinned": pinned}
        finally:
            conn.close()

    def save_user_preferences(self, username, theme, sidebar_pinned):
        conn = pyodbc.connect(self.conn_string)
        try:
            cur = conn.cursor()
            cur.execute(
                "SELECT COUNT(1) FROM dbo.ams_user_preferences WHERE username = ?;",
                [username],
            )
            exists = (cur.fetchone()[0] or 0) > 0
            if exists:
                cur.execute(
                    "UPDATE dbo.ams_user_preferences "
                    "SET theme = ?, sidebar_pinned = ?, updated_at = SYSUTCDATETIME() "
                    "WHERE username = ?;",
                    [theme, bool(sidebar_pinned), username],
                )
            else:
                cur.execute(
                    "INSERT INTO dbo.ams_user_preferences (username, theme, sidebar_pinned) "
                    "VALUES (?, ?, ?);",
                    [username, theme, bool(sidebar_pinned)],
                )
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {"theme": theme, "sidebarPinned": bool(sidebar_pinned)}

    def _row_to_user(self, row):
        return {
            "username": row[0],
            "password_hash": row[1],
            "password_salt": row[2],
            "role": row[3],
            "linked_employee": row[4],
            "email": row[5],
            "remarks": row[6],
            "active": bool(row[7]),
            "display_name": row[8],
            "contact_no": row[9],
            "address": row[10],
            "dob": row[11],
            "gender": row[12],
            "site": row[13],
            "token_version": int(row[14] or 0) if len(row) > 14 else 0,
            "must_change_password": bool(row[15]) if len(row) > 15 and row[15] is not None else False,
        }

    def find_user(self, username):
        conn = pyodbc.connect(self.conn_string)
        try:
            cur = conn.cursor()
            cur.execute(f"SELECT {self._USER_COLUMNS} FROM dbo.ams_users WHERE username = ?;", [username])
            row = cur.fetchone()
            return self._row_to_user(row) if row else None
        finally:
            conn.close()

    def list_users(self):
        conn = pyodbc.connect(self.conn_string)
        try:
            cur = conn.cursor()
            cur.execute(f"SELECT {self._USER_COLUMNS} FROM dbo.ams_users ORDER BY username;")
            return [self._row_to_user(row) for row in cur.fetchall()]
        finally:
            conn.close()

    def verify_password(self, user, password):
        return crypto.verify_password(password, user["password_salt"], user["password_hash"])

    def record_password_history(self, conn, username, digest, salt, keep=3):
        """Append a password hash and keep only the latest `keep` entries."""
        self.execute(
            conn,
            "INSERT INTO dbo.ams_password_history (username, password_hash, password_salt) "
            "VALUES (?, ?, ?);",
            [username, digest, salt],
        )
        self.execute(
            conn,
            "DELETE FROM dbo.ams_password_history "
            "WHERE username = ? AND id NOT IN ("
            "SELECT TOP (?) id FROM dbo.ams_password_history "
            "WHERE username = ? ORDER BY id DESC);",
            [username, int(keep), username],
        )

    def password_history(self, username):
        """Most recent stored password entries for a username (newest first)."""
        conn = pyodbc.connect(self.conn_string)
        try:
            cur = conn.cursor()
            cur.execute(
                "SELECT TOP (3) password_hash, password_salt FROM dbo.ams_password_history "
                "WHERE username = ? ORDER BY id DESC;",
                [username],
            )
            return [
                {"password_hash": row[0], "password_salt": row[1]}
                for row in cur.fetchall()
            ]
        finally:
            conn.close()

    def create_user(self, username, password, role, linked_employee, email, remarks, active,
                    site=None, display_name=None, must_change_password=True):
        salt = crypto.new_salt()
        digest = crypto.hash_password(password, salt)
        conn = pyodbc.connect(self.conn_string)
        try:
            self.execute(
                conn,
                "INSERT INTO dbo.ams_users (username, password_hash, password_salt, role, linked_employee, email, remarks, active, display_name, site, must_change_password) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);",
                [username, digest, salt, role, linked_employee, email, remarks, bool(active),
                 display_name if display_name is not None else linked_employee, site,
                 bool(must_change_password)],
            )
            self.record_password_history(conn, username, digest, salt)
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def update_user(self, username, new_password, role, linked_employee, email, remarks, active,
                    display_name, contact_no, address, dob, gender, site=None,
                    must_change_password=None):
        # Omit role / linked_employee / active when the caller did not send a
        # value. The previous ISNULL(?, col) form truncated "Supreme Root" to
        # "S" because a NULL NVARCHAR parameter is inferred as NVARCHAR(1).
        sets = []
        params = []
        if role:
            sets.append("role = ?")
            params.append(role)
        if linked_employee is not None:
            sets.append("linked_employee = ?")
            params.append(linked_employee)
        sets.append("email = ?")
        params.append(email)
        sets.append("remarks = ?")
        params.append(remarks)
        if active is not None:
            sets.append("active = ?")
            params.append(bool(active))
        sets.append("display_name = ?")
        params.append(display_name)
        sets.append("contact_no = ?")
        params.append(contact_no)
        sets.append("address = ?")
        params.append(address)
        sets.append("dob = ?")
        params.append(dob)
        sets.append("gender = ?")
        params.append(gender)
        if site is not None:
            sets.append("site = ?")
            params.append(site)
        if must_change_password is not None:
            sets.append("must_change_password = ?")
            params.append(bool(must_change_password))
        new_hash = None
        new_salt = None
        if new_password:
            new_salt = crypto.new_salt()
            new_hash = crypto.hash_password(new_password, new_salt)
            sets.append("password_hash = ?")
            sets.append("password_salt = ?")
            sets.append("token_version = ISNULL(token_version, 0) + 1")
            params.extend([new_hash, new_salt])
        params.append(username)
        conn = pyodbc.connect(self.conn_string)
        try:
            cur = conn.cursor()
            cur.execute(
                f"UPDATE dbo.ams_users SET {', '.join(sets)} WHERE username = ?;",
                params,
            )
            if new_password:
                self.record_password_history(conn, username, new_hash, new_salt)
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def delete_user(self, username):
        conn = pyodbc.connect(self.conn_string)
        try:
            cur = conn.cursor()
            cur.execute("DELETE FROM dbo.ams_users WHERE username = ?;", [username])
            cur.execute("DELETE FROM dbo.ams_user_sessions WHERE username = ?;", [username])
            cur.execute("DELETE FROM dbo.ams_password_history WHERE username = ?;", [username])
            conn.commit()
        finally:
            conn.close()

    def bump_token_version(self, username):
        """Invalidate every existing token for the account."""
        conn = pyodbc.connect(self.conn_string)
        try:
            self.exec(
                conn,
                "UPDATE dbo.ams_users SET token_version = ISNULL(token_version, 0) + 1 "
                "WHERE username = ?;",
                [username],
            )
        finally:
            conn.close()

    # ---- sessions (limited concurrent logins per user) --------------------
    def prune_sessions(self):
        """Drop session rows whose token has already expired."""
        conn = pyodbc.connect(self.conn_string)
        try:
            self.exec(
                conn,
                "DELETE FROM dbo.ams_user_sessions WHERE expires_at < SYSUTCDATETIME();",
            )
        finally:
            conn.close()

    def create_session(self, jti, username, expires_at, max_sessions):
        """Register a login session, enforcing the concurrent-session cap.

        Returns None when the session was created, or the current active count
        when the cap would be exceeded (the caller then refuses the login).
        Expired sessions are pruned first, so slots free up automatically.
        """
        if not jti:
            return None
        conn = pyodbc.connect(self.conn_string)
        try:
            self.exec(
                conn,
                "DELETE FROM dbo.ams_user_sessions WHERE expires_at < SYSUTCDATETIME();",
            )
            cur = conn.cursor()
            cur.execute(
                "SELECT COUNT(*) FROM dbo.ams_user_sessions "
                "WHERE username = ? AND revoked_at IS NULL;",
                [username],
            )
            active = int(cur.fetchone()[0] or 0)
            if active >= int(max_sessions):
                return active
            self.exec(
                conn,
                "DELETE FROM dbo.ams_user_sessions WHERE jti = ?;",
                [jti],
            )
            self.exec(
                conn,
                "INSERT INTO dbo.ams_user_sessions (jti, username, expires_at) "
                "VALUES (?, ?, ?);",
                [jti, username, expires_at],
            )
            return None
        finally:
            conn.close()

    def revoke_token(self, jti, username=None, expires_at=None):
        """Revoke one session (its ``jti``) so only that system logs out.

        Logout must not bump the user-wide token_version: that would sign the
        user out on every other system/browser too.
        """
        if not jti:
            return
        conn = pyodbc.connect(self.conn_string)
        try:
            self.exec(
                conn,
                "UPDATE dbo.ams_user_sessions SET revoked_at = SYSUTCDATETIME() "
                "WHERE jti = ?;",
                [jti],
            )
            self.exec(
                conn,
                "DELETE FROM dbo.ams_user_sessions WHERE expires_at < SYSUTCDATETIME();",
            )
        finally:
            conn.close()

    def touch_session(self, jti, expires_at):
        """Renew a session's expiry on token refresh (same jti, same slot).

        Keeping the same jti means a sibling tab in the same browser that still
        holds the previous token copy is not locked out; the old token simply
        stops working at its own embedded ``exp`` as before.
        """
        if not jti:
            return
        conn = pyodbc.connect(self.conn_string)
        try:
            self.exec(
                conn,
                "UPDATE dbo.ams_user_sessions SET expires_at = ? "
                "WHERE jti = ? AND revoked_at IS NULL;",
                [expires_at, jti],
            )
        finally:
            conn.close()

    def is_session_valid(self, jti):
        """True only while the session row exists, is not revoked, and is live.

        The session ledger is authoritative: a validly-signed token whose row
        was pruned (expired) or revoked is rejected.
        """
        if not jti:
            return False
        conn = pyodbc.connect(self.conn_string)
        try:
            cur = conn.cursor()
            cur.execute(
                "SELECT 1 FROM dbo.ams_user_sessions "
                "WHERE jti = ? AND revoked_at IS NULL "
                "AND expires_at > SYSUTCDATETIME();",
                [jti],
            )
            return cur.fetchone() is not None
        finally:
            conn.close()

    def revoke_all_sessions(self, username):
        conn = pyodbc.connect(self.conn_string)
        try:
            self.exec(
                conn,
                "UPDATE dbo.ams_user_sessions SET revoked_at = SYSUTCDATETIME() "
                "WHERE username = ? AND revoked_at IS NULL;",
                [username],
            )
        finally:
            conn.close()


    def log_error(
        self,
        source,
        level,
        category,
        message,
        detail=None,
        page=None,
        actor_username=None,
        endpoint=None,
        ip_address=None,
        actor_role="System Log",
    ):
        """Insert error-log rows always filed under Actor Role "System Log"."""
        import ams.errors as errors

        entry = errors.make_entry(
            source=source,
            level=level,
            category=category,
            message=message,
            detail=detail,
            page=page,
            actor_username=actor_username,
            endpoint=endpoint,
            ip_address=ip_address,
        )
        try:
            conn = pyodbc.connect(self.conn_string)
            try:
                cur = conn.cursor()
                cur.execute(
                    "INSERT INTO dbo.ams_error_log "
                    "(source, level, category, page, actor_role, actor_username, endpoint, message, detail, ip_address) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);",
                    [
                        entry["source"], entry["level"], entry["category"], entry["page"],
                        errors.SYSTEM_ACTOR_ROLE, entry["actorUsername"], entry["endpoint"],
                        entry["message"], entry["detail"], entry["ip"],
                    ],
                )
                conn.commit()
                return True
            finally:
                conn.close()
        except Exception as ex:  # noqa: BLE001 - logging must never block the operation
            logger.warning("error log write failed: %s", ex)
            try:
                from django.conf import settings as _settings

                errors.append_fallback(_settings.FRONTEND_ROOT, entry)
            except Exception:  # noqa: BLE001 - fallback write is best-effort too
                pass
            return False

    def list_errors(self, limit=500):
        """Newest-first error rows; Actor Role is always forced to System Log."""
        import ams.errors as errors

        safe_limit = max(1, min(int(limit or 500), 1000))
        conn = pyodbc.connect(self.conn_string)
        try:
            cur = conn.cursor()
            cur.execute(
                f"SELECT TOP ({safe_limit}) error_time, source, level, category, page, "
                "actor_username, endpoint, message, detail, ip_address "
                "FROM dbo.ams_error_log ORDER BY error_time DESC, error_id DESC;"
            )
            rows = []
            for row in cur.fetchall():
                rows.append({
                    "time": row[0].isoformat() if hasattr(row[0], "isoformat") else str(row[0] or ""),
                    "source": row[1],
                    "level": row[2],
                    "category": row[3],
                    "page": row[4],
                    "actorRole": errors.SYSTEM_ACTOR_ROLE,
                    "actorUsername": row[5],
                    "endpoint": row[6],
                    "message": row[7],
                    "detail": row[8],
                    "ip": row[9],
                    "fallback": False,
                })
            return rows
        finally:
            conn.close()

    def clear_errors(self):
        conn = pyodbc.connect(self.conn_string)
        try:
            cur = conn.cursor()
            cur.execute("DELETE FROM dbo.ams_error_log;")
            conn.commit()
            return True
        finally:
            conn.close()

    def log_security_event(self, event_type, username=None, actor=None, detail=None, ip=None):
        """Best-effort audit write; never raises and never stores secrets."""
        try:
            conn = pyodbc.connect(self.conn_string)
            try:
                self.exec(
                    conn,
                    "INSERT INTO dbo.ams_security_log "
                    "(event_type, username, actor, detail, ip_address) "
                    "VALUES (?, ?, ?, ?, ?);",
                    [event_type, username, actor, detail, ip],
                )
            finally:
                conn.close()
        except Exception as ex:  # noqa: BLE001 - logging must never block the operation
            import logging

            logging.getLogger(__name__).warning("security log write failed: %s", ex)

    @staticmethod
    def ensure_backup_folder(project_root):
        dest_folder = os.path.abspath(os.path.join(project_root, "SQL-DB-Backup"))
        os.makedirs(dest_folder, exist_ok=True)
        return dest_folder

    def backup_database(self, project_root):
        dest_folder = self.ensure_backup_folder(project_root)
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        file_name = "AMS-v4-0-" + stamp + ".bak"
        dest_path = os.path.join(dest_folder, file_name)
        conn = pyodbc.connect(self.master_conn_string, autocommit=True)
        conn.timeout = 600
        # SQL Server writes the .bak straight into SQL-DB-Backup. Its service
        # account has no write access to the project folder by default, so grant
        # it for the duration of the backup and revoke it in finally. This avoids
        # reading SQL Server's Program Files Backup folder, which the API process
        # cannot access.
        service_account = self._try_get_sql_service_account(conn)
        granted = False
        compressed = True
        try:
            if service_account:
                self._grant_folder_access(dest_folder, service_account)
                granted = True
            cur = conn.cursor()
            sql_esc = dest_path.replace("'", "''")
            try:
                cur.execute(
                    "BACKUP DATABASE [" + self.db_name + "] TO DISK = N'" + sql_esc
                    + "' WITH COPY_ONLY, COMPRESSION, INIT;"
                )
            except pyodbc.Error:
                compressed = False
                cur.execute(
                    "BACKUP DATABASE [" + self.db_name + "] TO DISK = N'" + sql_esc
                    + "' WITH COPY_ONLY, INIT;"
                )
        finally:
            if granted:
                try:
                    self._revoke_folder_access(dest_folder, service_account)
                except Exception:  # noqa: BLE001 - never mask the backup result
                    pass
            conn.close()
        note = "" if compressed else (
            "SQL Server does not support compressed backups on this edition; the file is uncompressed."
        )
        bytes_len = os.path.getsize(dest_path) if os.path.isfile(dest_path) else 0
        return {
            "ok": True,
            "fileName": file_name,
            "folder": "SQL-DB-Backup",
            "path": dest_path,
            "sqlPath": dest_path,
            "bytes": bytes_len,
            "compressed": compressed,
            "note": note,
        }

    @staticmethod
    def _try_get_sql_service_account(conn):
        # Prefer the real service account (handles domain accounts). Fall back to
        # the well-known per-instance virtual account when VIEW SERVER STATE is
        # not granted to the API's login.
        try:
            cur = conn.cursor()
            cur.execute(
                "SELECT TOP 1 service_account FROM sys.dm_server_services "
                "WHERE servicename LIKE 'SQL Server (%';"
            )
            row = cur.fetchone()
            if row and row[0] and str(row[0]).strip():
                return str(row[0])
        except Exception:  # noqa: BLE001 - fall through to the derived account
            pass
        try:
            cur = conn.cursor()
            cur.execute("SELECT CAST(SERVERPROPERTY('InstanceName') AS NVARCHAR(256));")
            row = cur.fetchone()
            instance = row[0] if row else None
            if instance and str(instance).strip():
                return "NT SERVICE\\MSSQL$" + str(instance)
            return "NT SERVICE\\MSSQLSERVER"
        except Exception:  # noqa: BLE001
            return None

    @staticmethod
    def _grant_folder_access(folder, account):
        AmsDb._run_icacls(
            folder, "/grant", account + ":(OI)(CI)M",
            "Could not grant the SQL Server service account write access to SQL-DB-Backup.",
        )

    @staticmethod
    def _revoke_folder_access(folder, account):
        AmsDb._run_icacls(
            folder, "/remove", account,
            "Could not revoke the SQL Server service account access to SQL-DB-Backup.",
        )

    @staticmethod
    def _run_icacls(folder, verb, account, error):
        import subprocess

        proc = subprocess.run(
            ["icacls", folder, verb, account],
            capture_output=True, text=True, check=False,
        )
        if proc.returncode != 0:
            raise OSError(error + " " + (proc.stderr or "").strip())


def get_db():
    from django.conf import settings
    return AmsDb(settings.DATABASES["default"]["OPTIONS"]["conn_string"])
