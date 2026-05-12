'use strict';

const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
require('dotenv').config();

const dataDir = path.join(__dirname, 'data');
const dbPath = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.join(dataDir, 'acss.db');

if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

let db;

function run(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function onRun(err) {
      if (err) reject(err);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}

function get(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
}

function all(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}

async function initSchema() {
  await run('PRAGMA foreign_keys = ON');
  await run('PRAGMA journal_mode = WAL');

  await run(`
    CREATE TABLE IF NOT EXISTS roles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      full_name TEXT,
      role_id INTEGER NOT NULL REFERENCES roles(id),
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS lookup_lists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      list_name TEXT NOT NULL,
      code TEXT NOT NULL,
      label TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      UNIQUE(list_name, code)
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS master_register (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_no TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      document_type TEXT,
      status TEXT NOT NULL DEFAULT 'Draft',
      issue_date TEXT,
      review_due_date TEXT,
      accountable_manager TEXT,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS sop_register (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_no TEXT NOT NULL UNIQUE,
      sop_title TEXT NOT NULL,
      department TEXT,
      status TEXT NOT NULL DEFAULT 'Draft',
      version TEXT,
      effective_date TEXT,
      review_due_date TEXT,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS revision_control (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_no TEXT NOT NULL,
      revision_no TEXT NOT NULL,
      revision_date TEXT,
      change_summary TEXT,
      status TEXT NOT NULL DEFAULT 'Draft',
      approved_by_user_id INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(doc_no, revision_no)
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS distribution_register (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_no TEXT NOT NULL,
      distributed_to TEXT NOT NULL,
      role_or_person TEXT,
      distribution_date TEXT,
      acknowledgment_required INTEGER NOT NULL DEFAULT 0,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS forms_appendices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_no TEXT NOT NULL,
      item_type TEXT NOT NULL,
      reference TEXT,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Draft',
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS document_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_no TEXT NOT NULL,
      version TEXT NOT NULL,
      original_filename TEXT NOT NULL,
      stored_path TEXT NOT NULL,
      file_size INTEGER,
      mime_type TEXT,
      status_at_upload TEXT,
      uploaded_by INTEGER REFERENCES users(id),
      approved_by INTEGER REFERENCES users(id),
      approved_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(doc_no, version)
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS personnel (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL,
      role TEXT NOT NULL,
      employee_id TEXT,
      id_number TEXT,
      license_type TEXT,
      license_number TEXT,
      license_expiry_date TEXT,
      medical_expiry_date TEXT,
      competency_status TEXT NOT NULL DEFAULT 'Active',
      training_records TEXT,
      documents_path TEXT,
      status TEXT NOT NULL DEFAULT 'Active',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS rpas_aircraft (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      registration_number TEXT NOT NULL UNIQUE,
      serial_number TEXT,
      make_model TEXT,
      category TEXT,
      status TEXT NOT NULL DEFAULT 'Active',
      total_flight_hours REAL NOT NULL DEFAULT 0,
      last_service_date TEXT,
      next_service_due TEXT,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS flight_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      flight_date TEXT NOT NULL,
      pilot_id INTEGER NOT NULL REFERENCES personnel(id),
      aircraft_id INTEGER NOT NULL REFERENCES rpas_aircraft(id),
      location TEXT,
      mission_description TEXT,
      weather_conditions TEXT,
      flight_duration REAL NOT NULL DEFAULT 0,
      outcome TEXT,
      incident_flag INTEGER NOT NULL DEFAULT 0,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS incidents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      report_date TEXT NOT NULL,
      reported_by TEXT,
      severity TEXT NOT NULL DEFAULT 'Minor',
      description TEXT,
      root_cause TEXT,
      corrective_action TEXT,
      responsible_person TEXT,
      due_date TEXT,
      status TEXT NOT NULL DEFAULT 'Open',
      closure_date TEXT,
      flight_log_id INTEGER REFERENCES flight_logs(id) ON DELETE SET NULL,
      personnel_id INTEGER REFERENCES personnel(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS audits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      audit_type TEXT NOT NULL,
      audit_date TEXT,
      auditor TEXT,
      scope TEXT,
      findings_summary TEXT,
      status TEXT NOT NULL DEFAULT 'Open',
      related_doc_no TEXT,
      closure_date TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  await run(`CREATE INDEX IF NOT EXISTS idx_personnel_status ON personnel(status)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_personnel_license ON personnel(license_expiry_date)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_fleet_status ON rpas_aircraft(status)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_flights_pilot ON flight_logs(pilot_id)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_flights_aircraft ON flight_logs(aircraft_id)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_flights_date ON flight_logs(flight_date)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents(status)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_incidents_flight ON incidents(flight_log_id)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_audits_status ON audits(status)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_audits_doc ON audits(related_doc_no)`);

  // Forward-compat: ensure approval columns exist for older databases created
  // before this upgrade. Ignore "duplicate column" failures.
  try {
    await run(`ALTER TABLE document_files ADD COLUMN approved_by INTEGER REFERENCES users(id)`);
  } catch (e) {
    /* already exists */
  }
  try {
    await run(`ALTER TABLE document_files ADD COLUMN approved_at TEXT`);
  } catch (e) {
    /* already exists */
  }

  try {
    await run(`ALTER TABLE personnel ADD COLUMN retention_until TEXT`);
  } catch (e) {
    /* already exists */
  }
  try {
    await run(`ALTER TABLE personnel ADD COLUMN status_reason TEXT`);
  } catch (e) {
    /* already exists */
  }

  /* Personnel compliance documents (RPC, Medical, SA ID).
     RPC and Medical use the existing license_expiry_date / medical_expiry_date
     columns as their canonical expiry; only the file metadata + issue date
     columns are added here. SA ID has no expiry. */
  for (const col of [
    'rpc_issue_date TEXT',
    'rpc_file_path TEXT',
    'rpc_original_filename TEXT',
    'rpc_uploaded_at TEXT',
    'medical_issue_date TEXT',
    'medical_file_path TEXT',
    'medical_original_filename TEXT',
    'medical_uploaded_at TEXT',
    'sa_id_file_path TEXT',
    'sa_id_original_filename TEXT',
    'sa_id_uploaded_at TEXT',
  ]) {
    try {
      await run(`ALTER TABLE personnel ADD COLUMN ${col}`);
    } catch (e) {
      /* already exists */
    }
  }

  try {
    await run(`ALTER TABLE rpas_aircraft ADD COLUMN retention_until TEXT`);
  } catch (e) {
    /* already exists */
  }

  /* Fleet lifecycle: legacy statuses → Active / Inactive / Suspended */
  await run(
    `UPDATE rpas_aircraft SET status = 'Suspended' WHERE status = 'Maintenance'`
  );
  await run(
    `UPDATE rpas_aircraft SET status = 'Inactive' WHERE status = 'Grounded'`
  );

  /* Personnel lifecycle: Active / Inactive / Grounded.
     Legacy 'Suspended' rows are migrated to 'Grounded' (aviation term).
     Fleet rows are unaffected. */
  await run(
    `UPDATE personnel SET status = 'Grounded' WHERE status = 'Suspended'`
  );

  await run(
    `UPDATE personnel SET retention_until = date('now', '+5 years')
     WHERE status IN ('Inactive', 'Grounded') AND (retention_until IS NULL OR retention_until = '')`
  );
  await run(
    `UPDATE rpas_aircraft SET retention_until = date('now', '+5 years')
     WHERE status IN ('Inactive', 'Suspended') AND (retention_until IS NULL OR retention_until = '')`
  );

  await run(`
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      occurred_at TEXT NOT NULL DEFAULT (datetime('now')),
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      username TEXT,
      action TEXT NOT NULL,
      entity TEXT NOT NULL,
      record_id TEXT,
      details TEXT
    )
  `);

  /* QMS document control (UAS QMS layer).
     One row per (document_id, version). At most one row per document_id
     can be in status 'Approved' — enforced by the partial unique index
     below as well as inside POST /qms/:id/approve. */
  await run(`
    CREATE TABLE IF NOT EXISTS qms_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      document_id TEXT NOT NULL,
      title TEXT NOT NULL,
      document_type TEXT NOT NULL,
      version TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Draft',
      owner TEXT,
      approver TEXT,
      effective_date TEXT,
      review_date TEXT,
      parent_document TEXT,
      department TEXT,
      legacy_tag INTEGER NOT NULL DEFAULT 0,
      file_path TEXT,
      original_filename TEXT,
      file_size INTEGER,
      mime_type TEXT,
      notes TEXT,
      uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      approved_at TEXT,
      submitted_at TEXT,
      obsoleted_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(document_id, version)
    )
  `);

  await run(`CREATE INDEX IF NOT EXISTS idx_qms_doc_id ON qms_documents(document_id)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_qms_status ON qms_documents(status)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_qms_type ON qms_documents(document_type)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_qms_department ON qms_documents(department)`);
  /* Hard guarantee: at most one Approved row per document_id. */
  await run(
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_qms_one_approved
       ON qms_documents(document_id) WHERE status = 'Approved'`
  );

  await run(
    `CREATE INDEX IF NOT EXISTS idx_auditlog_occurred ON audit_log(occurred_at DESC)`
  );
  await run(`CREATE INDEX IF NOT EXISTS idx_auditlog_entity ON audit_log(entity)`);
  await run(
    `CREATE INDEX IF NOT EXISTS idx_distribution_doc ON distribution_register(doc_no)`
  );
  await run(`CREATE INDEX IF NOT EXISTS idx_revision_doc ON revision_control(doc_no)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_files_doc ON document_files(doc_no)`);
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    db = new sqlite3.Database(dbPath, (err) => {
      if (err) reject(err);
      else resolve(db);
    });
  });
}

async function initDb() {
  await openDatabase();
  await initSchema();
}

function getDb() {
  if (!db) throw new Error('Database not initialized. Call initDb() first.');
  return db;
}

/**
 * @param {object} opts
 * @param {number|null} opts.userId
 * @param {string|null} opts.username
 * @param {string} opts.action
 * @param {string} opts.entity
 * @param {string|number|null} opts.recordId
 * @param {object|string|null} opts.details
 */
async function logAudit(opts) {
  const details =
    opts.details == null
      ? null
      : typeof opts.details === 'string'
        ? opts.details
        : JSON.stringify(opts.details);
  await run(
    `INSERT INTO audit_log (user_id, username, action, entity, record_id, details)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      opts.userId ?? null,
      opts.username ?? null,
      opts.action,
      opts.entity,
      opts.recordId != null ? String(opts.recordId) : null,
      details,
    ]
  );
}

/** Returns true if doc_no exists in Master Register or SOP Register */
async function docNoExists(docNo) {
  const row = await get(
    `SELECT 1 AS ok FROM master_register WHERE doc_no = ?
     UNION
     SELECT 1 AS ok FROM sop_register WHERE doc_no = ?
     LIMIT 1`,
    [docNo, docNo]
  );
  return Boolean(row);
}

/**
 * Doc No must be unique across Master Register and SOP Register (workbook rule).
 * @param {{ excludeMasterId?: number, excludeSopId?: number }} opts
 */
async function isDocNoUniqueGlobally(docNo, opts = {}) {
  const { excludeMasterId, excludeSopId } = opts;
  const masterSql = excludeMasterId
    ? 'SELECT id FROM master_register WHERE doc_no = ? AND id != ?'
    : 'SELECT id FROM master_register WHERE doc_no = ?';
  const masterParams = excludeMasterId ? [docNo, excludeMasterId] : [docNo];
  const sopSql = excludeSopId
    ? 'SELECT id FROM sop_register WHERE doc_no = ? AND id != ?'
    : 'SELECT id FROM sop_register WHERE doc_no = ?';
  const sopParams = excludeSopId ? [docNo, excludeSopId] : [docNo];
  const m = await get(masterSql, masterParams);
  const s = await get(sopSql, sopParams);
  return !m && !s;
}

module.exports = {
  dbPath,
  initDb,
  getDb,
  run,
  get,
  all,
  logAudit,
  docNoExists,
  isDocNoUniqueGlobally,
};
