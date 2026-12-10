using System.Data;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Konscious.Security.Cryptography;
using Microsoft.Data.SqlClient;

namespace AMS.API.Data;

/// <summary>
/// Database access layer for the AMS-v4-0 database.
///
/// Business data (assets, employees, masters, settings, ...) is stored in one
/// per-entity table (ams_assets, ams_employees, ams_sim_operators, ...) instead
/// of a single JSON collector table, so data is queryable / indexable with real
/// SQL. Each record is stored as a row carrying:
///   - row_id      : identity column preserving the display order (the frontend
///                   keeps its arrays in display order and replaces them
///                   wholesale when it saves).
///   - record_key  : the application's natural key for the record.
///   - typed columns: the important business fields promoted to real columns.
///   - data_json   : the full JSON record (what the frontend reads/writes).
///
/// The old dbo.ams_collections table is retained and its rows are migrated into
/// the per-entity tables on first run (see MigrateLegacyCollectionsAsync).
///
/// The ams_users table is fully relational because login is security critical
/// (username primary key + PBKDF2 password hash).
///
/// Schema creation, the per-entity tables, the migrated/seed data and the seeded
/// login accounts are all idempotent and run automatically at startup, so the
/// app works even if the AMS-v4-0.sql script was never executed manually.
/// </summary>
public class AmsDb
{
    private string _connectionString;
    private readonly string _dbName;

    public AmsDb(IConfiguration config)
    {
        _connectionString = config.GetConnectionString("Default") ?? "";
        _dbName = "AMS-v4-0";
    }

    /// <summary>Connection string targeted at the AMS-v4-0 database.</summary>
    public string ConnectionString => _connectionString;

    /// <summary>Use the instance chosen by <see cref="SqlServerLocator"/> at startup.</summary>
    public void ApplyConnectionString(string connectionString)
    {
        if (!string.IsNullOrWhiteSpace(connectionString))
            _connectionString = connectionString;
    }

    private string GetDbConnectionString()
    {
        // Point the same credentials at a specific database instead of master.
        var builder = new SqlConnectionStringBuilder(_connectionString) { InitialCatalog = _dbName };
        return builder.ConnectionString;
    }

    private string GetMasterConnectionString()
    {
        var builder = new SqlConnectionStringBuilder(_connectionString) { InitialCatalog = "master" };
        return builder.ConnectionString;
    }

    /// <summary>
    /// Ensures the database, schema, per-entity tables, migrated/seed data and
    /// the seeded login accounts exist. Each step is best-effort: if the caller
    /// lacks permission to create the database they will have run
    /// Setup-AMS-v4-0.bat (sqlcmd) instead, and the remaining steps still run
    /// against the existing database.
    /// </summary>
    public async Task InitializeAsync()
    {
        await EnsureDatabaseExistsAsync();
        await EnsureSchemaAsync();
        await EnsureSeedUserAsync();
        await RepairTruncatedUserRolesAsync();
        await MigrateLegacyCollectionsAsync();
        await EnsureSeedLookupsAsync();
    }

    private async Task EnsureDatabaseExistsAsync()
    {
        try
        {
            await using var conn = new SqlConnection(GetMasterConnectionString());
            await conn.OpenAsync();
            var cmd = new SqlCommand(
                $"IF DB_ID(@db) IS NULL CREATE DATABASE [{_dbName}];", conn);
            cmd.Parameters.AddWithValue("@db", _dbName);
            await cmd.ExecuteNonQueryAsync();
        }
        catch
        {
            // Permission denied to create a database - the user should run the
            // provided Setup-AMS-v4-0.bat (sqlcmd) as an administrator. The
            // schema step below will still run if the database already exists.
        }
    }

    /* =========================================================================
       PER-ENTITY TABLE DDL  (mirrors database/AMS-v4-0.sql)
       Each table: row_id IDENTITY, record_key, typed columns, data_json,
       updated_at. Log tables (consumable_log / spare_part_log) are keyed on
       row_id because log entries have no natural key.
       ========================================================================= */

    private const string SchemaTablesSql = @"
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
                token_version   INT            NOT NULL DEFAULT 0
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
                issued_to_other NVARCHAR(300) NULL,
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
                issued_to_other   NVARCHAR(300) NULL,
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
";

    private const string SchemaIndexesSql = @"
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
        IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ams_security_log_time' AND object_id = OBJECT_ID(N'dbo.ams_security_log'))
            AND OBJECT_ID(N'dbo.ams_security_log', N'U') IS NOT NULL
            CREATE INDEX IX_ams_security_log_time ON dbo.ams_security_log(event_time);
 ";

    private async Task EnsureSchemaAsync()
    {
        await using var conn = new SqlConnection(GetDbConnectionString());
        await conn.OpenAsync();

        await ExecuteAsync(conn, SchemaTablesSql);

        /* Idempotent column additions for databases created before the profile
           columns existed (ALTER TABLE ... ADD is not idempotent in T-SQL). */
        await ExecuteAsync(conn, @"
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
            IF OBJECT_ID(N'dbo.ams_consumable_log', N'U') IS NOT NULL
                AND COL_LENGTH(N'dbo.ams_consumable_log', N'issued_to_other') IS NULL
                ALTER TABLE dbo.ams_consumable_log ADD issued_to_other NVARCHAR(300) NULL;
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
                AND COL_LENGTH(N'dbo.ams_spare_part_log', N'issued_to_other') IS NULL
                ALTER TABLE dbo.ams_spare_part_log ADD issued_to_other NVARCHAR(300) NULL;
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
                ALTER TABLE dbo.ams_sim_cards ADD assigned_sub_text NVARCHAR(300) NULL;");

        await ExecuteAsync(conn, SchemaIndexesSql);
    }

    /// <summary>
    /// Restore login roles truncated to a single character by the old
    /// <c>ISNULL(@r, role)</c> update (SQL infers NVARCHAR(1) from a null
    /// parameter and silently chops "Supreme Root" to "S"). Only rows whose
    /// current role is not a known AMS role are touched; valid roles and
    /// future users are left unchanged. The full role is copied from the
    /// User Master profile row when that value is still valid.
    /// </summary>
    private async Task RepairTruncatedUserRolesAsync()
    {
        await using var conn = new SqlConnection(GetDbConnectionString());
        await conn.OpenAsync();
        await using var cmd = new SqlCommand(@"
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
            END", conn);
        await cmd.ExecuteNonQueryAsync();
    }

    public static readonly string[] KnownUserRoles =
    {
        "Standard User",
        "Viewer (Read-Only)",
        "Admin",
        "Super Root",
        "Supreme Root",
    };

    public static bool IsValidUserRole(string? role) =>
        !string.IsNullOrWhiteSpace(role) && Array.IndexOf(KnownUserRoles, role) >= 0;

    private async Task EnsureSeedUserAsync()
    {
        // Seed passwords can be supplied by environment variables so known
        // development credentials are never reused for a shared deployment.
        var operatorPassword = Environment.GetEnvironmentVariable(AmsSecurity.SeedOperatorPasswordEnv);
        if (string.IsNullOrWhiteSpace(operatorPassword)) operatorPassword = AmsSecurity.DefaultSeedOperatorPassword;
        var adminPassword = Environment.GetEnvironmentVariable(AmsSecurity.SeedAdminPasswordEnv);
        if (string.IsNullOrWhiteSpace(adminPassword)) adminPassword = AmsSecurity.DefaultSeedAdminPassword;

        /* (username, password, role, email, remarks, displayName) */
        (string, string, string, string, string, string)[] seeds =
        {
            ("operator.sys", operatorPassword, "Supreme Root", "operator.sys@ams.local",
             "Portal account (looks like a low-level operator login, but holds Supreme Root rights).", "Operator"),
            ("testadmin", adminPassword, "Super Root", "testadmin@ams.local",
             "Super Root account for creating other users (cannot create Supreme Root).", "Test Admin"),
        };

        await using var conn = new SqlConnection(GetDbConnectionString());
        await conn.OpenAsync();

        foreach (var (username, password, role, email, remarks, displayName) in seeds)
        {
            var rowExists = false;
            string? existingHash = null;
            string? existingSalt = null;

            await using (var q = new SqlCommand(
                "SELECT password_hash, password_salt, role, active FROM dbo.ams_users WHERE username = @u;", conn))
            {
                q.Parameters.AddWithValue("@u", username);
                await using var r = await q.ExecuteReaderAsync();
                if (await r.ReadAsync())
                {
                    rowExists = true;
                    existingHash = r.IsDBNull(0) ? null : r.GetString(0);
                    existingSalt = r.IsDBNull(1) ? null : r.GetString(1);
                }
            }

            if (rowExists && HashUtils.LooksLikeRealSecret(existingHash) && HashUtils.LooksLikeRealSecret(existingSalt))
            {
                /* The account already has a usable password. Never rewrite its
                   password, role or active flag on startup - an administrator
                   may have changed or deactivated it, and doing so would also
                   silently restore a known password after every restart. Only
                   placeholder rows (from AMS-v4-0.sql) fall through below. */
                continue;
            }

            var salt = HashUtils.NewSalt();
            var hash = HashUtils.HashPassword(password, salt);

            if (rowExists)
            {
                // Keep the seeded account in sync (re-hash + re-activate). A row
                // inserted by AMS-v4-0.sql carries a placeholder hash until the
                // API first runs, so this update guarantees a valid login.
                var upd = new SqlCommand(@"
                    UPDATE dbo.ams_users
                    SET password_hash = @h, password_salt = @s, role = @r, active = 1
                    WHERE username = @u;", conn);
                upd.Parameters.AddWithValue("@h", hash);
                upd.Parameters.AddWithValue("@s", salt);
                upd.Parameters.Add("@r", SqlDbType.NVarChar, 50).Value = role;
                upd.Parameters.AddWithValue("@u", username);
                await upd.ExecuteNonQueryAsync();
                continue;
            }

            var cmd = new SqlCommand(@"
                INSERT INTO dbo.ams_users (username, password_hash, password_salt, role, linked_employee, email, remarks, active, display_name)
                VALUES (@u, @h, @s, @r, NULL, @e, @m, 1, @dn);", conn);
            cmd.Parameters.AddWithValue("@u", username);
            cmd.Parameters.AddWithValue("@h", hash);
            cmd.Parameters.AddWithValue("@s", salt);
            cmd.Parameters.Add("@r", SqlDbType.NVarChar, 50).Value = role;
            cmd.Parameters.AddWithValue("@e", email);
            cmd.Parameters.AddWithValue("@m", remarks);
            cmd.Parameters.AddWithValue("@dn", displayName);
            await cmd.ExecuteNonQueryAsync();
        }
    }

    /* =========================================================================
       COLLECTION REGISTRY  (collection key -> table + typed column mapping)
       ========================================================================= */

    private sealed class TableDef
    {
        public string Key = "";                  // collection key (api/collection/{key})
        public string Table = "";                // dbo table name
        public string? KeyField;                 // JSON field used as record_key (array collections)
        public string? FixedKey;                 // fixed record_key for document collections
        public bool IsDocument;                  // single-record object collection
        public List<ColumnDef> Columns = new();  // typed columns

        public sealed class ColumnDef
        {
            public string Sql = "";              // SQL column name
            public string? Json;                 // JSON field to read (null => skip / custom)
            public string Type = "nvarchar";     // nvarchar | int | bit
            public Func<JsonElement, object?>? Compute; // optional custom extractor
        }
    }

    private static readonly TableDef[] TableDefs = BuildTableDefs();

    private static TableDef[] BuildTableDefs()
    {
        TableDef.ColumnDef C(string sql, string? json, string type = "nvarchar", Func<JsonElement, object?>? compute = null)
            => new() { Sql = sql, Json = json, Type = type, Compute = compute };

        var defs = new List<TableDef>();

        defs.Add(new TableDef
        {
            Key = "assets", Table = "ams_assets", KeyField = "id",
            Columns =
            {
                C("asset_id", "id"), C("ams_asset_id", "amsAssetId"),
                C("display_id", "displayId"), C("name", "name"),
                C("status", "status"), C("asset_type", "type"),
                C("category", "category"), C("make", "make"),
                C("site", "site"), C("current_site", "currentSite"),
                C("purchase_site", "purchaseSite"),
                C("assigned_to", "assignedTo"),
                C("assigned_to_subordinate", "assignedToSubordinate"),
                C("assigned_sub_text", "assignedSubText"),
                C("assigned_date", "assignedDate"),
                C("model", "model"), C("serial_number", "serialNumber"),
                C("vendor", "vendor"), C("purchase_date", "purchaseDate"),
                C("warranty_end", "warrantyEnd"), C("purchase_cost", "purchaseCost"),
            },
        });
        defs.Add(new TableDef
        {
            Key = "mobiles", Table = "ams_mobiles", KeyField = "id",
            Columns =
            {
                C("asset_id", "id"), C("ams_asset_id", "amsAssetId"),
                C("display_id", "displayId"), C("name", "name"),
                C("status", "status"), C("asset_type", "type"),
                C("category", "category"), C("make", "make"),
                C("site", "site"), C("current_site", "currentSite"),
                C("purchase_site", "purchaseSite"),
                C("assigned_to", "assignedTo"),
                C("assigned_to_subordinate", "assignedToSubordinate"),
                C("assigned_sub_text", "assignedSubText"),
                C("assigned_date", "assignedDate"),
                C("model", "model"), C("model_number", "modelNumber"),
                C("serial_number", "serialNumber"),
                C("imei1", "imei1"), C("imei2", "imei2"),
                C("battery_no", "batteryNo"), C("charger_no", "chargerNo"),
                C("sim_mobile_no", "simMobileNo"), C("vendor", "vendor"),
                C("purchase_date", "purchaseDate"), C("warranty_end", "warrantyEnd"),
                C("purchase_cost", "purchaseCost"),
            },
        });

        defs.Add(new TableDef
        {
            Key = "employees", Table = "ams_employees", KeyField = "amsId",
            Columns =
            {
                C("ams_id", "amsId"), C("emp_id", "empId"),
                C("emp_id_company", "empIdCompany"),
                C("full_name", null, "nvarchar", (r) =>
                {
                    if (r.TryGetProperty("name", out var n) && n.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(n.GetString()))
                        return n.GetString();
                    var parts = new[]
                    {
                        (r.TryGetProperty("firstName", out var f) && f.ValueKind == JsonValueKind.String ? f.GetString() : ""),
                        (r.TryGetProperty("middleName", out var m) && m.ValueKind == JsonValueKind.String ? m.GetString() : ""),
                        (r.TryGetProperty("lastName", out var l) && l.ValueKind == JsonValueKind.String ? l.GetString() : ""),
                    };
                    var name = string.Join(" ", parts.Where(p => !string.IsNullOrWhiteSpace(p)));
                    return string.IsNullOrWhiteSpace(name) ? null : name;
                }),
                C("department", "department"), C("designation", "designation"),
                C("site", "site"),
                C("status", "status"),
                C("contact", "contact"), C("email", "email"),
                C("manager_ams_id", "managerAmsId"),
            },
        });

        defs.Add(new TableDef
        {
            Key = "assetTypes", Table = "ams_asset_types", KeyField = "name",
            Columns = { C("name", "name"), C("shortform", "shortform"), C("category", "category"), C("active", "active", "bit") },
        });
        defs.Add(new TableDef
        {
            Key = "assetMakes", Table = "ams_asset_makes", KeyField = "makeCode",
            Columns = { C("make_code", "makeCode"), C("name", "name"), C("asset_type", "assetType"), C("active", "active", "bit") },
        });
        defs.Add(new TableDef
        {
            Key = "assetCategories", Table = "ams_asset_categories", KeyField = "name",
            Columns = { C("name", "name"), C("used_on", "usedOn"), C("active", "active", "bit") },
        });
        defs.Add(new TableDef
        {
            Key = "sites", Table = "ams_sites", KeyField = "name",
            Columns = { C("name", "name"), C("shortform", "shortform"), C("address", "address"), C("active", "active", "bit") },
        });
        defs.Add(new TableDef
        {
            Key = "departments", Table = "ams_departments", KeyField = "name",
            Columns = { C("name", "name"), C("shortform", "shortform"), C("active", "active", "bit") },
        });
        defs.Add(new TableDef
        {
            Key = "designations", Table = "ams_designations", KeyField = "name",
            Columns = { C("name", "name"), C("active", "active", "bit") },
        });
        defs.Add(new TableDef
        {
            Key = "accessories", Table = "ams_accessories", KeyField = "accCode",
            Columns = { C("acc_code", "accCode"), C("name", "name"), C("asset_type", "assetType"), C("site", "site"), C("active", "active", "bit") },
        });
        defs.Add(new TableDef
        {
            Key = "vendors", Table = "ams_vendors", KeyField = "name",
            Columns = { C("vendor_id", "vendorId"), C("name", "name"), C("category", "category"), C("city", "city"),
                        C("contact_person", "contactPerson"), C("phone", "phone"), C("email", "email"),
                        C("gstin", "gstin"), C("remarks", "remarks"), C("active", "active", "bit") },
        });
        defs.Add(new TableDef
        {
            Key = "simOperators", Table = "ams_sim_operators", KeyField = "name",
            Columns = { C("name", "name"), C("helpline", "helpline"), C("website", "website"), C("active", "active", "bit") },
        });
        defs.Add(new TableDef
        {
            Key = "simPlans", Table = "ams_sim_plans", KeyField = "name",
            Columns = { C("name", "name"), C("plan_type", "planType"), C("description", "description"), C("active", "active", "bit") },
        });
        defs.Add(new TableDef
        {
            Key = "consumableCategories", Table = "ams_consumable_categories", KeyField = "name",
            Columns = { C("name", "name"), C("description", "description"), C("active", "active", "bit") },
        });
        defs.Add(new TableDef
        {
            Key = "consumableUnits", Table = "ams_consumable_units", KeyField = "name",
            Columns = { C("name", "name"), C("description", "description"), C("active", "active", "bit") },
        });
        defs.Add(new TableDef
        {
            Key = "sparePartCategories", Table = "ams_spare_part_categories", KeyField = "name",
            Columns = { C("name", "name"), C("description", "description"), C("active", "active", "bit") },
        });
        defs.Add(new TableDef
        {
            Key = "vendorCategories", Table = "ams_vendor_categories", KeyField = "name",
            Columns = { C("name", "name"), C("description", "description"), C("active", "active", "bit") },
        });
        defs.Add(new TableDef
        {
            Key = "printTerms", Table = "ams_print_terms", KeyField = "termId",
            Columns = { C("term_id", "termId"), C("rule_text", "text"), C("used_on", "usedOn"),
                        C("sort_order", "sortOrder", "int"), C("active", "active", "bit") },
        });
        defs.Add(new TableDef
        {
            Key = "consumables", Table = "ams_consumables", KeyField = "consumableId",
            Columns =
            {
                C("consumable_id", "consumableId"), C("name", "name"),
                C("category", "category"), C("unit", "unit"), C("site", "site"),
                C("qty", "qty", "int"), C("reorder_level", "reorderLevel", "int"),
                C("restock_date", "restockDate"), C("warranty_date", "warrantyDate"),
                C("unit_cost", "unitCost"), C("vendor", "vendor"), C("remarks", "remarks"),
            },
        });
        defs.Add(new TableDef
        {
            Key = "consumableLog", Table = "ams_consumable_log", KeyField = null,
            Columns =
            {
                C("log_date", "date"), C("consumable_id", "consumableId"),
                C("name", "name"), C("site", "site"), C("log_type", "type"),
                C("qty", "qty", "int"), C("by_whom", "by"), C("issued_to_other", "issuedToOther"), C("remarks", "remarks"),
            },
        });
        defs.Add(new TableDef
        {
            Key = "spareParts", Table = "ams_spare_parts", KeyField = "partId",
            Columns =
            {
                C("part_id", "partId"), C("name", "name"),
                C("category", "category"), C("asset_type", "assetType"),
                C("site", "site"), C("qty", "qty", "int"),
                C("reorder_level", "reorderLevel", "int"),
                C("restock_date", "restockDate"), C("warranty_date", "warrantyDate"),
                C("unit_cost", "unitCost"), C("vendor", "vendor"), C("remarks", "remarks"),
            },
        });
        defs.Add(new TableDef
        {
            Key = "sparePartLog", Table = "ams_spare_part_log", KeyField = null,
            Columns =
            {
                C("log_date", "date"), C("part_id", "partId"),
                C("name", "name"), C("site", "site"), C("log_type", "type"),
                C("qty", "qty", "int"), C("by_whom", "by"), C("issued_to_other", "issuedToOther"), C("remarks", "remarks"),
                C("asset_base_id", "assetBaseId"), C("asset_id_snapshot", "assetIdSnapshot"),
            },
        });
        defs.Add(new TableDef
        {
            Key = "simCards", Table = "ams_sim_cards", KeyField = "simId",
            Columns =
            {
                C("sim_id", "simId"), C("mobile_number", "mobileNumber"),
                C("operator", "operator"), C("plan_name", "plan"),
                C("status", "status"), C("assigned_to", "assignedTo"),
                C("iccid", "iccid"), C("activation_date", "activationDate"),
                C("vendor", "vendor"), C("cost", "cost"),
                C("assigned_date", "assignedDate"),
                C("assigned_to_subordinate", "assignedToSubordinate"),
                C("assigned_sub_text", "assignedSubText"),
                C("linked_mobile_id", "linkedMobileId"),
                C("personal_mobile", "personalMobile", "bit"), C("site", "site"),
                C("remarks", "remarks"),
            },
        });
        defs.Add(new TableDef
        {
            Key = "users", Table = "ams_user_profiles", KeyField = "username",
            Columns = { C("username", "username"), C("role", "role"), C("display_name", "displayName"),
                        C("email", "email"), C("contact_no", "contactNo"), C("address", "address"),
                        C("dob", "dob"), C("gender", "gender"), C("linked_employee", "linkedEmployee"),
                        C("remarks", "remarks"), C("active", "active", "bit") },
        });
        defs.Add(new TableDef
        {
            Key = "exitRecords", Table = "ams_exit_records", KeyField = "exitId",
            Columns = { C("exit_id", "exitId"), C("ams_id", "amsId"), C("emp_name", "empName") },
        });
        defs.Add(new TableDef
        {
            Key = "assignmentEvents", Table = "ams_assignment_events", KeyField = null,
            Columns =
            {
                C("event_date", "date"), C("action", "action"),
                C("item_kind", "itemKind"), C("item_key", "itemKey"),
                C("assigned_to", "assignedTo"), C("emp_id", "empId"),
                C("emp_name", "empName"), C("emp_dept", "empDept"),
                C("assigned_to_subordinate", "assignedToSubordinate"),
                C("assigned_sub_text", "assignedSubText"),
                C("accessories", "accessories"), C("status_after", "statusLabel"),
                C("item_id_full", "assetIdFull"), C("remarks", "remarks"),
                C("actor_username", "actorUsername"), C("actor_role", "actorRole"),
            },
        });
        defs.Add(new TableDef
        {
            Key = "activityLog", Table = "ams_activity_log", KeyField = null,
            Columns =
            {
                C("log_time", "time"), C("actor_role", "actorRole"),
                C("actor_username", "actorUsername"), C("page", "page"),
                C("log_type", "type"), C("message", "message"),
            },
        });

        /* Document collections (single-record objects) share fixed keys. */
        defs.Add(new TableDef
        {
            Key = "company", Table = "ams_company", IsDocument = true, FixedKey = "company",
            Columns = { C("name", "companyName"), C("address", "address"), C("slogan", "slogan"),
                        C("hr_admin_contact", "hrAdminContact"), C("head_title", "headTitle"),
                        C("head_contact", "headContact") },
        });
        defs.Add(new TableDef
        {
            Key = "roleAccess", Table = "ams_documents", IsDocument = true, FixedKey = "roleAccess",
            Columns = { },
        });
        defs.Add(new TableDef
        {
            Key = "reportPrefs", Table = "ams_documents", IsDocument = true, FixedKey = "reportPrefs",
            Columns = { },
        });
        defs.Add(new TableDef
        {
            Key = "portalPrefs", Table = "ams_documents", IsDocument = true, FixedKey = "portalPrefs",
            Columns = { },
        });
        defs.Add(new TableDef
        {
            Key = "accessRights", Table = "ams_documents", IsDocument = true, FixedKey = "accessRights",
            Columns = { },
        });

        return defs.ToArray();
    }

    private static TableDef? GetTableDef(string key)
        => TableDefs.FirstOrDefault(t => t.Key.Equals(key, StringComparison.OrdinalIgnoreCase));

    /* =========================================================================
       LEGACY MIGRATION  (dbo.ams_collections -> per-entity tables)
       Runs only when a target table is still empty and a legacy row exists, so
       it is safe to re-run and never overwrites newer data.
       ========================================================================= */

    private async Task MigrateLegacyCollectionsAsync()
    {
        await using var conn = new SqlConnection(GetDbConnectionString());
        await conn.OpenAsync();

        var legacyExists = (int?)await ExecuteScalarAsync(conn,
            "SELECT COUNT(1) FROM sys.tables WHERE name = 'ams_collections'") > 0;
        if (!legacyExists) return;

        foreach (var def in TableDefs)
        {
            var count = (int?)await ExecuteScalarAsync(conn,
                $"SELECT COUNT(1) FROM dbo.{def.Table}") ?? 0;
            if (count > 0) continue; // already populated (seeded or migrated earlier)

            var legacy = await ExecuteScalarAsync(conn,
                "SELECT data_json FROM dbo.ams_collections WHERE collection_key = @k",
                ("@k", def.Key)) as string;
            if (string.IsNullOrWhiteSpace(legacy)) continue;

            try
            {
                using var doc = JsonDocument.Parse(legacy);
                var root = doc.RootElement;
                if (def.IsDocument && root.ValueKind != JsonValueKind.Object) continue;
                if (!def.IsDocument && root.ValueKind != JsonValueKind.Array) continue;
                await SaveCollectionAsync(def.Key, legacy);
            }
            catch (JsonException)
            {
                // Malformed legacy payload - skip; the frontend starts empty.
            }
        }
    }

    /* =========================================================================
       LOOKUP SEEDS  (masters previously hardcoded in the UI, plus portalPrefs)
       Inserted only when the target table / document key is empty (mirrors AMS-v4-0.sql).
       ========================================================================= */

    private static readonly (string Key, string Json)[] SeedLookups =
    {
        ("simOperators", @"[
            {""name"":""Jio"",""helpline"":""198"",""website"":""https://www.jio.com"",""active"":true},
            {""name"":""Airtel"",""helpline"":""198"",""website"":""https://www.airtel.in"",""active"":true},
            {""name"":""Vodafone Idea"",""helpline"":""199"",""website"":""https://www.myvi.in"",""active"":true},
            {""name"":""BSNL"",""helpline"":""1503"",""website"":""https://www.bsnl.co.in"",""active"":true},
            {""name"":""MTNL"",""helpline"":""1503"",""website"":""https://www.mtnl.co.in"",""active"":true}
        ]"),
        ("simPlans", @"[
            {""name"":""Prepaid"",""planType"":""Prepaid"",""description"":"""",""active"":true},
            {""name"":""Postpaid"",""planType"":""Postpaid"",""description"":"""",""active"":true},
            {""name"":""Corporate Plan"",""planType"":""Corporate"",""description"":"""",""active"":true}
        ]"),
        ("consumableCategories", @"[
            {""name"":""Printer Supplies"",""description"":"""",""active"":true},
            {""name"":""Cables"",""description"":"""",""active"":true},
            {""name"":""Peripherals"",""description"":"""",""active"":true},
            {""name"":""Stationery"",""description"":"""",""active"":true},
            {""name"":""IT Accessories"",""description"":"""",""active"":true}
        ]"),
        ("consumableUnits", @"[
            {""name"":""Nos"",""description"":""Number of pieces"",""active"":true},
            {""name"":""Box"",""description"":"""",""active"":true},
            {""name"":""Pack"",""description"":"""",""active"":true},
            {""name"":""Ream"",""description"":"""",""active"":true},
            {""name"":""Meter"",""description"":"""",""active"":true}
        ]"),
        ("sparePartCategories", @"[
            {""name"":""Internal Component"",""description"":"""",""active"":true},
            {""name"":""Toner / Ink"",""description"":"""",""active"":true},
            {""name"":""Mechanical Part"",""description"":"""",""active"":true}
        ]"),
        ("vendorCategories", @"[
            {""name"":""Assets"",""description"":""Supplies assets / capital equipment"",""active"":true},
            {""name"":""Consumables"",""description"":""Supplies consumable items"",""active"":true},
            {""name"":""Spare Parts"",""description"":""Supplies spare / repair parts"",""active"":true},
            {""name"":""Services"",""description"":""Provides services (AMC, repair, etc.)"",""active"":true},
            {""name"":""All"",""description"":""General supplier - multiple categories"",""active"":true}
        ]"),
        ("departments", @"[
            {""name"":""Production"",""shortform"":""PRD"",""active"":true},
            {""name"":""IT"",""shortform"":""IT"",""active"":true},
            {""name"":""Facilities"",""shortform"":""FAC"",""active"":true},
            {""name"":""Admin"",""shortform"":""ADM"",""active"":true},
            {""name"":""Logistics"",""shortform"":""LOG"",""active"":true},
            {""name"":""Finance"",""shortform"":""FIN"",""active"":true},
            {""name"":""HR"",""shortform"":""HR"",""active"":true}
        ]"),
        ("designations", @"[
            {""name"":""Managing Director"",""active"":true},
            {""name"":""General Manager"",""active"":true},
            {""name"":""Department Manager"",""active"":true},
            {""name"":""Supervisor"",""active"":true},
            {""name"":""Engineer"",""active"":true},
            {""name"":""Technician"",""active"":true},
            {""name"":""Support Engineer"",""active"":true},
            {""name"":""Accountant"",""active"":true},
            {""name"":""HR Executive"",""active"":true},
            {""name"":""Machine Operator"",""active"":true},
            {""name"":""Security Guard"",""active"":true}
        ]"),
        ("portalPrefs", @"{""portalName"":""Asset Manager"",""fontSize"":""md"",""pageSize"":20,""toastEnabled"":true}"),
        ("printTerms", @"[
            {""termId"":""PT-001"",""text"":""The employee acknowledges receipt of the above asset(s) in the condition noted, unless otherwise stated."",""usedOn"":""Asset Issue Form"",""sortOrder"":10,""active"":true},
            {""termId"":""PT-002"",""text"":""The asset(s) remain company property and must be returned upon request, transfer, or exit."",""usedOn"":""Asset Issue Form"",""sortOrder"":20,""active"":true},
            {""termId"":""PT-003"",""text"":""The employee is responsible for the safekeeping and proper use of the asset(s)."",""usedOn"":""Asset Issue Form"",""sortOrder"":30,""active"":true},
            {""termId"":""PT-004"",""text"":""Any loss, theft, or damage must be reported to IT/Admin immediately."",""usedOn"":""Asset Issue Form"",""sortOrder"":40,""active"":true},
            {""termId"":""PT-005"",""text"":""This form must be retained for company records and produced upon asset return or audit."",""usedOn"":""Asset Issue Form"",""sortOrder"":50,""active"":true},
            {""termId"":""PT-006"",""text"":""The exiting employee confirms that all company asset(s) listed above have been returned in the condition stated."",""usedOn"":""Asset Handover Form"",""sortOrder"":10,""active"":true},
            {""termId"":""PT-007"",""text"":""The IT/Admin representative confirms physical verification of all returned asset(s)."",""usedOn"":""Asset Handover Form"",""sortOrder"":20,""active"":true},
            {""termId"":""PT-008"",""text"":""Any asset(s) lost or found damaged beyond normal wear may be subject to recovery as per company policy."",""usedOn"":""Asset Handover Form"",""sortOrder"":30,""active"":true},
            {""termId"":""PT-009"",""text"":""This form serves as the official record of asset handover and must be retained for audit purposes."",""usedOn"":""Asset Handover Form"",""sortOrder"":40,""active"":true},
            {""termId"":""PT-010"",""text"":""The employee acknowledges receipt of the above mobile(s) in the condition noted, unless otherwise stated."",""usedOn"":""Mobile Issue Form"",""sortOrder"":10,""active"":true},
            {""termId"":""PT-011"",""text"":""The mobile(s) remain company property and must be returned upon request, transfer, or exit."",""usedOn"":""Mobile Issue Form"",""sortOrder"":20,""active"":true},
            {""termId"":""PT-012"",""text"":""The employee is responsible for the safekeeping and proper use of the mobile(s)."",""usedOn"":""Mobile Issue Form"",""sortOrder"":30,""active"":true},
            {""termId"":""PT-013"",""text"":""Any loss, theft, or damage must be reported to IT/Admin immediately."",""usedOn"":""Mobile Issue Form"",""sortOrder"":40,""active"":true},
            {""termId"":""PT-014"",""text"":""This form must be retained for company records and produced upon mobile return or audit."",""usedOn"":""Mobile Issue Form"",""sortOrder"":50,""active"":true},
            {""termId"":""PT-015"",""text"":""The employee acknowledges receipt of the above SIM card(s) in working condition, unless otherwise stated."",""usedOn"":""SIM Card Issue Form"",""sortOrder"":10,""active"":true},
            {""termId"":""PT-016"",""text"":""The SIM card(s) remain company property and must be returned upon request, transfer, or exit."",""usedOn"":""SIM Card Issue Form"",""sortOrder"":20,""active"":true},
            {""termId"":""PT-017"",""text"":""The employee is responsible for the safekeeping and proper use of the SIM card(s)."",""usedOn"":""SIM Card Issue Form"",""sortOrder"":30,""active"":true},
            {""termId"":""PT-018"",""text"":""Any loss, theft, or misuse must be reported to IT/Admin immediately."",""usedOn"":""SIM Card Issue Form"",""sortOrder"":40,""active"":true},
            {""termId"":""PT-019"",""text"":""This form must be retained for company records and produced upon SIM return or audit."",""usedOn"":""SIM Card Issue Form"",""sortOrder"":50,""active"":true}
        ]"),
    };

    private async Task EnsureSeedLookupsAsync()
    {
        await using var conn = new SqlConnection(GetDbConnectionString());
        await conn.OpenAsync();

        foreach (var (key, json) in SeedLookups)
        {
            var def = GetTableDef(key);
            if (def is null) continue;
            int count;
            if (def.IsDocument)
            {
                count = (int?)await ExecuteScalarAsync(conn,
                    $"SELECT COUNT(1) FROM dbo.{def.Table} WHERE record_key = @k",
                    ("@k", def.FixedKey!)) ?? 0;
            }
            else
            {
                count = (int?)await ExecuteScalarAsync(conn,
                    $"SELECT COUNT(1) FROM dbo.{def.Table}") ?? 0;
            }
            if (count > 0) continue;
            await SaveCollectionAsync(key, json);
        }
    }

    /* ---- Collections (per-entity table storage) ---------------------------- */

    /// <summary>Lightweight change token for every collection: row count plus
    /// the newest updated_at per table, fetched in ONE round-trip and hashed.
    /// Used as an ETag so a page navigation can be answered with 304 Not
    /// Modified instead of shipping the whole payload again.</summary>
    public async Task<string> GetCollectionsVersionAsync()
    {
        var sql = new StringBuilder();
        foreach (var def in TableDefs)
        {
            if (sql.Length > 0) sql.Append("\nUNION ALL\n");
            sql.Append("SELECT N'").Append(def.Key).Append("' AS k, COUNT_BIG(*) AS c,")
               .Append(" DATEDIFF_BIG(MICROSECOND, '1970-01-01', COALESCE(MAX(updated_at), '1970-01-01')) AS t")
               .Append(" FROM dbo.").Append(def.Table);
        }
        sql.Append("\nORDER BY k;");

        await using var conn = new SqlConnection(GetDbConnectionString());
        await conn.OpenAsync();
        var cmd = new SqlCommand(sql.ToString(), conn) { CommandTimeout = 60 };
        var version = new StringBuilder();
        await using (var reader = await cmd.ExecuteReaderAsync())
        {
            while (await reader.ReadAsync())
            {
                version.Append(reader.GetString(0))
                       .Append(':').Append(reader.GetInt64(1))
                       .Append(':').Append(reader.GetInt64(2))
                       .Append('\n');
            }
        }

        var bytes = SHA256.HashData(Encoding.UTF8.GetBytes(version.ToString()));
        return Convert.ToHexString(bytes, 0, 16).ToLowerInvariant();
    }

    /// <summary>Returns every collection in ONE database round-trip. Used by
    /// the startup bulk endpoint so the portal does not pay ~28 separate
    /// connection/login/query costs on every page load.</summary>
    public async Task<Dictionary<string, string>> GetAllCollectionsAsync()
    {
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var jsonByKey = new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
        var docs = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        var sql = new StringBuilder();
        foreach (var def in TableDefs)
        {
            if (sql.Length > 0) sql.Append("\nUNION ALL\n");
            if (def.IsDocument)
            {
                sql.Append("SELECT N'").Append(def.Key).Append("' AS collection_key, data_json, CAST(0 AS BIGINT) AS row_id")
                   .Append(" FROM dbo.").Append(def.Table)
                   .Append(" WHERE record_key = N'").Append(def.FixedKey).Append("'");
            }
            else
            {
                sql.Append("SELECT N'").Append(def.Key).Append("' AS collection_key, data_json, row_id")
                   .Append(" FROM dbo.").Append(def.Table);
            }
        }
        sql.Append("\nORDER BY collection_key, row_id;");

        await using var conn = new SqlConnection(GetDbConnectionString());
        await conn.OpenAsync();
        var cmd = new SqlCommand(sql.ToString(), conn) { CommandTimeout = 120 };
        await using var reader = await cmd.ExecuteReaderAsync();
        while (await reader.ReadAsync())
        {
            if (await reader.IsDBNullAsync(1)) continue;
            var key = reader.GetString(0);
            var json = reader.GetString(1);
            var def = GetTableDef(key);
            if (def is not null && def.IsDocument) docs[key] = json;
            else
            {
                if (!jsonByKey.TryGetValue(key, out var list))
                {
                    list = new List<string>();
                    jsonByKey[key] = list;
                }
                list.Add(json);
            }
        }

        foreach (var def in TableDefs)
        {
            if (def.IsDocument)
            {
                if (docs.TryGetValue(def.Key, out var doc)) result[def.Key] = doc;
            }
            else if (jsonByKey.TryGetValue(def.Key, out var rows))
            {
                result[def.Key] = rows.Count == 0 ? "[]" : "[" + string.Join(",", rows) + "]";
            }
            else
            {
                result[def.Key] = "[]";
            }
        }
        return result;
    }

    /// <summary>Returns the stored collection as JSON. Array collections are
    /// reconstructed from the data_json column in row_id order.</summary>
    public async Task<string?> GetCollectionAsync(string key)
    {
        var def = GetTableDef(key);
        if (def is null) return null;

        await using var conn = new SqlConnection(GetDbConnectionString());
        await conn.OpenAsync();

        if (def.IsDocument)
        {
            var result = await ExecuteScalarAsync(conn,
                $"SELECT data_json FROM dbo.{def.Table} WHERE record_key = @k",
                ("@k", def.FixedKey!));
            return result as string;
        }

        var jsons = new List<string>();
        var cmd = new SqlCommand($"SELECT data_json FROM dbo.{def.Table} ORDER BY row_id", conn);
        await using var reader = await cmd.ExecuteReaderAsync();
        while (await reader.ReadAsync()) jsons.Add(reader.GetString(0));

        if (jsons.Count == 0) return "[]";
        return "[" + string.Join(",", jsons) + "]";
    }

    /// <summary>Replaces a collection wholesale. Array collections are stored
    /// one row per record (row_id preserves display order); document collections
    /// are a single row keyed by the fixed collection key.</summary>
    public async Task SaveCollectionAsync(string key, string dataJson)
    {
        var def = GetTableDef(key);
        if (def is null) return;

        await using var conn = new SqlConnection(GetDbConnectionString());
        await conn.OpenAsync();
        await using var tx = conn.BeginTransaction();

        if (def.IsDocument)
        {
            await ExecuteAsync(conn, $"DELETE FROM dbo.{def.Table} WHERE record_key = @k",
                ("@k", def.FixedKey!), tx);
            using var doc = JsonDocument.Parse(dataJson);
            if (doc.RootElement.ValueKind == JsonValueKind.Object)
                await InsertRowAsync(conn, tx, def, def.FixedKey!, doc.RootElement);
        }
        else
        {
            await ExecuteAsync(conn, $"DELETE FROM dbo.{def.Table}", tx);
            using var doc = JsonDocument.Parse(dataJson);
            if (doc.RootElement.ValueKind == JsonValueKind.Array)
            {
                var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (var rec in doc.RootElement.EnumerateArray())
                {
                    if (rec.ValueKind != JsonValueKind.Object) continue;
                    var recordKey = ResolveRecordKey(rec, def);
                    /* Detect duplicate natural keys BEFORE inserting so the whole
                       transaction is not lost to a PK violation (500). Report the
                       offending key so the frontend can tell the user what to fix. */
                    if (!string.IsNullOrEmpty(def.KeyField) && !seen.Add(recordKey))
                        throw new CollectionSaveException(key, def.KeyField!, recordKey);
                    await InsertRowAsync(conn, tx, def, recordKey, rec);
                }
            }
        }

        await tx.CommitAsync();
    }

    private static string ResolveRecordKey(JsonElement rec, TableDef def)
    {
        if (!string.IsNullOrEmpty(def.KeyField) &&
            rec.TryGetProperty(def.KeyField!, out var prop) &&
            prop.ValueKind == JsonValueKind.String)
        {
            var v = prop.GetString();
            if (!string.IsNullOrWhiteSpace(v)) return v!;
        }
        // No natural key (log entries) or missing key - generate a unique one.
        return Guid.NewGuid().ToString("N");
    }

    private static async Task InsertRowAsync(SqlConnection conn, SqlTransaction tx, TableDef def, string recordKey, JsonElement rec)
    {
        var cols = new List<string> { "record_key" };
        var pars = new List<string> { "@rk" };
        var cmd = new SqlCommand { Connection = conn, Transaction = tx };
        cmd.Parameters.AddWithValue("@rk", recordKey);

        foreach (var col in def.Columns)
        {
            object? val;
            if (col.Compute != null)
            {
                val = col.Compute(rec);
            }
            else if (string.IsNullOrEmpty(col.Json))
            {
                val = null;
            }
            else if (!rec.TryGetProperty(col.Json!, out var prop) ||
                     prop.ValueKind == JsonValueKind.Null ||
                     prop.ValueKind == JsonValueKind.Undefined)
            {
                val = null;
            }
            else if (col.Type == "int")
            {
                val = prop.ValueKind == JsonValueKind.Number ? prop.GetInt32() : null;
            }
            else if (col.Type == "bit")
            {
                val = prop.ValueKind == JsonValueKind.True || prop.ValueKind == JsonValueKind.String && prop.GetString() == "true";
            }
            else
            {
                val = prop.ValueKind == JsonValueKind.String ? prop.GetString()
                    : prop.ValueKind == JsonValueKind.Number ? prop.GetRawText()
                    : prop.ValueKind == JsonValueKind.True || prop.ValueKind == JsonValueKind.False ? prop.GetBoolean().ToString()
                    : null;
            }

            var pname = "@c" + cols.Count;
            cols.Add(col.Sql);
            pars.Add(pname);
            cmd.Parameters.AddWithValue(pname, val ?? (object)DBNull.Value);
        }

        cols.Add("data_json");
        pars.Add("@dj");
        cmd.Parameters.AddWithValue("@dj", rec.GetRawText());

        cmd.CommandText = $"INSERT INTO dbo.{def.Table} ({string.Join(", ", cols)}) VALUES ({string.Join(", ", pars)});";
        await cmd.ExecuteNonQueryAsync();
    }

    /* ---- Users / login --------------------------------------------------- */

    public async Task<AmsUser?> FindUserAsync(string username)
    {
        await using var conn = new SqlConnection(GetDbConnectionString());
        await conn.OpenAsync();
        var cmd = new SqlCommand(@"
            SELECT username, password_hash, password_salt, role, linked_employee, email, remarks, active,
                   display_name, contact_no, address, dob, gender, site, token_version
            FROM dbo.ams_users WHERE username = @u;", conn);
        cmd.Parameters.AddWithValue("@u", username);
        await using var reader = await cmd.ExecuteReaderAsync();
        if (!await reader.ReadAsync()) return null;
        return new AmsUser
        {
            Username = reader.GetString(0),
            PasswordHash = reader.GetString(1),
            PasswordSalt = reader.GetString(2),
            Role = reader.GetString(3),
            LinkedEmployee = reader.IsDBNull(4) ? null : reader.GetString(4),
            Email = reader.IsDBNull(5) ? null : reader.GetString(5),
            Remarks = reader.IsDBNull(6) ? null : reader.GetString(6),
            Active = reader.GetBoolean(7),
            DisplayName = reader.IsDBNull(8) ? null : reader.GetString(8),
            ContactNo = reader.IsDBNull(9) ? null : reader.GetString(9),
            Address = reader.IsDBNull(10) ? null : reader.GetString(10),
            Dob = reader.IsDBNull(11) ? null : reader.GetString(11),
            Gender = reader.IsDBNull(12) ? null : reader.GetString(12),
            Site = reader.IsDBNull(13) ? null : reader.GetString(13),
            TokenVersion = reader.GetInt32(14),
        };
    }

    public bool VerifyPassword(AmsUser user, string password)
    {
        if (string.IsNullOrEmpty(password)) return false;
        return HashUtils.VerifyPassword(password, user.PasswordSalt, user.PasswordHash);
    }

    /* ---- User management (User Master page syncs login accounts to this table) */

    public async Task<List<AmsUser>> ListUsersAsync()
    {
        var users = new List<AmsUser>();
        await using var conn = new SqlConnection(GetDbConnectionString());
        await conn.OpenAsync();
        var cmd = new SqlCommand(@"
            SELECT username, password_hash, password_salt, role, linked_employee, email, remarks, active,
                   display_name, contact_no, address, dob, gender, site, token_version
            FROM dbo.ams_users ORDER BY username;", conn);
        await using var reader = await cmd.ExecuteReaderAsync();
        while (await reader.ReadAsync())
        {
            users.Add(new AmsUser
            {
                Username = reader.GetString(0),
                PasswordHash = reader.GetString(1),
                PasswordSalt = reader.GetString(2),
                Role = reader.GetString(3),
                LinkedEmployee = reader.IsDBNull(4) ? null : reader.GetString(4),
                Email = reader.IsDBNull(5) ? null : reader.GetString(5),
                Remarks = reader.IsDBNull(6) ? null : reader.GetString(6),
                Active = reader.GetBoolean(7),
                DisplayName = reader.IsDBNull(8) ? null : reader.GetString(8),
                ContactNo = reader.IsDBNull(9) ? null : reader.GetString(9),
                Address = reader.IsDBNull(10) ? null : reader.GetString(10),
                Dob = reader.IsDBNull(11) ? null : reader.GetString(11),
                Gender = reader.IsDBNull(12) ? null : reader.GetString(12),
                Site = reader.IsDBNull(13) ? null : reader.GetString(13),
                TokenVersion = reader.GetInt32(14),
            });
        }
        return users;
    }

    public async Task CreateUserAsync(string username, string password, string role,
        string? linkedEmployee, string? email, string? remarks, bool active, string? site)
    {
        await using var conn = new SqlConnection(GetDbConnectionString());
        await conn.OpenAsync();
        var salt = HashUtils.NewSalt();
        var hash = HashUtils.HashPassword(password, salt);
        var cmd = new SqlCommand(@"
            INSERT INTO dbo.ams_users (username, password_hash, password_salt, role, linked_employee, email, remarks, active, display_name, site)
            VALUES (@u, @h, @s, @r, @le, @e, @m, @a, @le, @site);", conn);
        cmd.Parameters.AddWithValue("@u", username);
        cmd.Parameters.AddWithValue("@h", hash);
        cmd.Parameters.AddWithValue("@s", salt);
        cmd.Parameters.Add("@r", SqlDbType.NVarChar, 50).Value = role;
        cmd.Parameters.AddWithValue("@le", (object?)linkedEmployee ?? DBNull.Value);
        cmd.Parameters.AddWithValue("@e", (object?)email ?? DBNull.Value);
        cmd.Parameters.AddWithValue("@m", (object?)remarks ?? DBNull.Value);
        cmd.Parameters.AddWithValue("@a", active);
        cmd.Parameters.AddWithValue("@site", (object?)site ?? DBNull.Value);
        await cmd.ExecuteNonQueryAsync();
    }

    public async Task UpdateUserAsync(string username, string? newPassword, string? role,
        string? linkedEmployee, string? email, string? remarks, bool? active,
        string? displayName, string? contactNo, string? address, string? dob, string? gender,
        string? site = null)
    {
        await using var conn = new SqlConnection(GetDbConnectionString());
        await conn.OpenAsync();

        var sql = new List<string>();
        var cmd = new SqlCommand { Connection = conn };

        /* Never use ISNULL(@p, col) with an untyped null parameter. AddWithValue
           infers NVARCHAR(1) for C# null, so ISNULL(@r, role) truncated
           "Supreme Root" / "Super Root" / "Standard User" to "S". Omit the
           column when the caller did not send a value. */
        if (!string.IsNullOrWhiteSpace(role))
        {
            sql.Add("role = @r");
            cmd.Parameters.Add("@r", SqlDbType.NVarChar, 50).Value = role;
        }
        if (linkedEmployee is not null)
        {
            sql.Add("linked_employee = @le");
            cmd.Parameters.Add("@le", SqlDbType.NVarChar, 100).Value = linkedEmployee;
        }
        sql.Add("email = @e");
        cmd.Parameters.Add("@e", SqlDbType.NVarChar, 200).Value = (object?)email ?? DBNull.Value;
        sql.Add("remarks = @m");
        cmd.Parameters.Add("@m", SqlDbType.NVarChar, 500).Value = (object?)remarks ?? DBNull.Value;
        if (active is not null)
        {
            sql.Add("active = @a");
            cmd.Parameters.Add("@a", SqlDbType.Bit).Value = active.Value;
        }
        sql.Add("display_name = @dn");
        cmd.Parameters.Add("@dn", SqlDbType.NVarChar, 200).Value = (object?)displayName ?? DBNull.Value;
        sql.Add("contact_no = @c");
        cmd.Parameters.Add("@c", SqlDbType.NVarChar, 50).Value = (object?)contactNo ?? DBNull.Value;
        sql.Add("address = @ad");
        cmd.Parameters.Add("@ad", SqlDbType.NVarChar, 500).Value = (object?)address ?? DBNull.Value;
        sql.Add("dob = @d");
        cmd.Parameters.Add("@d", SqlDbType.NVarChar, 20).Value = (object?)dob ?? DBNull.Value;
        sql.Add("gender = @g");
        cmd.Parameters.Add("@g", SqlDbType.NVarChar, 20).Value = (object?)gender ?? DBNull.Value;
        if (site is not null)
        {
            sql.Add("site = @site");
            cmd.Parameters.Add("@site", SqlDbType.NVarChar, 200).Value = (object)site;
        }

        if (!string.IsNullOrWhiteSpace(newPassword))
        {
            var salt = HashUtils.NewSalt();
            var hash = HashUtils.HashPassword(newPassword, salt);
            sql.Add("password_hash = @h");
            sql.Add("password_salt = @s");
            sql.Add("token_version = ISNULL(token_version, 0) + 1");
            cmd.Parameters.Add("@h", SqlDbType.NVarChar, 256).Value = hash;
            cmd.Parameters.Add("@s", SqlDbType.NVarChar, 64).Value = salt;
        }

        cmd.Parameters.Add("@u", SqlDbType.NVarChar, 100).Value = username;
        cmd.CommandText = $"UPDATE dbo.ams_users SET {string.Join(", ", sql)} WHERE username = @u;";
        await cmd.ExecuteNonQueryAsync();
    }

    public async Task DeleteUserAsync(string username)
    {
        await using var conn = new SqlConnection(GetDbConnectionString());
        await conn.OpenAsync();
        var cmd = new SqlCommand("DELETE FROM dbo.ams_users WHERE username = @u;", conn);
        cmd.Parameters.AddWithValue("@u", username);
        await cmd.ExecuteNonQueryAsync();
    }

    /// <summary>Invalidate every existing token for the account.</summary>
    public async Task RevokeTokensAsync(string username)
    {
        await using var conn = new SqlConnection(GetDbConnectionString());
        await conn.OpenAsync();
        var cmd = new SqlCommand(
            "UPDATE dbo.ams_users SET token_version = ISNULL(token_version, 0) + 1 WHERE username = @u;",
            conn);
        cmd.Parameters.AddWithValue("@u", username);
        await cmd.ExecuteNonQueryAsync();
    }

    /// <summary>
    /// Best-effort audit write. Never throws: a logging failure must not block
    /// the operation being audited, and no secret is ever stored here.
    /// </summary>
    public async Task LogSecurityEventAsync(string eventType, string? username,
        string? actor, string? detail, string? ip)
    {
        try
        {
            await using var conn = new SqlConnection(GetDbConnectionString());
            await conn.OpenAsync();
            var cmd = new SqlCommand(@"
                INSERT INTO dbo.ams_security_log (event_type, username, actor, detail, ip_address)
                VALUES (@t, @u, @a, @d, @ip);", conn);
            cmd.Parameters.Add("@t", SqlDbType.NVarChar, 50).Value = eventType;
            cmd.Parameters.Add("@u", SqlDbType.NVarChar, 100).Value = (object?)username ?? DBNull.Value;
            cmd.Parameters.Add("@a", SqlDbType.NVarChar, 100).Value = (object?)actor ?? DBNull.Value;
            cmd.Parameters.Add("@d", SqlDbType.NVarChar, 500).Value = (object?)detail ?? DBNull.Value;
            cmd.Parameters.Add("@ip", SqlDbType.NVarChar, 64).Value = (object?)ip ?? DBNull.Value;
            await cmd.ExecuteNonQueryAsync();
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("security log write failed: " + ex.Message);
        }
    }

    public static string EnsureBackupFolder(string projectRoot)
    {
        var destFolder = Path.GetFullPath(Path.Combine(projectRoot, "SQL-DB-Backup"));
        Directory.CreateDirectory(destFolder);
        return destFolder;
    }

    public async Task<object> BackupDatabaseAsync(string projectRoot)
    {
        var destFolder = EnsureBackupFolder(projectRoot);
        var stamp = DateTime.Now.ToString("yyyyMMdd-HHmmss");
        var fileName = "AMS-v4-0-" + stamp + ".bak";
        var destPath = Path.Combine(destFolder, fileName);

        await using var conn = new SqlConnection(GetMasterConnectionString());
        await conn.OpenAsync();

        /* SQL Server writes the .bak straight into SQL-DB-Backup. Its service
           account has no write access to the project folder by default, so grant
           it for the duration of the backup and revoke it in finally. This
           avoids reading SQL Server's Program Files Backup folder, which the API
           process cannot access. */
        var serviceAccount = await TryGetSqlServiceAccountAsync(conn);
        var granted = false;
        var compressed = true;
        try
        {
            if (!string.IsNullOrWhiteSpace(serviceAccount))
            {
                GrantFolderAccess(destFolder, serviceAccount!);
                granted = true;
            }

            var sqlEsc = destPath.Replace("'", "''");
            var backupSql = "BACKUP DATABASE [" + _dbName + "] TO DISK = N'" + sqlEsc
                + "' WITH COPY_ONLY, COMPRESSION, INIT;";
            try
            {
                await using var cmd = new SqlCommand(backupSql, conn);
                cmd.CommandTimeout = 600;
                await cmd.ExecuteNonQueryAsync();
            }
            catch (SqlException)
            {
                compressed = false;
                backupSql = "BACKUP DATABASE [" + _dbName + "] TO DISK = N'" + sqlEsc
                    + "' WITH COPY_ONLY, INIT;";
                await using var cmd = new SqlCommand(backupSql, conn);
                cmd.CommandTimeout = 600;
                await cmd.ExecuteNonQueryAsync();
            }
        }
        finally
        {
            if (granted)
            {
                try { RevokeFolderAccess(destFolder, serviceAccount!); }
                catch { /* best effort - never mask the backup result */ }
            }
        }

        var note = compressed ? "" : "SQL Server does not support compressed backups on this edition; the file is uncompressed.";
        long bytes = 0;
        if (System.IO.File.Exists(destPath)) bytes = new FileInfo(destPath).Length;
        return new
        {
            ok = true,
            fileName,
            folder = "SQL-DB-Backup",
            path = destPath,
            sqlPath = destPath,
            bytes,
            compressed,
            note,
        };
    }

    private static async Task<string?> TryGetSqlServiceAccountAsync(SqlConnection conn)
    {
        /* Prefer the real service account (handles domain accounts). Falls back to
           the well-known per-instance virtual account when VIEW SERVER STATE is
           not granted to the API's login. */
        try
        {
            await using var cmd = new SqlCommand(
                "SELECT TOP 1 service_account FROM sys.dm_server_services WHERE servicename LIKE 'SQL Server (%';",
                conn);
            var account = await cmd.ExecuteScalarAsync() as string;
            if (!string.IsNullOrWhiteSpace(account)) return account;
        }
        catch
        {
            /* fall through to the derived virtual account */
        }

        try
        {
            await using var cmd = new SqlCommand(
                "SELECT CAST(SERVERPROPERTY('InstanceName') AS NVARCHAR(256));", conn);
            var instance = await cmd.ExecuteScalarAsync() as string;
            return string.IsNullOrWhiteSpace(instance)
                ? @"NT SERVICE\MSSQLSERVER"
                : @"NT SERVICE\MSSQL$" + instance;
        }
        catch
        {
            return null;
        }
    }

    private static void GrantFolderAccess(string folder, string account) =>
        RunIcacls(folder, "/grant", account + ":(OI)(CI)M",
            "Could not grant the SQL Server service account write access to SQL-DB-Backup.");

    private static void RevokeFolderAccess(string folder, string account) =>
        RunIcacls(folder, "/remove", account,
            "Could not revoke the SQL Server service account access to SQL-DB-Backup.");

    private static void RunIcacls(string folder, string verb, string account, string error)
    {
        var psi = new ProcessStartInfo("icacls")
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        psi.ArgumentList.Add(folder);
        psi.ArgumentList.Add(verb);
        psi.ArgumentList.Add(account);
        using var proc = Process.Start(psi)
            ?? throw new InvalidOperationException(error);
        var stdout = proc.StandardOutput.ReadToEndAsync();
        var stderr = proc.StandardError.ReadToEndAsync();
        proc.WaitForExit();
        Task.WaitAll(stdout, stderr);
        if (proc.ExitCode != 0)
            throw new InvalidOperationException(error + " " + stderr.Result.Trim());
    }

    /* ---- Helpers ---------------------------------------------------------- */

    private static async Task ExecuteAsync(SqlConnection conn, string sql)
    {
        await using var cmd = new SqlCommand(sql, conn);
        await cmd.ExecuteNonQueryAsync();
    }

    private static async Task ExecuteAsync(SqlConnection conn, string sql, SqlTransaction tx)
    {
        await using var cmd = new SqlCommand(sql, conn, tx);
        await cmd.ExecuteNonQueryAsync();
    }

    private static async Task ExecuteAsync(SqlConnection conn, string sql, (string, object?) param, SqlTransaction tx)
    {
        await using var cmd = new SqlCommand(sql, conn, tx);
        cmd.Parameters.AddWithValue(param.Item1, param.Item2 ?? DBNull.Value);
        await cmd.ExecuteNonQueryAsync();
    }

    private static async Task<object?> ExecuteScalarAsync(SqlConnection conn, string sql, params (string, object)[] parameters)
    {
        await using var cmd = new SqlCommand(sql, conn);
        foreach (var (name, value) in parameters) cmd.Parameters.AddWithValue(name, value);
        return await cmd.ExecuteScalarAsync();
    }
}

/// <summary>Raised when a wholesale collection save would violate the natural
/// key (record_key) uniqueness - i.e. two records in the array share the same
/// id / simId / amsId / name. Translated to a 409 by the controller so the
/// frontend shows a real explanation instead of "API error 500".</summary>
public class CollectionSaveException : Exception
{
    public CollectionSaveException(string collection, string keyField, string keyValue)
        : base($"Duplicate {keyField} '{keyValue}' in collection '{collection}'.") { }
}

public class AmsUser
{
    public string Username { get; set; } = "";    public string PasswordHash { get; set; } = "";
    public string PasswordSalt { get; set; } = "";
    public string Role { get; set; } = "";
    public string? LinkedEmployee { get; set; }
    public string? Email { get; set; }
    public string? Remarks { get; set; }
    public bool Active { get; set; }
    public string? DisplayName { get; set; }
    public string? ContactNo { get; set; }
    public string? Address { get; set; }
    public string? Dob { get; set; }
    public string? Gender { get; set; }
    public string? Site { get; set; }
    public int TokenVersion { get; set; }
}

/// <summary>
/// Password hashing shared by both backends. New hashes are Argon2id encoded
/// as a PHC string; legacy PBKDF2-SHA256 (100k, 32-byte) rows still verify so
/// existing ams_users passwords keep working.
/// </summary>
public static class HashUtils
{
    /// <summary>Argon2id parameters (RFC 9106): 64 MiB, 3 passes, 2 lanes.</summary>
    public const int Argon2MemoryKib = 65536;
    public const int Argon2Iterations = 3;
    public const int Argon2Parallelism = 2;
    private const int Argon2HashBytes = 32;
    private const int SaltBytes = 16;
    private const int Pbkdf2Iterations = 100_000;
    private const int Pbkdf2DigestBytes = 32;
    private const string Argon2Prefix = "$argon2id$";

    public static string NewSalt() => Convert.ToHexString(RandomNumberGenerator.GetBytes(SaltBytes));

    public static string HashPassword(string password, string saltHex)
    {
        var salt = Convert.FromHexString(saltHex);
        var digest = DeriveArgon2id(password, salt, Argon2MemoryKib, Argon2Iterations, Argon2Parallelism, Argon2HashBytes);
        var parameters = $"m={Argon2MemoryKib},t={Argon2Iterations},p={Argon2Parallelism}";
        return $"{Argon2Prefix}v=19${parameters}${ToBase64(salt)}${ToBase64(digest)}";
    }

    public static bool VerifyPassword(string password, string saltHex, string storedHash)
    {
        if (string.IsNullOrEmpty(password) || string.IsNullOrEmpty(storedHash))
            return false;

        if (storedHash.StartsWith(Argon2Prefix, StringComparison.Ordinal))
            return VerifyArgon2id(password, storedHash);

        // Legacy PBKDF2-SHA256 rows written before Argon2id was introduced.
        try
        {
            var legacy = Convert.ToHexString(Rfc2898DeriveBytes.Pbkdf2(
                password, Convert.FromHexString(saltHex), Pbkdf2Iterations,
                HashAlgorithmName.SHA256, Pbkdf2DigestBytes));
            return CryptographicOperations.FixedTimeEquals(
                Encoding.UTF8.GetBytes(legacy), Encoding.UTF8.GetBytes(storedHash));
        }
        catch (FormatException)
        {
            return false;
        }
    }

    /// <summary>A usable hash is either an Argon2id PHC string or legacy hex.
    /// The AMS-v4-0.sql seed placeholders use angle-bracket markers such as
    /// <c>&lt;hash-set-by-api&gt;</c>.</summary>
    public static bool LooksLikeRealSecret(string? value)
    {
        if (string.IsNullOrWhiteSpace(value) || value.StartsWith("<", StringComparison.Ordinal))
            return false;
        if (value.StartsWith(Argon2Prefix, StringComparison.Ordinal))
            return true;
        try
        {
            Convert.FromHexString(value);
            return true;
        }
        catch (FormatException)
        {
            return false;
        }
    }

    private static byte[] DeriveArgon2id(string password, byte[] salt,
        int memoryKib, int iterations, int parallelism, int hashBytes)
    {
        using var argon2 = new Argon2id(Encoding.UTF8.GetBytes(password))
        {
            Salt = salt,
            MemorySize = memoryKib,
            Iterations = iterations,
            DegreeOfParallelism = parallelism,
        };
        return argon2.GetBytes(hashBytes);
    }

    private static bool VerifyArgon2id(string password, string storedHash)
    {
        // $argon2id$v=19$m=65536,t=3,p=2$<salt>$<digest>
        var parts = storedHash.Split('$');
        if (parts.Length != 6 || parts[0].Length != 0 || parts[1] != "argon2id" || parts[2] != "v=19")
            return false;

        var parameters = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var pair in parts[3].Split(','))
        {
            var kv = pair.Split('=', 2);
            if (kv.Length != 2 || !int.TryParse(kv[1], out var parsed) || parsed <= 0)
                return false;
            parameters[kv[0]] = parsed;
        }
        if (!parameters.TryGetValue("m", out var memoryKib)
            || !parameters.TryGetValue("t", out var iterations)
            || !parameters.TryGetValue("p", out var parallelism))
            return false;

        try
        {
            var salt = FromBase64(parts[4]);
            var expected = FromBase64(parts[5]);
            if (salt.Length < 8 || expected.Length == 0) return false;
            var actual = DeriveArgon2id(password, salt, memoryKib, iterations, parallelism, expected.Length);
            return CryptographicOperations.FixedTimeEquals(actual, expected);
        }
        catch (Exception ex) when (ex is FormatException or ArgumentException)
        {
            return false;
        }
    }

    private static string ToBase64(byte[] value) => Convert.ToBase64String(value).TrimEnd('=');

    private static byte[] FromBase64(string value)
    {
        var padded = value.PadRight(value.Length + (4 - value.Length % 4) % 4, '=');
        return Convert.FromBase64String(padded);
    }
}
