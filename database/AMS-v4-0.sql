/* =============================================================================
   AMS-v4-0 DATABASE SCRIPT  (relational schema)
   -----------------------------------------------------------------------------
   Creates the AMS-v4-0 database and the full relational schema used by the
   Asset Management System live portal.

   DESIGN NOTES (v2 - per-entity tables)
   -----------------------------------------------------------------------------
   Previous versions stored every business entity as a JSON document in a single
   dbo.ams_collections table (one row per collection: "assets", "employees",
   "simCards", ...). This version replaces that single collector table with one
   table per entity, so data is queryable, indexable and joinable with real SQL.

   Each table follows the same shape:
     - row_id      : identity column that preserves the order in which records
                     are saved (the frontend stores its in-memory arrays in
                     display order and replaces them wholesale).
     - record_key  : the record's natural key from the application
                     (asset id, employee AMS id, sim id, vendor name, ...).
     - typed columns: the key business fields promoted to real columns so the
                     data can be reported on / queried directly.
     - data_json   : the full JSON record (the frontend reads/writes the whole
                     record object; the typed columns mirror the important
                     fields for querying while data_json preserves everything).
     - updated_at  : last-write timestamp.

   Login accounts are fully relational in dbo.ams_users (security critical,
   PBKDF2-SHA256 hashed passwords + JWT sessions).

   The old dbo.ams_collections table is deliberately NOT dropped - existing
   databases keep their legacy rows untouched, and the backend migrates them
   into the new per-entity tables on first run (see db.py).

   IDEMPOTENT: safe to run more than once (IF NOT EXISTS guards everywhere).

   HOW TO RUN ON WINDOWS
   -----------------------------------------------------------------------------
   Option 1 (recommended): double-click database\Setup-AMS-v4-0.bat
   Option 2 (manual, in SQL Server Management Studio):
       1. Open SSMS -> Connect to your SQL Server instance.
       2. Open this file (AMS-v4-0.sql).
       3. Press F5 / Execute. (If AMS-v4-0 does not exist yet it is created.)

   NOTE: The Django backend (server\ams_django) ALSO auto-creates the database,
   schema and seed data on first run, so this script is optional - it exists
   for manual preparation and as documentation of the schema.
   =============================================================================*/

/* ---- 1. Create the database (if missing) ----------------------------------- */
IF DB_ID(N'AMS-v4-0') IS NULL
BEGIN
    CREATE DATABASE [AMS-v4-0];
END
GO

IF DB_ID(N'AMS-v4-0') IS NULL
BEGIN
    RAISERROR(N'AMS-v4-0 database could not be created. Either create it manually in SSMS (CREATE DATABASE [AMS-v4-0]) or grant the current login the CREATE DATABASE permission, then re-run this script.', 16, 1);
END
GO

USE [AMS-v4-0];
GO

/* =============================================================================
   2) USERS  (relational - login is security critical)
   =========================================================================== */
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
        token_version   INT            NOT NULL DEFAULT 0,
        must_change_password BIT       NOT NULL DEFAULT 0
    );
END
GO

/* Password reuse history (last 3 per username) - see passwords.is_reused. */
IF OBJECT_ID(N'dbo.ams_password_history', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_password_history (
        id             INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        username       NVARCHAR(100)  NOT NULL,
        password_hash  NVARCHAR(256)  NOT NULL,
        password_salt  NVARCHAR(100)  NOT NULL,
        set_at         DATETIME2      NOT NULL DEFAULT SYSUTCDATETIME()
    );
END
GO

/* =============================================================================
   2b) USERS  MIGRATION  (token_version + must_change_password + history)
   =========================================================================== */
IF OBJECT_ID(N'dbo.ams_users', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_users', N'token_version') IS NULL
   ALTER TABLE dbo.ams_users ADD token_version INT NOT NULL DEFAULT 0;
GO
IF OBJECT_ID(N'dbo.ams_users', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_users', N'must_change_password') IS NULL
BEGIN
    ALTER TABLE dbo.ams_users ADD must_change_password BIT NOT NULL DEFAULT 0;
    /* Dynamic SQL so the column added above is visible to the compiler:
       T-SQL resolves column names for the whole batch before running it. */
    EXEC(N'UPDATE dbo.ams_users
           SET must_change_password = 1
           WHERE username NOT IN (N''operator.sys'', N''testadmin'', N''admin'');');
END
GO
IF OBJECT_ID(N'dbo.ams_password_history', N'U') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM dbo.ams_password_history)
   AND OBJECT_ID(N'dbo.ams_users', N'U') IS NOT NULL
BEGIN
    INSERT INTO dbo.ams_password_history (username, password_hash, password_salt)
    SELECT username, password_hash, password_salt
    FROM dbo.ams_users
    WHERE password_hash IS NOT NULL AND password_salt IS NOT NULL;
END
GO
IF OBJECT_ID(N'dbo.ams_password_history', N'U') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_password_history_username_id' AND object_id = OBJECT_ID(N'dbo.ams_password_history'))
   CREATE INDEX IX_ams_password_history_username_id ON dbo.ams_password_history(username, id DESC);
GO

/* =============================================================================
   ERROR LOG  (system + browser errors, Actor Role always "System Log")
   =========================================================================== */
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
END
GO

IF OBJECT_ID(N'dbo.ams_error_log', N'U') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_error_log_time' AND object_id = OBJECT_ID(N'dbo.ams_error_log'))
   CREATE INDEX IX_ams_error_log_time ON dbo.ams_error_log(error_time DESC);
GO

IF OBJECT_ID(N'dbo.ams_error_log', N'U') IS NOT NULL
    EXEC(N'UPDATE dbo.ams_error_log SET actor_role = N''System Log'' WHERE actor_role <> N''System Log'' OR actor_role IS NULL;');
GO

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
GO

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
GO

/* Legacy JSON collector. Kept so older databases can be migrated into the
    per-entity tables on first backend start (db.py). */
IF OBJECT_ID(N'dbo.ams_collections', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_collections (
        collection_key NVARCHAR(100) NOT NULL PRIMARY KEY,
        data_json      NVARCHAR(MAX) NOT NULL,
        updated_at     DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME()
    );
END
GO

/* User Master mirror (the page's own copy without password fields - keeps the
    generic CRUD engine working while dbo.ams_users stays authoritative). */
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
        linked_employee  NVARCHAR(100) NULL,
        remarks          NVARCHAR(500) NULL,
        active           BIT           NOT NULL DEFAULT 1,
        data_json    NVARCHAR(MAX) NOT NULL,
        updated_at   DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_user_profiles PRIMARY KEY (record_key)
    );
END
GO

/* =============================================================================
   3) LOOKUP MASTERS  (managed via System Administrator hub)
   =========================================================================== */

/* ---- Asset Type Master (name + shortform used in Smart Asset IDs) ---------- */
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
END
GO

/* ---- Asset Make Master ------------------------------------------------------ */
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
END
GO

/* ---- Asset Category Master -------------------------------------------------- */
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
END
GO

/* ---- Site Master (name + shortform site code) ------------------------------- */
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
END
GO

/* ---- Department Master (name + shortform used in Employee IDs) -------------- */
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
END
GO

/* ---- Designation Master ----------------------------------------------------- */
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
END
GO

/* ---- Accessory Master (linked to an Asset Type) ----------------------------- */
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
END
GO

/* ---- Vendor Master ---------------------------------------------------------- */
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
END
GO

/* ---- SIM Operator Master (telecom operators on SIM Card records) ------------ */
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
END
GO

/* ---- SIM Plan Master -------------------------------------------------------- */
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
END
GO

/* ---- Consumable Category Master --------------------------------------------- */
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
END
GO

/* ---- Unit of Measure Master (consumable units) ------------------------------ */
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
END
GO

/* ---- Spare Part Category Master --------------------------------------------- */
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
END
GO

/* ---- Vendor Category Master ------------------------------------------------- */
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
END
GO

/* ---- Print Terms Master ----------------------------------------------------- */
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
END
GO

/* =============================================================================
   4) BUSINESS ENTITIES  (one table per entity)
   =========================================================================== */

/* ---- Assets ----------------------------------------------------------------- */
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
END
GO

/* Indexes for a table that may already exist from an older script version:
   each statement is independently guarded so it never errors, whether the
   table/column/index is missing or already present. */
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_assets', N'status') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_assets_status' AND object_id = OBJECT_ID(N'dbo.ams_assets'))
    CREATE INDEX IX_ams_assets_status ON dbo.ams_assets(status);
GO
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_assets', N'asset_type') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_assets_type' AND object_id = OBJECT_ID(N'dbo.ams_assets'))
    CREATE INDEX IX_ams_assets_type ON dbo.ams_assets(asset_type);
GO
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_assets', N'current_site') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_assets_site' AND object_id = OBJECT_ID(N'dbo.ams_assets'))
    CREATE INDEX IX_ams_assets_site ON dbo.ams_assets(current_site);
GO

/* ---- Mobiles ---------------------------------------------------------------- */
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
END
GO

IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'status') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_mobiles_status' AND object_id = OBJECT_ID(N'dbo.ams_mobiles'))
    CREATE INDEX IX_ams_mobiles_status ON dbo.ams_mobiles(status);
GO
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'asset_type') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_mobiles_type' AND object_id = OBJECT_ID(N'dbo.ams_mobiles'))
    CREATE INDEX IX_ams_mobiles_type ON dbo.ams_mobiles(asset_type);
GO
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'current_site') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_mobiles_site' AND object_id = OBJECT_ID(N'dbo.ams_mobiles'))
    CREATE INDEX IX_ams_mobiles_site ON dbo.ams_mobiles(current_site);
GO

/* ---- Mobile history --------------------------------------------------------- */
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
END
GO

IF OBJECT_ID(N'dbo.ams_mobile_history', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobile_history', N'mobile_id') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_mobile_history_mobile' AND object_id = OBJECT_ID(N'dbo.ams_mobile_history'))
    CREATE INDEX IX_ams_mobile_history_mobile ON dbo.ams_mobile_history(mobile_id, event_date);
GO
IF OBJECT_ID(N'dbo.ams_mobile_history', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobile_history', N'action') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_mobile_history_action' AND object_id = OBJECT_ID(N'dbo.ams_mobile_history'))
    CREATE INDEX IX_ams_mobile_history_action ON dbo.ams_mobile_history(action);
GO

IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'status') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_mobiles_status' AND object_id = OBJECT_ID(N'dbo.ams_mobiles'))
    CREATE INDEX IX_ams_mobiles_status ON dbo.ams_mobiles(status);
GO
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'asset_type') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_mobiles_type' AND object_id = OBJECT_ID(N'dbo.ams_mobiles'))
    CREATE INDEX IX_ams_mobiles_type ON dbo.ams_mobiles(asset_type);
GO
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'current_site') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_mobiles_site' AND object_id = OBJECT_ID(N'dbo.ams_mobiles'))
    CREATE INDEX IX_ams_mobiles_site ON dbo.ams_mobiles(current_site);
GO

/* ---- Employees -------------------------------------------------------------- */

/* ---- Employees -------------------------------------------------------------- */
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
        updated_at  DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_employees PRIMARY KEY (record_key)
    );
END
GO

IF OBJECT_ID(N'dbo.ams_employees', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_employees', N'department') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_employees_department' AND object_id = OBJECT_ID(N'dbo.ams_employees'))
    CREATE INDEX IX_ams_employees_department ON dbo.ams_employees(department);
GO
IF OBJECT_ID(N'dbo.ams_employees', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_employees', N'status') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_employees_status' AND object_id = OBJECT_ID(N'dbo.ams_employees'))
    CREATE INDEX IX_ams_employees_status ON dbo.ams_employees(status);
GO
IF OBJECT_ID(N'dbo.ams_employees', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_employees', N'site') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_employees_site' AND object_id = OBJECT_ID(N'dbo.ams_employees'))
    CREATE INDEX IX_ams_employees_site ON dbo.ams_employees(site);
GO

/* ---- Consumables (stock per site) -------------------------------------------- */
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
END
GO

IF OBJECT_ID(N'dbo.ams_consumables', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_consumables', N'site') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_consumables_site' AND object_id = OBJECT_ID(N'dbo.ams_consumables'))
    CREATE INDEX IX_ams_consumables_site ON dbo.ams_consumables(site);
GO

/* ---- Consumable movement log (restock / used) ------------------------------- */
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
        issued_to_other NVARCHAR(300) NULL,
        remarks       NVARCHAR(500) NULL,
        data_json     NVARCHAR(MAX) NOT NULL,
        updated_at    DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_consumable_log PRIMARY KEY (row_id)
    );
END
GO

/* ---- Spare Parts (stock per site) -------------------------------------------- */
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
END
GO

IF OBJECT_ID(N'dbo.ams_spare_parts', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_spare_parts', N'site') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_spare_parts_site' AND object_id = OBJECT_ID(N'dbo.ams_spare_parts'))
    CREATE INDEX IX_ams_spare_parts_site ON dbo.ams_spare_parts(site);
GO

/* ---- Spare Part movement log (restock / used) ------------------------------- */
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
        issued_to_other   NVARCHAR(300) NULL,
        remarks           NVARCHAR(500) NULL,
        asset_base_id     NVARCHAR(200) NULL,
        asset_id_snapshot NVARCHAR(200) NULL,
        data_json         NVARCHAR(MAX) NOT NULL,
        updated_at        DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_spare_part_log PRIMARY KEY (row_id)
    );
END
GO

/* ---- SIM Cards --------------------------------------------------------------- */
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
END
GO

IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'operator') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_sim_cards_operator' AND object_id = OBJECT_ID(N'dbo.ams_sim_cards'))
    CREATE INDEX IX_ams_sim_cards_operator ON dbo.ams_sim_cards(operator);
GO
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'status') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_sim_cards_status' AND object_id = OBJECT_ID(N'dbo.ams_sim_cards'))
    CREATE INDEX IX_ams_sim_cards_status ON dbo.ams_sim_cards(status);
GO

/* Upgrade tables created by an earlier script version. `plan` is a reserved
   keyword, so the SIM card column is now `plan_name`; some older tables may
   also be missing the `status`/`current_site` typed columns that the indexes
   above reference. All statements are idempotent. */
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_assets', N'status') IS NULL
   ALTER TABLE dbo.ams_assets ADD status NVARCHAR(100) NULL;
GO

IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_assets', N'current_site') IS NULL
   ALTER TABLE dbo.ams_assets ADD current_site NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_assets', N'model') IS NULL
   ALTER TABLE dbo.ams_assets ADD model NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_assets', N'serial_number') IS NULL
   ALTER TABLE dbo.ams_assets ADD serial_number NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_assets', N'vendor') IS NULL
   ALTER TABLE dbo.ams_assets ADD vendor NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_assets', N'purchase_date') IS NULL
   ALTER TABLE dbo.ams_assets ADD purchase_date NVARCHAR(20) NULL;
GO
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_assets', N'warranty_end') IS NULL
   ALTER TABLE dbo.ams_assets ADD warranty_end NVARCHAR(20) NULL;
GO
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_assets', N'purchase_cost') IS NULL
   ALTER TABLE dbo.ams_assets ADD purchase_cost NVARCHAR(50) NULL;
GO

IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_mobiles', N'model') IS NULL
   ALTER TABLE dbo.ams_mobiles ADD model NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_mobiles', N'model_number') IS NULL
   ALTER TABLE dbo.ams_mobiles ADD model_number NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_mobiles', N'serial_number') IS NULL
   ALTER TABLE dbo.ams_mobiles ADD serial_number NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_mobiles', N'imei1') IS NULL
   ALTER TABLE dbo.ams_mobiles ADD imei1 NVARCHAR(50) NULL;
GO
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_mobiles', N'imei2') IS NULL
   ALTER TABLE dbo.ams_mobiles ADD imei2 NVARCHAR(50) NULL;
GO
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_mobiles', N'battery_no') IS NULL
   ALTER TABLE dbo.ams_mobiles ADD battery_no NVARCHAR(100) NULL;
GO
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_mobiles', N'charger_no') IS NULL
   ALTER TABLE dbo.ams_mobiles ADD charger_no NVARCHAR(100) NULL;
GO
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_mobiles', N'sim_mobile_no') IS NULL
   ALTER TABLE dbo.ams_mobiles ADD sim_mobile_no NVARCHAR(50) NULL;
GO
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_mobiles', N'vendor') IS NULL
   ALTER TABLE dbo.ams_mobiles ADD vendor NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_mobiles', N'purchase_date') IS NULL
   ALTER TABLE dbo.ams_mobiles ADD purchase_date NVARCHAR(20) NULL;
GO
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_mobiles', N'warranty_end') IS NULL
   ALTER TABLE dbo.ams_mobiles ADD warranty_end NVARCHAR(20) NULL;
GO
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_mobiles', N'purchase_cost') IS NULL
   ALTER TABLE dbo.ams_mobiles ADD purchase_cost NVARCHAR(50) NULL;
GO

IF OBJECT_ID(N'dbo.ams_vendors', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_vendors', N'contact_person') IS NULL
   ALTER TABLE dbo.ams_vendors ADD contact_person NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_vendors', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_vendors', N'phone') IS NULL
   ALTER TABLE dbo.ams_vendors ADD phone NVARCHAR(50) NULL;
GO
IF OBJECT_ID(N'dbo.ams_vendors', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_vendors', N'email') IS NULL
   ALTER TABLE dbo.ams_vendors ADD email NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_vendors', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_vendors', N'gstin') IS NULL
   ALTER TABLE dbo.ams_vendors ADD gstin NVARCHAR(20) NULL;
GO
IF OBJECT_ID(N'dbo.ams_vendors', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_vendors', N'remarks') IS NULL
   ALTER TABLE dbo.ams_vendors ADD remarks NVARCHAR(500) NULL;
GO
IF OBJECT_ID(N'dbo.ams_vendors', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_vendors', N'category') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_vendors', N'category') < 500
   ALTER TABLE dbo.ams_vendors ALTER COLUMN category NVARCHAR(250) NULL;
GO

IF OBJECT_ID(N'dbo.ams_employees', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_employees', N'status') IS NULL
   ALTER TABLE dbo.ams_employees ADD status NVARCHAR(50) NULL;
GO

IF OBJECT_ID(N'dbo.ams_employees', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_employees', N'site') IS NULL
   ALTER TABLE dbo.ams_employees ADD site NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_employees', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_employees', N'contact') IS NULL
   ALTER TABLE dbo.ams_employees ADD contact NVARCHAR(50) NULL;
GO
IF OBJECT_ID(N'dbo.ams_employees', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_employees', N'email') IS NULL
   ALTER TABLE dbo.ams_employees ADD email NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_employees', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_employees', N'manager_ams_id') IS NULL
   ALTER TABLE dbo.ams_employees ADD manager_ams_id NVARCHAR(200) NULL;
GO

IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_sim_cards', N'status') IS NULL
   ALTER TABLE dbo.ams_sim_cards ADD status NVARCHAR(50) NULL;
GO
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_sim_cards', N'iccid') IS NULL
   ALTER TABLE dbo.ams_sim_cards ADD iccid NVARCHAR(50) NULL;
GO
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_sim_cards', N'activation_date') IS NULL
   ALTER TABLE dbo.ams_sim_cards ADD activation_date NVARCHAR(20) NULL;
GO
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_sim_cards', N'vendor') IS NULL
   ALTER TABLE dbo.ams_sim_cards ADD vendor NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_sim_cards', N'cost') IS NULL
   ALTER TABLE dbo.ams_sim_cards ADD cost NVARCHAR(50) NULL;
GO
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_sim_cards', N'assigned_date') IS NULL
   ALTER TABLE dbo.ams_sim_cards ADD assigned_date NVARCHAR(20) NULL;
GO
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_sim_cards', N'linked_mobile_id') IS NULL
   ALTER TABLE dbo.ams_sim_cards ADD linked_mobile_id NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_sim_cards', N'personal_mobile') IS NULL
   ALTER TABLE dbo.ams_sim_cards ADD personal_mobile BIT NULL;
GO

IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_sim_cards', N'plan_name') IS NULL
   AND COL_LENGTH(N'dbo.ams_sim_cards', N'plan') IS NULL
BEGIN
    ALTER TABLE dbo.ams_sim_cards ADD plan_name NVARCHAR(200) NULL;
END
GO

IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_sim_cards', N'plan_name') IS NULL
   AND COL_LENGTH(N'dbo.ams_sim_cards', N'plan') IS NOT NULL
BEGIN
    EXEC sp_rename N'dbo.ams_sim_cards.plan', N'plan_name', 'COLUMN';
END
GO
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_sim_cards', N'site') IS NULL
   ALTER TABLE dbo.ams_sim_cards ADD site NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_accessories', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_accessories', N'site') IS NULL
   ALTER TABLE dbo.ams_accessories ADD site NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_asset_makes', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_asset_makes', N'make_code') IS NULL
   ALTER TABLE dbo.ams_asset_makes ADD make_code NVARCHAR(50) NULL;
GO
IF OBJECT_ID(N'dbo.ams_asset_makes', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_asset_makes', N'asset_type') IS NULL
   ALTER TABLE dbo.ams_asset_makes ADD asset_type NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_asset_types', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_asset_types', N'category') IS NULL
   ALTER TABLE dbo.ams_asset_types ADD category NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_asset_categories', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_asset_categories', N'used_on') IS NULL
   ALTER TABLE dbo.ams_asset_categories ADD used_on NVARCHAR(50) NULL;
GO

IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_assets', N'purchase_site') IS NULL
   ALTER TABLE dbo.ams_assets ADD purchase_site NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_mobiles', N'purchase_site') IS NULL
   ALTER TABLE dbo.ams_mobiles ADD purchase_site NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_employees', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_employees', N'emp_id_company') IS NULL
   ALTER TABLE dbo.ams_employees ADD emp_id_company NVARCHAR(100) NULL;
GO
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_sim_cards', N'remarks') IS NULL
   ALTER TABLE dbo.ams_sim_cards ADD remarks NVARCHAR(500) NULL;
GO
IF OBJECT_ID(N'dbo.ams_consumables', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_consumables', N'restock_date') IS NULL
   ALTER TABLE dbo.ams_consumables ADD restock_date NVARCHAR(20) NULL;
GO
IF OBJECT_ID(N'dbo.ams_consumables', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_consumables', N'warranty_date') IS NULL
   ALTER TABLE dbo.ams_consumables ADD warranty_date NVARCHAR(20) NULL;
GO
IF OBJECT_ID(N'dbo.ams_consumables', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_consumables', N'unit_cost') IS NULL
   ALTER TABLE dbo.ams_consumables ADD unit_cost NVARCHAR(50) NULL;
GO
IF OBJECT_ID(N'dbo.ams_consumables', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_consumables', N'vendor') IS NULL
   ALTER TABLE dbo.ams_consumables ADD vendor NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_consumables', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_consumables', N'remarks') IS NULL
   ALTER TABLE dbo.ams_consumables ADD remarks NVARCHAR(500) NULL;
GO
IF OBJECT_ID(N'dbo.ams_spare_parts', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_spare_parts', N'restock_date') IS NULL
   ALTER TABLE dbo.ams_spare_parts ADD restock_date NVARCHAR(20) NULL;
GO
IF OBJECT_ID(N'dbo.ams_spare_parts', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_spare_parts', N'warranty_date') IS NULL
   ALTER TABLE dbo.ams_spare_parts ADD warranty_date NVARCHAR(20) NULL;
GO
IF OBJECT_ID(N'dbo.ams_spare_parts', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_spare_parts', N'unit_cost') IS NULL
   ALTER TABLE dbo.ams_spare_parts ADD unit_cost NVARCHAR(50) NULL;
GO
IF OBJECT_ID(N'dbo.ams_spare_parts', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_spare_parts', N'vendor') IS NULL
   ALTER TABLE dbo.ams_spare_parts ADD vendor NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_spare_parts', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_spare_parts', N'remarks') IS NULL
   ALTER TABLE dbo.ams_spare_parts ADD remarks NVARCHAR(500) NULL;
GO
IF OBJECT_ID(N'dbo.ams_consumable_log', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_consumable_log', N'log_date') IS NULL
   ALTER TABLE dbo.ams_consumable_log ADD log_date NVARCHAR(20) NULL;
GO
IF OBJECT_ID(N'dbo.ams_consumable_log', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_consumable_log', N'consumable_id') IS NULL
   ALTER TABLE dbo.ams_consumable_log ADD consumable_id NVARCHAR(50) NULL;
GO
IF OBJECT_ID(N'dbo.ams_consumable_log', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_consumable_log', N'name') IS NULL
   ALTER TABLE dbo.ams_consumable_log ADD name NVARCHAR(300) NULL;
GO
IF OBJECT_ID(N'dbo.ams_consumable_log', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_consumable_log', N'site') IS NULL
   ALTER TABLE dbo.ams_consumable_log ADD site NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_consumable_log', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_consumable_log', N'log_type') IS NULL
   ALTER TABLE dbo.ams_consumable_log ADD log_type NVARCHAR(50) NULL;
GO
IF OBJECT_ID(N'dbo.ams_consumable_log', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_consumable_log', N'qty') IS NULL
   ALTER TABLE dbo.ams_consumable_log ADD qty INT NULL;
GO
IF OBJECT_ID(N'dbo.ams_consumable_log', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_consumable_log', N'by_whom') IS NULL
   ALTER TABLE dbo.ams_consumable_log ADD by_whom NVARCHAR(300) NULL;
GO
IF OBJECT_ID(N'dbo.ams_consumable_log', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_consumable_log', N'remarks') IS NULL
   ALTER TABLE dbo.ams_consumable_log ADD remarks NVARCHAR(500) NULL;
GO
IF OBJECT_ID(N'dbo.ams_consumable_log', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_consumable_log', N'issued_to_other') IS NULL
   ALTER TABLE dbo.ams_consumable_log ADD issued_to_other NVARCHAR(300) NULL;
GO
IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_spare_part_log', N'log_date') IS NULL
   ALTER TABLE dbo.ams_spare_part_log ADD log_date NVARCHAR(20) NULL;
GO
IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_spare_part_log', N'part_id') IS NULL
   ALTER TABLE dbo.ams_spare_part_log ADD part_id NVARCHAR(50) NULL;
GO
IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_spare_part_log', N'name') IS NULL
   ALTER TABLE dbo.ams_spare_part_log ADD name NVARCHAR(300) NULL;
GO
IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_spare_part_log', N'site') IS NULL
   ALTER TABLE dbo.ams_spare_part_log ADD site NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_spare_part_log', N'log_type') IS NULL
   ALTER TABLE dbo.ams_spare_part_log ADD log_type NVARCHAR(50) NULL;
GO
IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_spare_part_log', N'qty') IS NULL
   ALTER TABLE dbo.ams_spare_part_log ADD qty INT NULL;
GO
IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_spare_part_log', N'by_whom') IS NULL
   ALTER TABLE dbo.ams_spare_part_log ADD by_whom NVARCHAR(300) NULL;
GO
IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_spare_part_log', N'remarks') IS NULL
   ALTER TABLE dbo.ams_spare_part_log ADD remarks NVARCHAR(500) NULL;
GO
IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_spare_part_log', N'issued_to_other') IS NULL
   ALTER TABLE dbo.ams_spare_part_log ADD issued_to_other NVARCHAR(300) NULL;
GO
IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_spare_part_log', N'asset_base_id') IS NULL
   ALTER TABLE dbo.ams_spare_part_log ADD asset_base_id NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_spare_part_log', N'asset_id_snapshot') IS NULL
   ALTER TABLE dbo.ams_spare_part_log ADD asset_id_snapshot NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_company', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_company', N'address') IS NULL
   ALTER TABLE dbo.ams_company ADD address NVARCHAR(500) NULL;
GO
IF OBJECT_ID(N'dbo.ams_company', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_company', N'slogan') IS NULL
   ALTER TABLE dbo.ams_company ADD slogan NVARCHAR(300) NULL;
GO
IF OBJECT_ID(N'dbo.ams_company', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_company', N'hr_admin_contact') IS NULL
   ALTER TABLE dbo.ams_company ADD hr_admin_contact NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_company', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_company', N'head_title') IS NULL
   ALTER TABLE dbo.ams_company ADD head_title NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_company', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_company', N'head_contact') IS NULL
   ALTER TABLE dbo.ams_company ADD head_contact NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_user_profiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_user_profiles', N'linked_employee') IS NULL
   ALTER TABLE dbo.ams_user_profiles ADD linked_employee NVARCHAR(100) NULL;
GO
IF OBJECT_ID(N'dbo.ams_user_profiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_user_profiles', N'remarks') IS NULL
   ALTER TABLE dbo.ams_user_profiles ADD remarks NVARCHAR(500) NULL;
GO
IF OBJECT_ID(N'dbo.ams_user_profiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_user_profiles', N'record_key') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_user_profiles', N'record_key') < 400
   ALTER TABLE dbo.ams_user_profiles ALTER COLUMN record_key NVARCHAR(200) NOT NULL;
GO

/* Indexes on columns that older databases only get via the ALTER block above.
   Create them here so a single script run on an existing DB both adds the
   columns and indexes them (CREATE INDEX is skipped if the column is still
   missing). Fresh databases already have the columns from CREATE TABLE. */
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'linked_mobile_id') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_sim_cards_linked_mobile' AND object_id = OBJECT_ID(N'dbo.ams_sim_cards'))
    CREATE INDEX IX_ams_sim_cards_linked_mobile ON dbo.ams_sim_cards(linked_mobile_id);
GO
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'imei1') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_mobiles_imei1' AND object_id = OBJECT_ID(N'dbo.ams_mobiles'))
    CREATE INDEX IX_ams_mobiles_imei1 ON dbo.ams_mobiles(imei1);
GO
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'sim_mobile_no') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_mobiles_sim_mobile_no' AND object_id = OBJECT_ID(N'dbo.ams_mobiles'))
    CREATE INDEX IX_ams_mobiles_sim_mobile_no ON dbo.ams_mobiles(sim_mobile_no);
GO
IF OBJECT_ID(N'dbo.ams_employees', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_employees', N'email') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_employees_email' AND object_id = OBJECT_ID(N'dbo.ams_employees'))
    CREATE INDEX IX_ams_employees_email ON dbo.ams_employees(email);
GO
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_sim_cards', N'site') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_sim_cards_site' AND object_id = OBJECT_ID(N'dbo.ams_sim_cards'))
    CREATE INDEX IX_ams_sim_cards_site ON dbo.ams_sim_cards(site);
GO
IF OBJECT_ID(N'dbo.ams_accessories', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_accessories', N'site') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_accessories_site' AND object_id = OBJECT_ID(N'dbo.ams_accessories'))
    CREATE INDEX IX_ams_accessories_site ON dbo.ams_accessories(site);
GO
IF OBJECT_ID(N'dbo.ams_asset_makes', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_asset_makes', N'asset_type') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_asset_makes_asset_type' AND object_id = OBJECT_ID(N'dbo.ams_asset_makes'))
    CREATE INDEX IX_ams_asset_makes_asset_type ON dbo.ams_asset_makes(asset_type);
GO
IF OBJECT_ID(N'dbo.ams_asset_types', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_asset_types', N'category') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_asset_types_category' AND object_id = OBJECT_ID(N'dbo.ams_asset_types'))
    CREATE INDEX IX_ams_asset_types_category ON dbo.ams_asset_types(category);
GO
IF OBJECT_ID(N'dbo.ams_asset_categories', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_asset_categories', N'used_on') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_asset_categories_used_on' AND object_id = OBJECT_ID(N'dbo.ams_asset_categories'))
    CREATE INDEX IX_ams_asset_categories_used_on ON dbo.ams_asset_categories(used_on);
GO
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_assets', N'purchase_site') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_assets_purchase_site' AND object_id = OBJECT_ID(N'dbo.ams_assets'))
    CREATE INDEX IX_ams_assets_purchase_site ON dbo.ams_assets(purchase_site);
GO
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_mobiles', N'purchase_site') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_mobiles_purchase_site' AND object_id = OBJECT_ID(N'dbo.ams_mobiles'))
    CREATE INDEX IX_ams_mobiles_purchase_site ON dbo.ams_mobiles(purchase_site);
GO
IF OBJECT_ID(N'dbo.ams_consumable_log', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_consumable_log', N'consumable_id') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_consumable_log_consumable_id' AND object_id = OBJECT_ID(N'dbo.ams_consumable_log'))
    CREATE INDEX IX_ams_consumable_log_consumable_id ON dbo.ams_consumable_log(consumable_id);
GO
IF OBJECT_ID(N'dbo.ams_spare_part_log', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_spare_part_log', N'part_id') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_spare_part_log_part_id' AND object_id = OBJECT_ID(N'dbo.ams_spare_part_log'))
    CREATE INDEX IX_ams_spare_part_log_part_id ON dbo.ams_spare_part_log(part_id);
GO

/* Assignment / unassignment event log (assets, mobiles, SIMs). */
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
END
GO
IF OBJECT_ID(N'dbo.ams_assignment_events', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_assignment_events', N'item_kind') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_assignment_events', N'item_key') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_assignment_events_item' AND object_id = OBJECT_ID(N'dbo.ams_assignment_events'))
    CREATE INDEX IX_ams_assignment_events_item ON dbo.ams_assignment_events(item_kind, item_key);
GO
IF OBJECT_ID(N'dbo.ams_assignment_events', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_assignment_events', N'assigned_to') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_assignment_events_assigned_to' AND object_id = OBJECT_ID(N'dbo.ams_assignment_events'))
    CREATE INDEX IX_ams_assignment_events_assigned_to ON dbo.ams_assignment_events(assigned_to);
GO

/* Portal activity / Log Report (shared SQL trail, not browser localStorage). */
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
END
GO
IF OBJECT_ID(N'dbo.ams_activity_log', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_activity_log', N'log_time') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_activity_log_time' AND object_id = OBJECT_ID(N'dbo.ams_activity_log'))
    CREATE INDEX IX_ams_activity_log_time ON dbo.ams_activity_log(log_time);
GO

/* Persistent bell notifications (SQL Server source of truth). */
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
END
GO
IF OBJECT_ID(N'dbo.ams_notifications', N'U') IS NOT NULL
    AND COL_LENGTH(N'dbo.ams_notifications', N'notif_time') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_notifications_time' AND object_id = OBJECT_ID(N'dbo.ams_notifications'))
    CREATE INDEX IX_ams_notifications_time ON dbo.ams_notifications(notif_time);
GO

/* Per-user UI preferences: theme + desktop sidebar pin. */
IF OBJECT_ID(N'dbo.ams_user_preferences', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_user_preferences (
        username        NVARCHAR(100)  NOT NULL PRIMARY KEY,
        theme           NVARCHAR(50)   NULL,
        sidebar_pinned  BIT            NOT NULL DEFAULT 0,
        updated_at      DATETIME2      NOT NULL DEFAULT SYSUTCDATETIME()
    );
END
GO

/* Profile columns for dbo.ams_users. Databases created by an older script
   version lack display_name / contact_no / address / dob / gender, which makes
   the My Profile page (GET+PUT /api/auth/me) throw "API error 500". Each ALTER
   is idempotent and safe on a fresh or existing database. */
IF OBJECT_ID(N'dbo.ams_users', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_users', N'display_name') IS NULL
   ALTER TABLE dbo.ams_users ADD display_name NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_users', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_users', N'contact_no') IS NULL
   ALTER TABLE dbo.ams_users ADD contact_no NVARCHAR(50) NULL;
GO
IF OBJECT_ID(N'dbo.ams_users', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_users', N'address') IS NULL
   ALTER TABLE dbo.ams_users ADD address NVARCHAR(500) NULL;
GO
IF OBJECT_ID(N'dbo.ams_users', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_users', N'dob') IS NULL
   ALTER TABLE dbo.ams_users ADD dob NVARCHAR(20) NULL;
GO
IF OBJECT_ID(N'dbo.ams_users', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_users', N'gender') IS NULL
   ALTER TABLE dbo.ams_users ADD gender NVARCHAR(20) NULL;
GO

/* Profile columns for the dbo.ams_user_profiles mirror too, so the User Master
   copy exposes the same profile fields as dbo.ams_users. Idempotent + safe on
   a fresh or existing database. */
IF OBJECT_ID(N'dbo.ams_user_profiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_user_profiles', N'email') IS NULL
   ALTER TABLE dbo.ams_user_profiles ADD email NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_user_profiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_user_profiles', N'contact_no') IS NULL
   ALTER TABLE dbo.ams_user_profiles ADD contact_no NVARCHAR(50) NULL;
GO
IF OBJECT_ID(N'dbo.ams_user_profiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_user_profiles', N'address') IS NULL
   ALTER TABLE dbo.ams_user_profiles ADD address NVARCHAR(500) NULL;
GO
IF OBJECT_ID(N'dbo.ams_user_profiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_user_profiles', N'dob') IS NULL
   ALTER TABLE dbo.ams_user_profiles ADD dob NVARCHAR(20) NULL;
GO
IF OBJECT_ID(N'dbo.ams_user_profiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_user_profiles', N'gender') IS NULL
   ALTER TABLE dbo.ams_user_profiles ADD gender NVARCHAR(20) NULL;
GO

/* Assignment columns on assets / mobiles / SIMs (subordinate + assigned date). */
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_assets', N'assigned_to_subordinate') IS NULL
   ALTER TABLE dbo.ams_assets ADD assigned_to_subordinate NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_assets', N'assigned_sub_text') IS NULL
   ALTER TABLE dbo.ams_assets ADD assigned_sub_text NVARCHAR(300) NULL;
GO
IF OBJECT_ID(N'dbo.ams_assets', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_assets', N'assigned_date') IS NULL
   ALTER TABLE dbo.ams_assets ADD assigned_date NVARCHAR(20) NULL;
GO
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_mobiles', N'assigned_to_subordinate') IS NULL
   ALTER TABLE dbo.ams_mobiles ADD assigned_to_subordinate NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_mobiles', N'assigned_sub_text') IS NULL
   ALTER TABLE dbo.ams_mobiles ADD assigned_sub_text NVARCHAR(300) NULL;
GO
IF OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_mobiles', N'assigned_date') IS NULL
   ALTER TABLE dbo.ams_mobiles ADD assigned_date NVARCHAR(20) NULL;
GO
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_sim_cards', N'assigned_to_subordinate') IS NULL
   ALTER TABLE dbo.ams_sim_cards ADD assigned_to_subordinate NVARCHAR(200) NULL;
GO
IF OBJECT_ID(N'dbo.ams_sim_cards', N'U') IS NOT NULL
   AND COL_LENGTH(N'dbo.ams_sim_cards', N'assigned_sub_text') IS NULL
   ALTER TABLE dbo.ams_sim_cards ADD assigned_sub_text NVARCHAR(300) NULL;
GO

/* ---- Exit Records (handover snapshots) --------------------------------------- */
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
END
GO

/* =============================================================================
   5) DOCUMENT-STYLE COLLECTIONS  (single-record settings)
   =========================================================================== */

/* ---- Company Master (single-record form) ------------------------------------- */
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
END
GO

/* ---- Role Access defaults + Report header preferences ------------------------ */
IF OBJECT_ID(N'dbo.ams_documents', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ams_documents (
        row_id     BIGINT IDENTITY(1,1) NOT NULL,
        record_key NVARCHAR(100) NOT NULL,
        data_json  NVARCHAR(MAX) NOT NULL,
        updated_at DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ams_documents PRIMARY KEY (record_key)
    );
END
GO

/* =============================================================================
   6) SEED DATA  (lookup masters only - business entities start empty)
   -----------------------------------------------------------------------------
   These lookups match the API EnsureSeedLookups bootstrap. Each insert is
   guarded so re-running the script never duplicates rows.
   =========================================================================== */

/* ---- SIM Operators ----------------------------------------------------------- */
IF NOT EXISTS (SELECT 1 FROM dbo.ams_sim_operators WHERE record_key = N'Jio')
    INSERT INTO dbo.ams_sim_operators (record_key, name, helpline, website, active, data_json)
    VALUES (N'Jio', N'Jio', N'198', N'https://www.jio.com', 1, N'{"name":"Jio","helpline":"198","website":"https://www.jio.com","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_sim_operators WHERE record_key = N'Airtel')
    INSERT INTO dbo.ams_sim_operators (record_key, name, helpline, website, active, data_json)
    VALUES (N'Airtel', N'Airtel', N'198', N'https://www.airtel.in', 1, N'{"name":"Airtel","helpline":"198","website":"https://www.airtel.in","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_sim_operators WHERE record_key = N'Vodafone Idea')
    INSERT INTO dbo.ams_sim_operators (record_key, name, helpline, website, active, data_json)
    VALUES (N'Vodafone Idea', N'Vodafone Idea', N'199', N'https://www.myvi.in', 1, N'{"name":"Vodafone Idea","helpline":"199","website":"https://www.myvi.in","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_sim_operators WHERE record_key = N'BSNL')
    INSERT INTO dbo.ams_sim_operators (record_key, name, helpline, website, active, data_json)
    VALUES (N'BSNL', N'BSNL', N'1503', N'https://www.bsnl.co.in', 1, N'{"name":"BSNL","helpline":"1503","website":"https://www.bsnl.co.in","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_sim_operators WHERE record_key = N'MTNL')
    INSERT INTO dbo.ams_sim_operators (record_key, name, helpline, website, active, data_json)
    VALUES (N'MTNL', N'MTNL', N'1503', N'https://www.mtnl.co.in', 1, N'{"name":"MTNL","helpline":"1503","website":"https://www.mtnl.co.in","active":true}');
GO

/* ---- SIM Plans --------------------------------------------------------------- */
IF NOT EXISTS (SELECT 1 FROM dbo.ams_sim_plans WHERE record_key = N'Prepaid')
    INSERT INTO dbo.ams_sim_plans (record_key, name, plan_type, description, active, data_json)
    VALUES (N'Prepaid', N'Prepaid', N'Prepaid', N'', 1, N'{"name":"Prepaid","planType":"Prepaid","description":"","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_sim_plans WHERE record_key = N'Postpaid')
    INSERT INTO dbo.ams_sim_plans (record_key, name, plan_type, description, active, data_json)
    VALUES (N'Postpaid', N'Postpaid', N'Postpaid', N'', 1, N'{"name":"Postpaid","planType":"Postpaid","description":"","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_sim_plans WHERE record_key = N'Corporate Plan')
    INSERT INTO dbo.ams_sim_plans (record_key, name, plan_type, description, active, data_json)
    VALUES (N'Corporate Plan', N'Corporate Plan', N'Corporate', N'', 1, N'{"name":"Corporate Plan","planType":"Corporate","description":"","active":true}');
GO

/* ---- Consumable Categories ---------------------------------------------------- */
IF NOT EXISTS (SELECT 1 FROM dbo.ams_consumable_categories WHERE record_key = N'Printer Supplies')
    INSERT INTO dbo.ams_consumable_categories (record_key, name, description, active, data_json)
    VALUES (N'Printer Supplies', N'Printer Supplies', N'', 1, N'{"name":"Printer Supplies","description":"","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_consumable_categories WHERE record_key = N'Cables')
    INSERT INTO dbo.ams_consumable_categories (record_key, name, description, active, data_json)
    VALUES (N'Cables', N'Cables', N'', 1, N'{"name":"Cables","description":"","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_consumable_categories WHERE record_key = N'Peripherals')
    INSERT INTO dbo.ams_consumable_categories (record_key, name, description, active, data_json)
    VALUES (N'Peripherals', N'Peripherals', N'', 1, N'{"name":"Peripherals","description":"","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_consumable_categories WHERE record_key = N'Stationery')
    INSERT INTO dbo.ams_consumable_categories (record_key, name, description, active, data_json)
    VALUES (N'Stationery', N'Stationery', N'', 1, N'{"name":"Stationery","description":"","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_consumable_categories WHERE record_key = N'IT Accessories')
    INSERT INTO dbo.ams_consumable_categories (record_key, name, description, active, data_json)
    VALUES (N'IT Accessories', N'IT Accessories', N'', 1, N'{"name":"IT Accessories","description":"","active":true}');
GO

/* ---- Units of Measure ---------------------------------------------------------- */
IF NOT EXISTS (SELECT 1 FROM dbo.ams_consumable_units WHERE record_key = N'Nos')
    INSERT INTO dbo.ams_consumable_units (record_key, name, description, active, data_json)
    VALUES (N'Nos', N'Nos', N'Number of pieces', 1, N'{"name":"Nos","description":"Number of pieces","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_consumable_units WHERE record_key = N'Box')
    INSERT INTO dbo.ams_consumable_units (record_key, name, description, active, data_json)
    VALUES (N'Box', N'Box', N'', 1, N'{"name":"Box","description":"","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_consumable_units WHERE record_key = N'Pack')
    INSERT INTO dbo.ams_consumable_units (record_key, name, description, active, data_json)
    VALUES (N'Pack', N'Pack', N'', 1, N'{"name":"Pack","description":"","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_consumable_units WHERE record_key = N'Ream')
    INSERT INTO dbo.ams_consumable_units (record_key, name, description, active, data_json)
    VALUES (N'Ream', N'Ream', N'', 1, N'{"name":"Ream","description":"","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_consumable_units WHERE record_key = N'Meter')
    INSERT INTO dbo.ams_consumable_units (record_key, name, description, active, data_json)
    VALUES (N'Meter', N'Meter', N'', 1, N'{"name":"Meter","description":"","active":true}');
GO

/* ---- Spare Part Categories ------------------------------------------------------ */
IF NOT EXISTS (SELECT 1 FROM dbo.ams_spare_part_categories WHERE record_key = N'Internal Component')
    INSERT INTO dbo.ams_spare_part_categories (record_key, name, description, active, data_json)
    VALUES (N'Internal Component', N'Internal Component', N'', 1, N'{"name":"Internal Component","description":"","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_spare_part_categories WHERE record_key = N'Toner / Ink')
    INSERT INTO dbo.ams_spare_part_categories (record_key, name, description, active, data_json)
    VALUES (N'Toner / Ink', N'Toner / Ink', N'', 1, N'{"name":"Toner / Ink","description":"","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_spare_part_categories WHERE record_key = N'Mechanical Part')
    INSERT INTO dbo.ams_spare_part_categories (record_key, name, description, active, data_json)
    VALUES (N'Mechanical Part', N'Mechanical Part', N'', 1, N'{"name":"Mechanical Part","description":"","active":true}');
GO

/* ---- Vendor Categories ------------------------------------------------------------ */
IF NOT EXISTS (SELECT 1 FROM dbo.ams_vendor_categories WHERE record_key = N'Assets')
    INSERT INTO dbo.ams_vendor_categories (record_key, name, description, active, data_json)
    VALUES (N'Assets', N'Assets', N'Supplies assets / capital equipment', 1, N'{"name":"Assets","description":"Supplies assets / capital equipment","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_vendor_categories WHERE record_key = N'Consumables')
    INSERT INTO dbo.ams_vendor_categories (record_key, name, description, active, data_json)
    VALUES (N'Consumables', N'Consumables', N'Supplies consumable items', 1, N'{"name":"Consumables","description":"Supplies consumable items","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_vendor_categories WHERE record_key = N'Spare Parts')
    INSERT INTO dbo.ams_vendor_categories (record_key, name, description, active, data_json)
    VALUES (N'Spare Parts', N'Spare Parts', N'Supplies spare / repair parts', 1, N'{"name":"Spare Parts","description":"Supplies spare / repair parts","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_vendor_categories WHERE record_key = N'Services')
    INSERT INTO dbo.ams_vendor_categories (record_key, name, description, active, data_json)
    VALUES (N'Services', N'Services', N'Provides services (AMC, repair, etc.)', 1, N'{"name":"Services","description":"Provides services (AMC, repair, etc.)","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_vendor_categories WHERE record_key = N'All')
    INSERT INTO dbo.ams_vendor_categories (record_key, name, description, active, data_json)
    VALUES (N'All', N'All', N'General supplier - multiple categories', 1, N'{"name":"All","description":"General supplier - multiple categories","active":true}');
GO

/* ---- Departments (Employee Master + AMS Employee ID shortforms) ------------- */
IF NOT EXISTS (SELECT 1 FROM dbo.ams_departments WHERE record_key = N'Production')
    INSERT INTO dbo.ams_departments (record_key, name, shortform, active, data_json)
    VALUES (N'Production', N'Production', N'PRD', 1, N'{"name":"Production","shortform":"PRD","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_departments WHERE record_key = N'IT')
    INSERT INTO dbo.ams_departments (record_key, name, shortform, active, data_json)
    VALUES (N'IT', N'IT', N'IT', 1, N'{"name":"IT","shortform":"IT","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_departments WHERE record_key = N'Facilities')
    INSERT INTO dbo.ams_departments (record_key, name, shortform, active, data_json)
    VALUES (N'Facilities', N'Facilities', N'FAC', 1, N'{"name":"Facilities","shortform":"FAC","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_departments WHERE record_key = N'Admin')
    INSERT INTO dbo.ams_departments (record_key, name, shortform, active, data_json)
    VALUES (N'Admin', N'Admin', N'ADM', 1, N'{"name":"Admin","shortform":"ADM","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_departments WHERE record_key = N'Logistics')
    INSERT INTO dbo.ams_departments (record_key, name, shortform, active, data_json)
    VALUES (N'Logistics', N'Logistics', N'LOG', 1, N'{"name":"Logistics","shortform":"LOG","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_departments WHERE record_key = N'Finance')
    INSERT INTO dbo.ams_departments (record_key, name, shortform, active, data_json)
    VALUES (N'Finance', N'Finance', N'FIN', 1, N'{"name":"Finance","shortform":"FIN","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_departments WHERE record_key = N'HR')
    INSERT INTO dbo.ams_departments (record_key, name, shortform, active, data_json)
    VALUES (N'HR', N'HR', N'HR', 1, N'{"name":"HR","shortform":"HR","active":true}');
GO

/* ---- Designations (Employee Master suggestions) ----------------------------- */
IF NOT EXISTS (SELECT 1 FROM dbo.ams_designations WHERE record_key = N'Managing Director')
    INSERT INTO dbo.ams_designations (record_key, name, active, data_json)
    VALUES (N'Managing Director', N'Managing Director', 1, N'{"name":"Managing Director","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_designations WHERE record_key = N'General Manager')
    INSERT INTO dbo.ams_designations (record_key, name, active, data_json)
    VALUES (N'General Manager', N'General Manager', 1, N'{"name":"General Manager","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_designations WHERE record_key = N'Department Manager')
    INSERT INTO dbo.ams_designations (record_key, name, active, data_json)
    VALUES (N'Department Manager', N'Department Manager', 1, N'{"name":"Department Manager","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_designations WHERE record_key = N'Supervisor')
    INSERT INTO dbo.ams_designations (record_key, name, active, data_json)
    VALUES (N'Supervisor', N'Supervisor', 1, N'{"name":"Supervisor","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_designations WHERE record_key = N'Engineer')
    INSERT INTO dbo.ams_designations (record_key, name, active, data_json)
    VALUES (N'Engineer', N'Engineer', 1, N'{"name":"Engineer","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_designations WHERE record_key = N'Technician')
    INSERT INTO dbo.ams_designations (record_key, name, active, data_json)
    VALUES (N'Technician', N'Technician', 1, N'{"name":"Technician","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_designations WHERE record_key = N'Support Engineer')
    INSERT INTO dbo.ams_designations (record_key, name, active, data_json)
    VALUES (N'Support Engineer', N'Support Engineer', 1, N'{"name":"Support Engineer","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_designations WHERE record_key = N'Accountant')
    INSERT INTO dbo.ams_designations (record_key, name, active, data_json)
    VALUES (N'Accountant', N'Accountant', 1, N'{"name":"Accountant","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_designations WHERE record_key = N'HR Executive')
    INSERT INTO dbo.ams_designations (record_key, name, active, data_json)
    VALUES (N'HR Executive', N'HR Executive', 1, N'{"name":"HR Executive","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_designations WHERE record_key = N'Machine Operator')
    INSERT INTO dbo.ams_designations (record_key, name, active, data_json)
    VALUES (N'Machine Operator', N'Machine Operator', 1, N'{"name":"Machine Operator","active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_designations WHERE record_key = N'Security Guard')
    INSERT INTO dbo.ams_designations (record_key, name, active, data_json)
    VALUES (N'Security Guard', N'Security Guard', 1, N'{"name":"Security Guard","active":true}');
GO

/* ---- Portal preferences (Settings: name, font, page size, toasts) ----------- */
IF NOT EXISTS (SELECT 1 FROM dbo.ams_documents WHERE record_key = N'portalPrefs')
    INSERT INTO dbo.ams_documents (record_key, data_json)
    VALUES (N'portalPrefs', N'{"portalName":"Asset Manager","fontSize":"md","pageSize":20,"toastEnabled":true,"idleTimeoutMinutes":10}');
GO

/* ---- Print Terms ------------------------------------------------------------ */
IF NOT EXISTS (SELECT 1 FROM dbo.ams_print_terms WHERE record_key = N'PT-001')
    INSERT INTO dbo.ams_print_terms (record_key, term_id, rule_text, used_on, sort_order, active, data_json)
    VALUES (N'PT-001', N'PT-001', N'The employee acknowledges receipt of the above asset(s) in the condition noted, unless otherwise stated.', N'Asset Issue Form', 10, 1, N'{"termId":"PT-001","text":"The employee acknowledges receipt of the above asset(s) in the condition noted, unless otherwise stated.","usedOn":"Asset Issue Form","sortOrder":10,"active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_print_terms WHERE record_key = N'PT-002')
    INSERT INTO dbo.ams_print_terms (record_key, term_id, rule_text, used_on, sort_order, active, data_json)
    VALUES (N'PT-002', N'PT-002', N'The asset(s) remain company property and must be returned upon request, transfer, or exit.', N'Asset Issue Form', 20, 1, N'{"termId":"PT-002","text":"The asset(s) remain company property and must be returned upon request, transfer, or exit.","usedOn":"Asset Issue Form","sortOrder":20,"active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_print_terms WHERE record_key = N'PT-003')
    INSERT INTO dbo.ams_print_terms (record_key, term_id, rule_text, used_on, sort_order, active, data_json)
    VALUES (N'PT-003', N'PT-003', N'The employee is responsible for the safekeeping and proper use of the asset(s).', N'Asset Issue Form', 30, 1, N'{"termId":"PT-003","text":"The employee is responsible for the safekeeping and proper use of the asset(s).","usedOn":"Asset Issue Form","sortOrder":30,"active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_print_terms WHERE record_key = N'PT-004')
    INSERT INTO dbo.ams_print_terms (record_key, term_id, rule_text, used_on, sort_order, active, data_json)
    VALUES (N'PT-004', N'PT-004', N'Any loss, theft, or damage must be reported to IT/Admin immediately.', N'Asset Issue Form', 40, 1, N'{"termId":"PT-004","text":"Any loss, theft, or damage must be reported to IT/Admin immediately.","usedOn":"Asset Issue Form","sortOrder":40,"active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_print_terms WHERE record_key = N'PT-005')
    INSERT INTO dbo.ams_print_terms (record_key, term_id, rule_text, used_on, sort_order, active, data_json)
    VALUES (N'PT-005', N'PT-005', N'This form must be retained for company records and produced upon asset return or audit.', N'Asset Issue Form', 50, 1, N'{"termId":"PT-005","text":"This form must be retained for company records and produced upon asset return or audit.","usedOn":"Asset Issue Form","sortOrder":50,"active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_print_terms WHERE record_key = N'PT-006')
    INSERT INTO dbo.ams_print_terms (record_key, term_id, rule_text, used_on, sort_order, active, data_json)
    VALUES (N'PT-006', N'PT-006', N'The exiting employee confirms that all company asset(s) listed above have been returned in the condition stated.', N'Asset Handover Form', 10, 1, N'{"termId":"PT-006","text":"The exiting employee confirms that all company asset(s) listed above have been returned in the condition stated.","usedOn":"Asset Handover Form","sortOrder":10,"active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_print_terms WHERE record_key = N'PT-007')
    INSERT INTO dbo.ams_print_terms (record_key, term_id, rule_text, used_on, sort_order, active, data_json)
    VALUES (N'PT-007', N'PT-007', N'The IT/Admin representative confirms physical verification of all returned asset(s).', N'Asset Handover Form', 20, 1, N'{"termId":"PT-007","text":"The IT/Admin representative confirms physical verification of all returned asset(s).","usedOn":"Asset Handover Form","sortOrder":20,"active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_print_terms WHERE record_key = N'PT-008')
    INSERT INTO dbo.ams_print_terms (record_key, term_id, rule_text, used_on, sort_order, active, data_json)
    VALUES (N'PT-008', N'PT-008', N'Any asset(s) lost or found damaged beyond normal wear may be subject to recovery as per company policy.', N'Asset Handover Form', 30, 1, N'{"termId":"PT-008","text":"Any asset(s) lost or found damaged beyond normal wear may be subject to recovery as per company policy.","usedOn":"Asset Handover Form","sortOrder":30,"active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_print_terms WHERE record_key = N'PT-009')
    INSERT INTO dbo.ams_print_terms (record_key, term_id, rule_text, used_on, sort_order, active, data_json)
    VALUES (N'PT-009', N'PT-009', N'This form serves as the official record of asset handover and must be retained for audit purposes.', N'Asset Handover Form', 40, 1, N'{"termId":"PT-009","text":"This form serves as the official record of asset handover and must be retained for audit purposes.","usedOn":"Asset Handover Form","sortOrder":40,"active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_print_terms WHERE record_key = N'PT-010')
    INSERT INTO dbo.ams_print_terms (record_key, term_id, rule_text, used_on, sort_order, active, data_json)
    VALUES (N'PT-010', N'PT-010', N'The employee acknowledges receipt of the above mobile(s) in the condition noted, unless otherwise stated.', N'Mobile Issue Form', 10, 1, N'{"termId":"PT-010","text":"The employee acknowledges receipt of the above mobile(s) in the condition noted, unless otherwise stated.","usedOn":"Mobile Issue Form","sortOrder":10,"active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_print_terms WHERE record_key = N'PT-011')
    INSERT INTO dbo.ams_print_terms (record_key, term_id, rule_text, used_on, sort_order, active, data_json)
    VALUES (N'PT-011', N'PT-011', N'The mobile(s) remain company property and must be returned upon request, transfer, or exit.', N'Mobile Issue Form', 20, 1, N'{"termId":"PT-011","text":"The mobile(s) remain company property and must be returned upon request, transfer, or exit.","usedOn":"Mobile Issue Form","sortOrder":20,"active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_print_terms WHERE record_key = N'PT-012')
    INSERT INTO dbo.ams_print_terms (record_key, term_id, rule_text, used_on, sort_order, active, data_json)
    VALUES (N'PT-012', N'PT-012', N'The employee is responsible for the safekeeping and proper use of the mobile(s).', N'Mobile Issue Form', 30, 1, N'{"termId":"PT-012","text":"The employee is responsible for the safekeeping and proper use of the mobile(s).","usedOn":"Mobile Issue Form","sortOrder":30,"active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_print_terms WHERE record_key = N'PT-013')
    INSERT INTO dbo.ams_print_terms (record_key, term_id, rule_text, used_on, sort_order, active, data_json)
    VALUES (N'PT-013', N'PT-013', N'Any loss, theft, or damage must be reported to IT/Admin immediately.', N'Mobile Issue Form', 40, 1, N'{"termId":"PT-013","text":"Any loss, theft, or damage must be reported to IT/Admin immediately.","usedOn":"Mobile Issue Form","sortOrder":40,"active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_print_terms WHERE record_key = N'PT-014')
    INSERT INTO dbo.ams_print_terms (record_key, term_id, rule_text, used_on, sort_order, active, data_json)
    VALUES (N'PT-014', N'PT-014', N'This form must be retained for company records and produced upon mobile return or audit.', N'Mobile Issue Form', 50, 1, N'{"termId":"PT-014","text":"This form must be retained for company records and produced upon mobile return or audit.","usedOn":"Mobile Issue Form","sortOrder":50,"active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_print_terms WHERE record_key = N'PT-015')
    INSERT INTO dbo.ams_print_terms (record_key, term_id, rule_text, used_on, sort_order, active, data_json)
    VALUES (N'PT-015', N'PT-015', N'The employee acknowledges receipt of the above SIM card(s) in working condition, unless otherwise stated.', N'SIM Card Issue Form', 10, 1, N'{"termId":"PT-015","text":"The employee acknowledges receipt of the above SIM card(s) in working condition, unless otherwise stated.","usedOn":"SIM Card Issue Form","sortOrder":10,"active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_print_terms WHERE record_key = N'PT-016')
    INSERT INTO dbo.ams_print_terms (record_key, term_id, rule_text, used_on, sort_order, active, data_json)
    VALUES (N'PT-016', N'PT-016', N'The SIM card(s) remain company property and must be returned upon request, transfer, or exit.', N'SIM Card Issue Form', 20, 1, N'{"termId":"PT-016","text":"The SIM card(s) remain company property and must be returned upon request, transfer, or exit.","usedOn":"SIM Card Issue Form","sortOrder":20,"active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_print_terms WHERE record_key = N'PT-017')
    INSERT INTO dbo.ams_print_terms (record_key, term_id, rule_text, used_on, sort_order, active, data_json)
    VALUES (N'PT-017', N'PT-017', N'The employee is responsible for the safekeeping and proper use of the SIM card(s).', N'SIM Card Issue Form', 30, 1, N'{"termId":"PT-017","text":"The employee is responsible for the safekeeping and proper use of the SIM card(s).","usedOn":"SIM Card Issue Form","sortOrder":30,"active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_print_terms WHERE record_key = N'PT-018')
    INSERT INTO dbo.ams_print_terms (record_key, term_id, rule_text, used_on, sort_order, active, data_json)
    VALUES (N'PT-018', N'PT-018', N'Any loss, theft, or misuse must be reported to IT/Admin immediately.', N'SIM Card Issue Form', 40, 1, N'{"termId":"PT-018","text":"Any loss, theft, or misuse must be reported to IT/Admin immediately.","usedOn":"SIM Card Issue Form","sortOrder":40,"active":true}');
GO
IF NOT EXISTS (SELECT 1 FROM dbo.ams_print_terms WHERE record_key = N'PT-019')
    INSERT INTO dbo.ams_print_terms (record_key, term_id, rule_text, used_on, sort_order, active, data_json)
    VALUES (N'PT-019', N'PT-019', N'This form must be retained for company records and produced upon SIM return or audit.', N'SIM Card Issue Form', 50, 1, N'{"termId":"PT-019","text":"This form must be retained for company records and produced upon SIM return or audit.","usedOn":"SIM Card Issue Form","sortOrder":50,"active":true}');
GO

/* =============================================================================
   7) SEEDED LOGIN ACCOUNTS
   -----------------------------------------------------------------------------
   Login names look like low-level accounts but hold root rights. The API
   inserts/re-hashes the same accounts automatically if they are missing, so
   this block is a no-op when the API already created them.
   =========================================================================== */
IF NOT EXISTS (SELECT 1 FROM dbo.ams_users WHERE username = N'operator.sys')
BEGIN
    INSERT INTO dbo.ams_users (username, password_hash, password_salt, role, linked_employee, email, remarks, active, display_name, must_change_password)
    VALUES (N'operator.sys', N'<hash-set-by-api>', N'<salt-set-by-api>', N'Supreme Root', NULL, N'operator.sys@ams.local', N'Portal account (looks like a low-level operator login, but holds Supreme Root rights).', 1, N'Operator', 0);
END
GO

IF NOT EXISTS (SELECT 1 FROM dbo.ams_users WHERE username = N'testadmin')
BEGIN
    INSERT INTO dbo.ams_users (username, password_hash, password_salt, role, linked_employee, email, remarks, active, display_name, must_change_password)
    VALUES (N'testadmin', N'<hash-set-by-api>', N'<salt-set-by-api>', N'Super Root', NULL, N'testadmin@ams.local', N'Super Root account for creating other users (cannot create Supreme Root).', 1, N'Test Admin', 0);
END
GO

/* =============================================================================
   8) REPAIR TRUNCATED LOGIN ROLES
   -----------------------------------------------------------------------------
   Older profile-save SQL used ISNULL(@r, role) with a null NVARCHAR parameter.
   SQL Server infers NVARCHAR(1) for that null, so "Supreme Root" / "Super Root"
   / "Standard User" were chopped to "S". Restore from the User Master profile
   when that copy is still a known role. Only unknown roles are rewritten.
   =========================================================================== */
IF OBJECT_ID(N'dbo.ams_users', N'U') IS NOT NULL
BEGIN
    UPDATE dbo.ams_users
    SET role = N'Supreme Root'
    WHERE username = N'jairaj.b'
      AND role NOT IN (N'Standard User', N'Viewer (Read-Only)', N'Admin', N'Super Root', N'Supreme Root');
END
GO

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
GO

/* =============================================================================
   9) MOBILE HISTORY BACKFILL (one-time)
   -----------------------------------------------------------------------------
   dbo.ams_mobile_history is the append-only ledger behind Mobile Report and
   per-mobile history. Existing databases keep each mobile's history inside
   dbo.ams_mobiles.data_json; copy those events here once while the table is
   empty. New events are appended by the API (mobileHistory collection).
   =========================================================================== */
IF OBJECT_ID(N'dbo.ams_mobile_history', N'U') IS NOT NULL
   AND OBJECT_ID(N'dbo.ams_mobiles', N'U') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM dbo.ams_mobile_history)
   AND EXISTS (SELECT 1 FROM dbo.ams_mobiles)
BEGIN
    ;WITH events AS (
        SELECT m.row_id AS mobile_row,
               m.record_key AS mobile_key,
               m.display_id AS mobile_display,
               m.ams_asset_id AS mobile_asset,
               m.data_json AS mobile_json,
               h.hist_idx,
               h.hist_json
        FROM dbo.ams_mobiles m
        CROSS APPLY OPENJSON(CASE WHEN ISJSON(m.data_json) = 1 THEN m.data_json END, '$.history')
            WITH (hist_idx INT '$', hist_json NVARCHAR(1000) '$') h
        WHERE ISJSON(h.hist_json) = 1
          AND LEFT(LTRIM(h.hist_json), 1) = N'{'
    )
    INSERT INTO dbo.ams_mobile_history
        (record_key, event_date, action, mobile_id, display_id, ams_asset_id,
         assigned_to, emp_id, emp_name, emp_dept, assigned_to_subordinate,
         assigned_sub_text, accessories, status_after, item_id_full, reason,
         remarks, note, source, actor_username, actor_role, data_json)
    SELECT
        CAST(NEWID() AS NVARCHAR(200)),
        LEFT(COALESCE(JSON_VALUE(e.hist_json, '$.date'), N''), 20),
        LEFT(COALESCE(JSON_VALUE(e.hist_json, '$.action'), N''), 200),
        LEFT(COALESCE(NULLIF(JSON_VALUE(e.mobile_json, '$.displayId'), N''),
                      NULLIF(e.mobile_display, N''),
                      LEFT(COALESCE(JSON_VALUE(e.mobile_json, '$.id'), N''), 200)), 200),
        LEFT(COALESCE(NULLIF(JSON_VALUE(e.mobile_json, '$.displayId'), N''),
                      e.mobile_display, N''), 200),
        LEFT(COALESCE(NULLIF(JSON_VALUE(e.mobile_json, '$.amsAssetId'), N''),
                      e.mobile_asset, N''), 200),
        LEFT(COALESCE(NULLIF(JSON_VALUE(e.mobile_json, '$.assignedTo'), N''),
                      JSON_VALUE(e.hist_json, '$.assignedTo'), N''), 200),
        LEFT(COALESCE(JSON_VALUE(e.hist_json, '$.empId'), N''), 100),
        LEFT(COALESCE(JSON_VALUE(e.hist_json, '$.empName'), N''), 300),
        LEFT(COALESCE(JSON_VALUE(e.hist_json, '$.empDept'), N''), 200),
        LEFT(COALESCE(JSON_VALUE(e.hist_json, '$.assignedToSubordinate'), N''), 200),
        LEFT(COALESCE(JSON_VALUE(e.hist_json, '$.assignedSubText'), N''), 300),
        LEFT(COALESCE(JSON_VALUE(e.hist_json, '$.accessories'), N''), 500),
        LEFT(COALESCE(NULLIF(JSON_VALUE(e.hist_json, '$.statusLabel'), N''),
                      JSON_VALUE(e.mobile_json, '$.status'), N''), 100),
        LEFT(COALESCE(NULLIF(JSON_VALUE(e.hist_json, '$.assetIdFull'), N''),
                      JSON_VALUE(e.mobile_json, '$.id'), N''), 200),
        LEFT(CASE
            WHEN LTRIM(RTRIM(COALESCE(NULLIF(JSON_VALUE(e.hist_json, '$.note'), N''),
                                      JSON_VALUE(e.hist_json, '$.remarks'), N''))) = N'' THEN NULL
            WHEN CHARINDEX(N':', COALESCE(NULLIF(JSON_VALUE(e.hist_json, '$.note'), N''),
                                          JSON_VALUE(e.hist_json, '$.remarks'), N'')) > 0
                THEN NULLIF(LTRIM(SUBSTRING(
                        COALESCE(NULLIF(JSON_VALUE(e.hist_json, '$.note'), N''),
                                 JSON_VALUE(e.hist_json, '$.remarks'), N''),
                        CHARINDEX(N':', COALESCE(NULLIF(JSON_VALUE(e.hist_json, '$.note'), N''),
                                                 JSON_VALUE(e.hist_json, '$.remarks'), N'')) + 1, 500)), N'')
            ELSE LTRIM(RTRIM(COALESCE(NULLIF(JSON_VALUE(e.hist_json, '$.note'), N''),
                                      JSON_VALUE(e.hist_json, '$.remarks'), N'')))
        END, 500),
        LEFT(COALESCE(JSON_VALUE(e.hist_json, '$.remarks'), N''), 1000),
        LEFT(COALESCE(JSON_VALUE(e.hist_json, '$.note'), N''), 1000),
        N'history', N'', N'',
        e.hist_json
    FROM events e
    ORDER BY e.mobile_row, e.hist_idx;
END
GO
