'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { body, param, validationResult } = require('express-validator');
const db = require('../db');
const { requireAuth, requireNotReadOnly } = require('./auth');
const {
  licenseExpiryBucket,
  evaluatePersonnelCompliance,
} = require('../lib/compliance');
const { retentionUntilFiveYearsFromToday } = require('../lib/retention');
const { expiryStatus, PERSONNEL_DOC_KINDS } = require('../lib/expiry');

const router = express.Router();
router.use(requireAuth);

const ROLES = ['Pilot', 'Observer', 'Technician', 'Manager'];
const COMPETENCY = ['Active', 'Suspended', 'Expired'];
const STATUSES = ['Active', 'Inactive', 'Grounded'];
const STATUSES_REQUIRING_REASON = ['Inactive', 'Grounded'];
const PERSONNEL_WARN_DAYS = 45;

/* Personnel document uploads (RPC / Medical / SA ID).
   Files live under uploads/personnel/<id>/<kind>-<timestamp>-<filename>.
   Files are never overwritten; old files remain on disk for traceability. */
const personnelUploadRoot = path.resolve(
  process.env.PERSONNEL_UPLOAD_DIR ||
    path.join(__dirname, '..', 'uploads', 'personnel')
);
if (!fs.existsSync(personnelUploadRoot)) {
  fs.mkdirSync(personnelUploadRoot, { recursive: true });
}

function safeSegment(s) {
  const t = String(s || '').replace(/[/\\:*?"<>|]/g, '_').trim();
  return t || '_';
}

const personnelStorage = multer.diskStorage({
  destination(req, file, cb) {
    const dir = path.join(personnelUploadRoot, safeSegment(req.params.id));
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename(req, file, cb) {
    const kind = safeSegment(req.params.kind);
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const base = path.basename(file.originalname).replace(/[/\\]/g, '_');
    cb(null, `${kind}-${ts}-${base}`);
  },
});

const personnelUpload = multer({
  storage: personnelStorage,
  limits: { fileSize: 25 * 1024 * 1024 },
});

/** Build the three "document cards" passed to the detail view. */
function buildPersonnelDocs(row) {
  return Object.values(PERSONNEL_DOC_KINDS).map((cfg) => {
    const c = cfg.columns;
    const file = row[c.filePath]
      ? {
          path: row[c.filePath],
          name: row[c.filename],
          uploadedAt: row[c.uploadedAt],
        }
      : null;
    const issueDate = c.issueDate ? row[c.issueDate] || null : null;
    const expiryDate = c.expiryDate ? row[c.expiryDate] || null : null;
    return {
      key: cfg.key,
      label: cfg.label,
      tracksExpiry: cfg.tracksExpiry,
      file,
      issueDate,
      expiryDate,
      expiry: cfg.tracksExpiry ? expiryStatus(expiryDate, PERSONNEL_WARN_DAYS) : null,
    };
  });
}

/** Personnel-only retention: any non-Active status triggers the 5-year retention. */
function personnelRetentionFor(status) {
  return status === 'Active' ? null : retentionUntilFiveYearsFromToday();
}

/** Express-validator chain: status_reason is required when status is Inactive or Grounded. */
function reasonRequiredWhenNotActive() {
  return body('status_reason').custom((value, { req }) => {
    const status = req.body && req.body.status;
    const trimmed = value == null ? '' : String(value).trim();
    if (STATUSES_REQUIRING_REASON.includes(status) && !trimmed) {
      throw new Error(
        `A reason is required when status is ${status}.`
      );
    }
    return true;
  });
}

function flashRedirect(req, res, path, msg) {
  req.session.flash = { type: 'success', msg };
  res.redirect(path);
}

router.get('/', async (req, res) => {
  const q = (req.query.q || '').trim();
  const status = (req.query.status || '').trim();
  const role = (req.query.role || '').trim();
  let sql = 'SELECT * FROM personnel WHERE 1=1';
  const params = [];
  if (q) {
    sql += ` AND (full_name LIKE ? OR employee_id LIKE ? OR license_number LIKE ? OR id_number LIKE ?)`;
    const like = `%${q}%`;
    params.push(like, like, like, like);
  }
  if (status) {
    sql += ' AND status = ?';
    params.push(status);
  }
  if (role) {
    sql += ' AND role = ?';
    params.push(role);
  }
  sql += ' ORDER BY full_name';
  const rows = await db.all(sql, params);
  rows.forEach((r) => {
    r.license_bucket = licenseExpiryBucket(r.license_expiry_date);
    r.medical_bucket = licenseExpiryBucket(r.medical_expiry_date);
    const comp = evaluatePersonnelCompliance(r);
    r.compliant = comp.compliant;
    r.complianceFailures = comp.failures;
  });
  res.render('personnel/list', {
    title: 'Personnel',
    rows,
    q,
    status,
    role,
    statuses: STATUSES,
    roles: ROLES,
  });
});

router.get('/new', requireNotReadOnly, (req, res) => {
  res.render('personnel/form', {
    title: 'New — Personnel',
    row: {},
    roles: ROLES,
    competency: COMPETENCY,
    statuses: STATUSES,
    action: '/personnel',
  });
});

router.post(
  '/',
  requireNotReadOnly,
  [
    body('full_name').trim().notEmpty(),
    body('role').isIn(ROLES),
    body('status').isIn(STATUSES),
    body('competency_status').isIn(COMPETENCY),
    reasonRequiredWhenNotActive(),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).render('personnel/form', {
        title: 'New — Personnel',
        row: req.body,
        roles: ROLES,
        competency: COMPETENCY,
        statuses: STATUSES,
        action: '/personnel',
        errors: errors.array(),
      });
    }
    const retentionUntil = personnelRetentionFor(req.body.status);
    const reason =
      req.body.status === 'Active'
        ? null
        : req.body.status_reason?.trim() || null;
    const r = await db.run(
      `INSERT INTO personnel
       (full_name, role, employee_id, id_number, license_type, license_number,
        license_expiry_date, medical_expiry_date, competency_status, training_records,
        documents_path, status, status_reason, retention_until)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        req.body.full_name.trim(),
        req.body.role,
        req.body.employee_id?.trim() || null,
        req.body.id_number?.trim() || null,
        req.body.license_type?.trim() || null,
        req.body.license_number?.trim() || null,
        req.body.license_expiry_date?.trim() || null,
        req.body.medical_expiry_date?.trim() || null,
        req.body.competency_status,
        req.body.training_records?.trim() || null,
        req.body.documents_path?.trim() || null,
        req.body.status,
        reason,
        retentionUntil,
      ]
    );
    await db.logAudit({
      userId: req.session.userId,
      username: req.session.username,
      action: 'create',
      entity: 'Personnel',
      recordId: r.lastID,
      details: {
        full_name: req.body.full_name.trim(),
        status_to: req.body.status,
        status_reason: reason || null,
        retention_until: retentionUntil,
      },
    });
    flashRedirect(req, res, `/personnel/${r.lastID}`, 'Personnel record created.');
  }
);

router.get('/:id', async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM personnel WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  row.license_bucket = licenseExpiryBucket(row.license_expiry_date);
  row.medical_bucket = licenseExpiryBucket(row.medical_expiry_date);
  const compliance = evaluatePersonnelCompliance(row);
  row.compliant = compliance.compliant;
  row.complianceFailures = compliance.failures;

  const flights = await db.all(
    `SELECT f.id, f.flight_date, f.outcome, f.incident_flag, f.flight_duration,
            a.registration_number
     FROM flight_logs f
     LEFT JOIN rpas_aircraft a ON f.aircraft_id = a.id
     WHERE f.pilot_id = ?
     ORDER BY f.flight_date DESC LIMIT 50`,
    [id]
  );
  const incidents = await db.all(
    `SELECT id, report_date, severity, status FROM incidents
     WHERE personnel_id = ? ORDER BY report_date DESC LIMIT 50`,
    [id]
  );

  const documents = buildPersonnelDocs(row);

  res.render('personnel/detail', {
    title: `Personnel — ${row.full_name}`,
    row,
    complianceFailures: compliance.failures || [],
    flights,
    incidents,
    documents,
    personnelWarnDays: PERSONNEL_WARN_DAYS,
  });
});

router.get('/:id/edit', requireNotReadOnly, async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM personnel WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  res.render('personnel/form', {
    title: 'Edit — Personnel',
    row,
    roles: ROLES,
    competency: COMPETENCY,
    statuses: STATUSES,
    action: `/personnel/${id}`,
  });
});

router.post(
  '/:id',
  requireNotReadOnly,
  [
    param('id').isInt(),
    body('full_name').trim().notEmpty(),
    body('role').isIn(ROLES),
    body('status').isIn(STATUSES),
    body('competency_status').isIn(COMPETENCY),
    reasonRequiredWhenNotActive(),
  ],
  async (req, res) => {
    const id = Number(req.params.id);
    const prev = await db.get('SELECT * FROM personnel WHERE id = ?', [id]);
    if (!prev) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).render('personnel/form', {
        title: 'Edit — Personnel',
        row: { ...req.body, id },
        roles: ROLES,
        competency: COMPETENCY,
        statuses: STATUSES,
        action: `/personnel/${id}`,
        errors: errors.array(),
      });
    }
    const retentionUntil = personnelRetentionFor(req.body.status);
    const newReason =
      req.body.status === 'Active'
        ? null
        : req.body.status_reason?.trim() || null;
    const prevReason = prev.status_reason || null;
    await db.run(
      `UPDATE personnel SET
        full_name = ?, role = ?, employee_id = ?, id_number = ?, license_type = ?,
        license_number = ?, license_expiry_date = ?, medical_expiry_date = ?,
        competency_status = ?, training_records = ?, documents_path = ?, status = ?,
        status_reason = ?, retention_until = ?, updated_at = datetime('now')
       WHERE id = ?`,
      [
        req.body.full_name.trim(),
        req.body.role,
        req.body.employee_id?.trim() || null,
        req.body.id_number?.trim() || null,
        req.body.license_type?.trim() || null,
        req.body.license_number?.trim() || null,
        req.body.license_expiry_date?.trim() || null,
        req.body.medical_expiry_date?.trim() || null,
        req.body.competency_status,
        req.body.training_records?.trim() || null,
        req.body.documents_path?.trim() || null,
        req.body.status,
        newReason,
        retentionUntil,
        id,
      ]
    );

    await db.logAudit({
      userId: req.session.userId,
      username: req.session.username,
      action: 'update',
      entity: 'Personnel',
      recordId: id,
      details: {
        full_name: req.body.full_name.trim(),
        status_from: prev.status,
        status_to: req.body.status,
        reason_from: prevReason,
        reason_to: newReason,
        retention_until: retentionUntil,
      },
    });

    if (prev.status !== req.body.status || prevReason !== newReason) {
      await db.logAudit({
        userId: req.session.userId,
        username: req.session.username,
        action: 'status change',
        entity: 'Personnel',
        recordId: id,
        details: {
          full_name: req.body.full_name.trim(),
          from: prev.status,
          to: req.body.status,
          reason_from: prevReason,
          reason_to: newReason,
        },
      });
    }

    flashRedirect(req, res, `/personnel/${id}`, 'Saved.');
  }
);

/* ------------------------------------------------------------------ *
 * Personnel compliance documents — RPC, Medical, SA ID
 * ------------------------------------------------------------------ */

function rejectInvalidKind(kindRaw) {
  const kind = String(kindRaw || '').toLowerCase();
  return Object.prototype.hasOwnProperty.call(PERSONNEL_DOC_KINDS, kind)
    ? kind
    : null;
}

function diff(before, after) {
  const b = before == null || before === '' ? null : String(before);
  const a = after == null || after === '' ? null : String(after);
  return b === a ? null : { from: b, to: a };
}

router.get('/:id/documents/:kind/file', async (req, res) => {
  const id = Number(req.params.id);
  const kind = rejectInvalidKind(req.params.kind);
  if (!kind) {
    return res.status(404).render('error', {
      title: 'Not found',
      message: 'Unknown personnel document type.',
    });
  }
  const row = await db.get('SELECT * FROM personnel WHERE id = ?', [id]);
  if (!row) {
    return res.status(404).render('error', {
      title: 'Not found',
      message: 'Record not found.',
    });
  }
  const cfg = PERSONNEL_DOC_KINDS[kind];
  const rel = row[cfg.columns.filePath];
  if (!rel) {
    return res.status(404).render('error', {
      title: 'No file',
      message: `No ${cfg.label} on file.`,
    });
  }
  const abs = path.join(__dirname, '..', rel);
  if (!fs.existsSync(abs)) {
    return res.status(404).render('error', {
      title: 'Not found',
      message: 'File missing on disk.',
    });
  }
  const name = row[cfg.columns.filename] || path.basename(abs);
  const lower = name.toLowerCase();
  let mime = 'application/octet-stream';
  if (lower.endsWith('.pdf')) mime = 'application/pdf';
  else if (lower.endsWith('.png')) mime = 'image/png';
  else if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) mime = 'image/jpeg';
  else if (lower.endsWith('.gif')) mime = 'image/gif';
  else if (lower.endsWith('.webp')) mime = 'image/webp';
  else if (lower.endsWith('.txt')) mime = 'text/plain; charset=utf-8';
  res.setHeader('Content-Type', mime);
  res.setHeader(
    'Content-Disposition',
    `inline; filename*=UTF-8''${encodeURIComponent(name)}`
  );
  fs.createReadStream(abs).pipe(res);
});

router.post(
  '/:id/documents/:kind',
  requireNotReadOnly,
  (req, res, next) => {
    const kind = rejectInvalidKind(req.params.kind);
    if (!kind) {
      return res.status(404).render('error', {
        title: 'Not found',
        message: 'Unknown personnel document type.',
      });
    }
    req.params.kind = kind;
    return next();
  },
  personnelUpload.single('file'),
  async (req, res) => {
    const id = Number(req.params.id);
    const kind = req.params.kind;
    const cfg = PERSONNEL_DOC_KINDS[kind];

    const prev = await db.get('SELECT * FROM personnel WHERE id = ?', [id]);
    if (!prev) {
      if (req.file) {
        try { fs.unlinkSync(req.file.path); } catch (_) { /* ignore */ }
      }
      return res.status(404).render('error', {
        title: 'Not found',
        message: 'Personnel record not found.',
      });
    }

    const updates = [];
    const values = [];
    const auditDetails = {
      full_name: prev.full_name,
      document: cfg.label,
    };
    let didUpload = false;
    let didDateChange = false;

    if (req.file) {
      didUpload = true;
      const projectRoot = path.join(__dirname, '..');
      const rel = path.relative(projectRoot, req.file.path).replace(/\\/g, '/');
      updates.push(
        `${cfg.columns.filePath} = ?`,
        `${cfg.columns.filename} = ?`,
        `${cfg.columns.uploadedAt} = datetime('now')`
      );
      values.push(rel, req.file.originalname);
      auditDetails.filename = req.file.originalname;
    }

    if (cfg.tracksExpiry) {
      const newIssue =
        (req.body.issue_date == null || req.body.issue_date === '')
          ? null
          : String(req.body.issue_date).trim() || null;
      const newExpiry =
        (req.body.expiry_date == null || req.body.expiry_date === '')
          ? null
          : String(req.body.expiry_date).trim() || null;
      const issueDiff = diff(prev[cfg.columns.issueDate], newIssue);
      const expiryDiff = diff(prev[cfg.columns.expiryDate], newExpiry);
      if (issueDiff) {
        updates.push(`${cfg.columns.issueDate} = ?`);
        values.push(newIssue);
        auditDetails.issue_date_from = issueDiff.from;
        auditDetails.issue_date_to = issueDiff.to;
        didDateChange = true;
      }
      if (expiryDiff) {
        updates.push(`${cfg.columns.expiryDate} = ?`);
        values.push(newExpiry);
        auditDetails.expiry_date_from = expiryDiff.from;
        auditDetails.expiry_date_to = expiryDiff.to;
        didDateChange = true;
      }
    } else if (kind === 'sa-id') {
      const newIdNumber =
        (req.body.id_number == null || req.body.id_number === '')
          ? null
          : String(req.body.id_number).trim() || null;
      const idDiff = diff(prev.id_number, newIdNumber);
      if (idDiff) {
        updates.push('id_number = ?');
        values.push(newIdNumber);
        auditDetails.id_number_from = idDiff.from ? '••• (changed)' : null;
        auditDetails.id_number_to = idDiff.to ? '••• (set)' : null;
        didDateChange = true;
      }
    }

    if (!didUpload && !didDateChange) {
      req.session.flash = {
        type: 'success',
        msg: `No changes to ${cfg.label}.`,
      };
      return res.redirect(`/personnel/${id}#doc-${kind}`);
    }

    updates.push(`updated_at = datetime('now')`);
    await db.run(
      `UPDATE personnel SET ${updates.join(', ')} WHERE id = ?`,
      [...values, id]
    );

    if (didUpload) {
      await db.logAudit({
        userId: req.session.userId,
        username: req.session.username,
        action: 'upload',
        entity: 'personnel_document',
        recordId: id,
        details: auditDetails,
      });
    }
    if (didDateChange) {
      await db.logAudit({
        userId: req.session.userId,
        username: req.session.username,
        action: didUpload ? 'update' : 'date change',
        entity: 'personnel_document',
        recordId: id,
        details: auditDetails,
      });
    }

    req.session.flash = {
      type: 'success',
      msg: didUpload
        ? `${cfg.label} updated.`
        : `${cfg.label} dates updated.`,
    };
    res.redirect(`/personnel/${id}#doc-${kind}`);
  }
);

router.post('/:id/delete', requireNotReadOnly, async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM personnel WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  if (row.status === 'Inactive' || row.status === 'Grounded') {
    return res.status(400).render('error', {
      title: 'Retention policy',
      message:
        'Inactive or grounded personnel records are retained for compliance (minimum five years) and cannot be deleted through normal operations.',
    });
  }
  const linked = await db.get('SELECT COUNT(*) AS c FROM flight_logs WHERE pilot_id = ?', [id]);
  if (linked.c > 0) {
    return res.status(400).render('error', {
      title: 'Cannot delete',
      message: `Personnel is linked to ${linked.c} flight log(s). Set status to Inactive or Grounded instead.`,
    });
  }
  await db.run('DELETE FROM personnel WHERE id = ?', [id]);
  await db.logAudit({
    userId: req.session.userId,
    username: req.session.username,
    action: 'delete',
    entity: 'Personnel',
    recordId: id,
    details: { full_name: row.full_name },
  });
  flashRedirect(req, res, '/personnel', 'Deleted.');
});

module.exports = router;
