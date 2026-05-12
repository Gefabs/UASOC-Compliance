'use strict';

/**
 * Idempotent seed pipeline. Each seed step checks for existing data and
 * is safe to run on every startup. The seed functions only run AFTER
 * `db.initDb()` has created all tables (see server.js and scripts/init.js).
 *
 * Order (per project spec):
 *   1. create tables          (handled by db.initDb in caller)
 *   2. seed lookup lists      (roles + document statuses)
 *   3. seed registers         (Master, SOP, Revision, Distribution, Forms)
 *   4. seed compliance data   (personnel, fleet, audits)
 *   5. seed default users     (admin)
 */

const bcrypt = require('bcrypt');
const db = require('./db');

async function seedLookupLists() {
  const roles = [
    'Admin',
    'Accountable Manager',
    'Quality Manager',
    'Operations Manager',
    'Safety Manager',
    'Security Manager',
    'Read Only',
  ];
  for (const name of roles) {
    await db.run('INSERT OR IGNORE INTO roles (name) VALUES (?)', [name]);
  }

  const lookups = [
    ['document_status', 'Draft', 'Draft', 10],
    ['document_status', 'Active', 'Active', 20],
    ['document_status', 'Archived', 'Archived', 30],
    ['document_status', 'Reference', 'Reference', 40],
  ];
  for (const [list, code, label, order] of lookups) {
    await db.run(
      `INSERT OR IGNORE INTO lookup_lists (list_name, code, label, sort_order)
       VALUES (?, ?, ?, ?)`,
      [list, code, label, order]
    );
  }
}

async function seedRegisters() {
  const masterCount = await db.get('SELECT COUNT(*) AS c FROM master_register');
  if (masterCount.c > 0) return;

  await db.run(
    `INSERT INTO master_register
     (doc_no, title, document_type, status, issue_date, review_due_date, accountable_manager, notes)
     VALUES
     ('MR-001', 'Document Control Policy', 'Policy', 'Active', '2025-01-15', '2026-01-15', 'Accountable Manager', 'Master Register sample row'),
     ('MR-002', 'Management Review Procedure', 'Procedure', 'Draft', '2025-06-01', '2026-06-01', 'Accountable Manager', NULL)`
  );

  await db.run(
    `INSERT INTO sop_register
     (doc_no, sop_title, department, status, version, effective_date, review_due_date, notes)
     VALUES
     ('SOP-010', 'Controlled Document Format', 'Quality', 'Active', '2', '2025-03-01', '2026-03-01', 'SOP Register sample'),
     ('SOP-011', 'Internal Audit Process', 'Quality', 'Draft', '1', NULL, NULL, NULL)`
  );

  const admin = await db.get(`SELECT id FROM users WHERE username = 'admin'`);
  const approvedBy = admin ? admin.id : null;

  await db.run(
    `INSERT INTO revision_control
     (doc_no, revision_no, revision_date, change_summary, status, approved_by_user_id)
     VALUES
     ('MR-001', 'A', '2025-01-10', 'Initial approved release', 'Active', ?),
     ('SOP-010', '2', '2025-02-28', 'Updated definitions', 'Active', ?),
     ('SOP-011', '0', '2025-06-01', 'First draft', 'Draft', NULL)`,
    [approvedBy, approvedBy]
  );

  await db.run(
    `INSERT INTO distribution_register
     (doc_no, distributed_to, role_or_person, distribution_date, acknowledgment_required, notes)
     VALUES
     ('MR-001', 'Quality Manager', 'Role', '2025-01-16', 1, 'Distribution Register sample'),
     ('SOP-010', 'Operations', 'Department', '2025-03-02', 0, NULL)`
  );

  await db.run(
    `INSERT INTO forms_appendices
     (doc_no, item_type, reference, title, status, notes)
     VALUES
     ('MR-001', 'Appendix', 'A', 'Definitions', 'Active', 'Forms & Appendices sample'),
     ('SOP-010', 'Form', 'F-01', 'Document Cover Sheet', 'Active', NULL)`
  );
}

async function seedComplianceData() {
  const personnelRow = await db.get('SELECT COUNT(*) AS c FROM personnel');
  if (personnelRow && personnelRow.c === 0) {
    await db.run(
      `INSERT INTO personnel
       (full_name, role, employee_id, license_type, license_number,
        license_expiry_date, medical_expiry_date, competency_status, status, retention_until)
       VALUES
       ('Jane Pilot', 'Pilot', 'EMP-001', 'RPL', 'RPL-12345', '2027-01-31', '2027-01-31', 'Active', 'Active', NULL),
       ('John Observer', 'Observer', 'EMP-002', NULL, NULL, NULL, NULL, 'Active', 'Active', NULL),
       ('Tech Tilly', 'Technician', 'EMP-003', NULL, NULL, NULL, NULL, 'Active', 'Active', NULL),
       ('Mark Manager', 'Manager', 'EMP-004', NULL, NULL, NULL, NULL, 'Active', 'Active', NULL),
       ('Past P. Pilot', 'Pilot', 'EMP-005', 'RPL', 'RPL-00999', '2024-01-01', '2024-01-01', 'Expired', 'Inactive', date('now', '+5 years'))`
    );
  }

  const fleetRow = await db.get('SELECT COUNT(*) AS c FROM rpas_aircraft');
  if (fleetRow && fleetRow.c === 0) {
    await db.run(
      `INSERT INTO rpas_aircraft
       (registration_number, serial_number, make_model, category, status,
        total_flight_hours, last_service_date, next_service_due, retention_until)
       VALUES
       ('ZS-RPA001', 'SN-A001', 'DJI Matrice 350', 'Multirotor', 'Active', 0, '2025-12-01', '2026-12-01', NULL),
       ('ZS-RPA002', 'SN-A002', 'WingtraOne Gen II', 'Fixed wing', 'Suspended', 0, '2025-09-15', '2026-03-15', date('now', '+5 years'))`
    );
  }

  const auditsRow = await db.get('SELECT COUNT(*) AS c FROM audits');
  if (auditsRow && auditsRow.c === 0) {
    await db.run(
      `INSERT INTO audits
       (audit_type, audit_date, auditor, scope, findings_summary, status, related_doc_no)
       VALUES
       ('Internal', '2026-01-15', 'Quality Manager', 'Annual document control review', 'No major findings.', 'Closed', 'MR-001'),
       ('SACAA', '2026-03-10', 'SACAA Inspector', 'Part 101 surveillance', 'Pending corrective actions.', 'Open', NULL)`
    );
  }
}

async function seedDefaultUsers() {
  const role = await db.get(`SELECT id FROM roles WHERE name = 'Admin'`);
  if (!role) throw new Error('Admin role missing; lookup seed must run first.');

  const password = String(
    process.env.DEFAULT_ADMIN_PASSWORD || 'admin123'
  ).trim();
  const hash = await bcrypt.hash(password, 12);

  const existing = await db.get(
    `SELECT id FROM users WHERE username = 'admin' LIMIT 1`
  );
  if (existing) {
    // Always reset admin password + role so DEFAULT_ADMIN_PASSWORD in .env is authoritative.
    await db.run(
      `UPDATE users
       SET password_hash = ?, role_id = ?, is_active = 1, updated_at = datetime('now')
       WHERE id = ?`,
      [hash, role.id, existing.id]
    );
  } else {
    await db.run(
      `INSERT INTO users (username, password_hash, full_name, role_id, is_active)
       VALUES (?, ?, ?, ?, 1)`,
      ['admin', hash, 'System Administrator', role.id]
    );
  }
}

async function runSeedIfNeeded() {
  await seedLookupLists();
  await seedRegisters();
  await seedComplianceData();
  await seedDefaultUsers();
}

async function run() {
  await db.initDb();
  await runSeedIfNeeded();
  const admin = await db.get(`SELECT username FROM users WHERE username = 'admin'`);
  console.log('Seed complete.', admin ? `Admin user: ${admin.username}` : '');
  process.exit(0);
}

module.exports = { runSeedIfNeeded, run };

if (require.main === module) {
  run().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
