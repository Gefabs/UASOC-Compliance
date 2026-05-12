'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { body, param, validationResult } = require('express-validator');
const db = require('../db');
const { requireAuth, requireNotReadOnly, APPROVER_ROLES } = require('./auth');

const router = express.Router();
router.use(requireAuth);

/* ------------------------------------------------------------------ *
 * Configuration
 * ------------------------------------------------------------------ */

const DOCUMENT_TYPES = ['QRG', 'Manual', 'Form', 'Record', 'Policy', 'SOP'];
const DEPARTMENTS = ['Safety', 'Security', 'Operations', 'Quality', 'Engineering'];

/* Status state machine:
 *
 *   Draft  ──submit──▶  Pending Approval  ──approve──▶  Approved
 *                              │                            │
 *                              └──reject──▶  Draft          │
 *                                                            ▼
 *                                                         Obsolete
 *
 *   Approved/Obsolete rows are immutable except: Approved → Obsolete,
 *   and a NEW row at a higher version may be created at any time.
 */
const STATUSES = ['Draft', 'Pending Approval', 'Approved', 'Obsolete'];

const uploadRoot = path.resolve(
  process.env.QMS_UPLOAD_DIR || path.join(__dirname, '..', 'uploads', 'qms')
);
if (!fs.existsSync(uploadRoot)) fs.mkdirSync(uploadRoot, { recursive: true });

function safeSegment(s) {
  const t = String(s || '').replace(/[/\\:*?"<>|]/g, '_').trim();
  return t || '_';
}

const storage = multer.diskStorage({
  destination(req, file, cb) {
    const docId = safeSegment(req.body.document_id);
    const ver = safeSegment(req.body.version);
    const dir = path.join(uploadRoot, docId, ver);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename(req, file, cb) {
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const base = path.basename(file.originalname).replace(/[/\\]/g, '_');
    cb(null, `${ts}-${base}`);
  },
});

const upload = multer({ storage, limits: { fileSize: 50 * 1024 * 1024 } });

/* ------------------------------------------------------------------ *
 * Permissions
 * ------------------------------------------------------------------ */

function currentRole(req) {
  return req.session && req.session.user ? req.session.user.role : null;
}

function canEdit(req) {
  return currentRole(req) !== 'Read Only';
}

function canApprove(req) {
  return APPROVER_ROLES.includes(currentRole(req));
}

function requireApprover(req, res, next) {
  if (canApprove(req)) return next();
  return res.status(403).render('error', {
    title: 'Forbidden',
    message: 'Your role cannot approve, reject or obsolete QMS documents.',
  });
}

/**
 * Approved documents are locked from editing. Lifecycle transitions that
 * would mutate the row (submit, reject) must reject Approved rows with the
 * spec's exact message. Approve/Obsolete are valid lifecycle moves *out of*
 * Approved and intentionally bypass this guard. New-version creates a fresh
 * row and never mutates the Approved one.
 */
function rejectIfApproved(row, res) {
  if (row.status === 'Approved') {
    res.status(400).render('error', {
      title: 'Approved documents are locked',
      message: 'Approved documents cannot be edited. Create a new version.',
    });
    return true;
  }
  return false;
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/** Match-anywhere RPAS terminology — auto-tags legacy documents. */
function detectLegacy(...fields) {
  const joined = fields.filter(Boolean).join(' ').toLowerCase();
  return /\brpas\b/.test(joined) ? 1 : 0;
}

function flashRedirect(req, res, target, msg) {
  req.session.flash = { type: 'success', msg };
  res.redirect(target);
}

async function logQmsAudit(req, action, row, extra) {
  await db.logAudit({
    userId: req.session.userId,
    username: req.session.username,
    action,
    entity: 'qms_document',
    recordId: row.document_id,
    details: {
      document_id: row.document_id,
      version: row.version,
      title: row.title,
      ...(extra || {}),
    },
  });
}

/** Cleanly remove a multer-uploaded file when validation fails downstream. */
function safeUnlink(p) {
  if (!p) return;
  try { fs.unlinkSync(p); } catch (_) { /* ignore */ }
}

function projectRelative(absPath) {
  return path
    .relative(path.join(__dirname, '..'), absPath)
    .replace(/\\/g, '/');
}

/* ------------------------------------------------------------------ *
 * Routes
 * ------------------------------------------------------------------ */

/** GET /qms — list view, with optional filters. */
router.get('/', async (req, res) => {
  const q = (req.query.q || '').trim();
  const status = (req.query.status || '').trim();
  const docType = (req.query.type || '').trim();
  const department = (req.query.department || '').trim();

  let sql = 'SELECT * FROM qms_documents WHERE 1=1';
  const params = [];
  if (q) {
    sql += ` AND (document_id LIKE ? OR title LIKE ? OR owner LIKE ?)`;
    const like = `%${q}%`;
    params.push(like, like, like);
  }
  if (status) { sql += ' AND status = ?'; params.push(status); }
  if (docType) { sql += ' AND document_type = ?'; params.push(docType); }
  if (department) { sql += ' AND department = ?'; params.push(department); }
  sql += ` ORDER BY document_id, CAST(version AS REAL) DESC, version DESC`;

  const rows = await db.all(sql, params);

  res.render('qms/list', {
    title: 'QMS Documents',
    rows,
    q, status, docType, department,
    statuses: STATUSES,
    types: DOCUMENT_TYPES,
    departments: DEPARTMENTS,
    canEdit: canEdit(req),
    canApprove: canApprove(req),
  });
});

/** GET /qms/new — upload form. */
router.get('/new', requireNotReadOnly, (req, res) => {
  res.render('qms/form', {
    title: 'New QMS Document',
    row: {},
    action: '/qms',
    statuses: STATUSES,
    types: DOCUMENT_TYPES,
    departments: DEPARTMENTS,
    errors: null,
  });
});

/** POST /qms — upload + create new Draft. */
router.post(
  '/',
  requireNotReadOnly,
  upload.single('file'),
  [
    body('document_id').trim().notEmpty().withMessage('Document ID is required (e.g. UAS-QRG-SEC-001).'),
    body('title').trim().notEmpty().withMessage('Title is required.'),
    body('document_type').isIn(DOCUMENT_TYPES).withMessage('Pick a document type.'),
    body('version').trim().notEmpty().withMessage('Version is required (manual, e.g. 1.0).'),
  ],
  async (req, res) => {
    const errors = validationResult(req).array();
    if (errors.length) {
      safeUnlink(req.file && req.file.path);
      return res.status(400).render('qms/form', {
        title: 'New QMS Document',
        row: req.body,
        action: '/qms',
        statuses: STATUSES,
        types: DOCUMENT_TYPES,
        departments: DEPARTMENTS,
        errors,
      });
    }

    const documentId = req.body.document_id.trim();
    const version = req.body.version.trim();

    /* Enforce (document_id, version) uniqueness early for a clean error. */
    const dup = await db.get(
      `SELECT id FROM qms_documents WHERE document_id = ? AND version = ?`,
      [documentId, version]
    );
    if (dup) {
      safeUnlink(req.file && req.file.path);
      return res.status(400).render('qms/form', {
        title: 'New QMS Document',
        row: req.body,
        action: '/qms',
        statuses: STATUSES,
        types: DOCUMENT_TYPES,
        departments: DEPARTMENTS,
        errors: [
          { msg: `Version "${version}" already exists for ${documentId}. Bump the version number.` },
        ],
      });
    }

    const legacyTag = detectLegacy(
      req.body.document_id,
      req.body.title,
      req.body.notes
    );

    const filePath = req.file ? projectRelative(req.file.path) : null;

    const r = await db.run(
      `INSERT INTO qms_documents
       (document_id, title, document_type, version, status,
        owner, approver, effective_date, review_date, parent_document,
        department, legacy_tag, file_path, original_filename, file_size,
        mime_type, notes, uploaded_by)
       VALUES (?, ?, ?, ?, 'Draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        documentId,
        req.body.title.trim(),
        req.body.document_type,
        version,
        req.body.owner?.trim() || null,
        req.body.approver?.trim() || null,
        req.body.effective_date?.trim() || null,
        req.body.review_date?.trim() || null,
        req.body.parent_document?.trim() || null,
        req.body.department?.trim() || null,
        legacyTag,
        filePath,
        req.file ? req.file.originalname : null,
        req.file ? req.file.size : null,
        req.file ? req.file.mimetype || null : null,
        req.body.notes?.trim() || null,
        req.session.userId,
      ]
    );

    await logQmsAudit(req, 'created', {
      document_id: documentId,
      version,
      title: req.body.title.trim(),
    }, {
      legacy_tag: legacyTag === 1,
      file: req.file ? req.file.originalname : null,
    });

    flashRedirect(req, res, `/qms/${r.lastID}`, `Created ${documentId} v${version} (Draft).`);
  }
);

/** GET /qms/:id — detail with full version history for that document_id. */
router.get('/:id', [param('id').isInt()], async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get(`SELECT * FROM qms_documents WHERE id = ?`, [id]);
  if (!row) {
    return res.status(404).render('error', {
      title: 'Not found',
      message: 'QMS document not found.',
    });
  }
  const history = await db.all(
    `SELECT id, version, status, approved_at, created_at
     FROM qms_documents
     WHERE document_id = ?
     ORDER BY datetime(created_at) DESC, id DESC`,
    [row.document_id]
  );
  const auditTrail = await db.all(
    `SELECT id, occurred_at, username, action, details
     FROM audit_log
     WHERE entity = 'qms_document' AND record_id = ?
     ORDER BY datetime(occurred_at) DESC
     LIMIT 50`,
    [row.document_id]
  );
  res.render('qms/detail', {
    title: `QMS — ${row.document_id} v${row.version}`,
    row,
    history,
    auditTrail,
    canEdit: canEdit(req),
    canApprove: canApprove(req),
  });
});

/** GET /qms/:id/file — stream file inline (auditable read). */
router.get('/:id/file', [param('id').isInt()], async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get(`SELECT * FROM qms_documents WHERE id = ?`, [id]);
  if (!row || !row.file_path) {
    return res.status(404).render('error', {
      title: 'No file',
      message: 'No file attached to this QMS document.',
    });
  }
  const abs = path.join(__dirname, '..', row.file_path);
  if (!fs.existsSync(abs)) {
    return res.status(404).render('error', {
      title: 'Not found',
      message: 'File missing on disk.',
    });
  }
  const mime = row.mime_type || 'application/octet-stream';
  res.setHeader('Content-Type', mime);
  res.setHeader(
    'Content-Disposition',
    `inline; filename*=UTF-8''${encodeURIComponent(row.original_filename || `${row.document_id}-${row.version}`)}`
  );
  fs.createReadStream(abs).pipe(res);
});

/* ----- workflow transitions ----- */

async function loadOrFail(req, res) {
  const id = Number(req.params.id);
  const row = await db.get(`SELECT * FROM qms_documents WHERE id = ?`, [id]);
  if (!row) {
    res.status(404).render('error', {
      title: 'Not found',
      message: 'QMS document not found.',
    });
    return null;
  }
  return row;
}

/** POST /qms/:id/submit — Draft → Pending Approval (editor). */
router.post('/:id/submit', requireNotReadOnly, async (req, res) => {
  const row = await loadOrFail(req, res);
  if (!row) return;
  if (rejectIfApproved(row, res)) return;
  if (row.status !== 'Draft') {
    return res.status(400).render('error', {
      title: 'Workflow error',
      message: `Only Draft documents can be submitted. Current status: ${row.status}.`,
    });
  }
  await db.run(
    `UPDATE qms_documents
     SET status = 'Pending Approval',
         submitted_at = datetime('now'),
         updated_at = datetime('now')
     WHERE id = ?`,
    [row.id]
  );
  await logQmsAudit(req, 'submit', row, { from: 'Draft', to: 'Pending Approval' });
  flashRedirect(req, res, `/qms/${row.id}`, 'Submitted for approval.');
});

/** POST /qms/:id/approve — Pending Approval → Approved (approver). */
router.post('/:id/approve', requireNotReadOnly, requireApprover, async (req, res) => {
  const row = await loadOrFail(req, res);
  if (!row) return;
  if (row.status !== 'Pending Approval' && row.status !== 'Draft') {
    return res.status(400).render('error', {
      title: 'Workflow error',
      message: `Only Draft or Pending Approval documents can be approved. Current status: ${row.status}.`,
    });
  }

  /* Atomic invariant: at most one Approved per document_id.
     Demote any prior Approved version to Obsolete BEFORE marking this row
     Approved. The partial unique index will throw if two rows ever end up
     Approved concurrently. */
  await db.run('BEGIN IMMEDIATE');
  try {
    await db.run(
      `UPDATE qms_documents
       SET status = 'Obsolete',
           obsoleted_at = datetime('now'),
           updated_at = datetime('now')
       WHERE document_id = ? AND status = 'Approved' AND id != ?`,
      [row.document_id, row.id]
    );
    await db.run(
      `UPDATE qms_documents
       SET status = 'Approved',
           approved_at = datetime('now'),
           approved_by = ?,
           updated_at = datetime('now')
       WHERE id = ?`,
      [req.session.userId, row.id]
    );
    await db.run('COMMIT');
  } catch (e) {
    await db.run('ROLLBACK');
    throw e;
  }

  await logQmsAudit(req, 'approve', row, { from: row.status, to: 'Approved' });
  flashRedirect(req, res, `/qms/${row.id}`, `Approved ${row.document_id} v${row.version}.`);
});

/** POST /qms/:id/reject — Pending Approval → Draft (approver). */
router.post('/:id/reject', requireNotReadOnly, requireApprover, async (req, res) => {
  const row = await loadOrFail(req, res);
  if (!row) return;
  if (rejectIfApproved(row, res)) return;
  if (row.status !== 'Pending Approval') {
    return res.status(400).render('error', {
      title: 'Workflow error',
      message: `Only Pending Approval documents can be rejected. Current status: ${row.status}.`,
    });
  }
  await db.run(
    `UPDATE qms_documents
     SET status = 'Draft', updated_at = datetime('now')
     WHERE id = ?`,
    [row.id]
  );
  await logQmsAudit(req, 'rejected', row, {
    from: 'Pending Approval',
    to: 'Draft',
    reason: req.body.reason?.trim() || null,
  });
  flashRedirect(req, res, `/qms/${row.id}`, 'Rejected and returned to Draft.');
});

/** POST /qms/:id/obsolete — any → Obsolete (approver). */
router.post('/:id/obsolete', requireNotReadOnly, requireApprover, async (req, res) => {
  const row = await loadOrFail(req, res);
  if (!row) return;
  if (row.status === 'Obsolete') {
    return res.status(400).render('error', {
      title: 'Workflow error',
      message: 'Document is already Obsolete.',
    });
  }
  await db.run(
    `UPDATE qms_documents
     SET status = 'Obsolete',
         obsoleted_at = datetime('now'),
         updated_at = datetime('now')
     WHERE id = ?`,
    [row.id]
  );
  await logQmsAudit(req, 'obsolete', row, {
    from: row.status,
    to: 'Obsolete',
    reason: req.body.reason?.trim() || null,
  });
  flashRedirect(req, res, `/qms/${row.id}`, `Marked ${row.document_id} v${row.version} Obsolete.`);
});

/** GET /qms/:id/new-version — form to add a new Draft version (manual). */
router.get('/:id/new-version', requireNotReadOnly, async (req, res) => {
  const row = await loadOrFail(req, res);
  if (!row) return;
  res.render('qms/new-version', {
    title: `New version — ${row.document_id}`,
    row,
    errors: null,
    inputs: {
      version: '',
      effective_date: '',
      review_date: '',
      notes: '',
    },
  });
});

/** POST /qms/:id/new-version — clone metadata to a new Draft row. */
router.post(
  '/:id/new-version',
  requireNotReadOnly,
  upload.single('file'),
  [body('version').trim().notEmpty().withMessage('Version is required.')],
  async (req, res) => {
    const prev = await loadOrFail(req, res);
    if (!prev) return;

    const newVersion = (req.body.version || '').trim();
    const errors = validationResult(req).array();
    const inputs = {
      version: newVersion,
      effective_date: req.body.effective_date || '',
      review_date: req.body.review_date || '',
      notes: req.body.notes || '',
    };
    if (errors.length) {
      safeUnlink(req.file && req.file.path);
      return res.status(400).render('qms/new-version', {
        title: `New version — ${prev.document_id}`,
        row: prev,
        errors,
        inputs,
      });
    }
    if (newVersion === prev.version) {
      safeUnlink(req.file && req.file.path);
      return res.status(400).render('qms/new-version', {
        title: `New version — ${prev.document_id}`,
        row: prev,
        errors: [{ msg: 'New version must differ from the current version.' }],
        inputs,
      });
    }

    const dup = await db.get(
      `SELECT id FROM qms_documents WHERE document_id = ? AND version = ?`,
      [prev.document_id, newVersion]
    );
    if (dup) {
      safeUnlink(req.file && req.file.path);
      return res.status(400).render('qms/new-version', {
        title: `New version — ${prev.document_id}`,
        row: prev,
        errors: [
          { msg: `Version "${newVersion}" already exists for ${prev.document_id}.` },
        ],
        inputs,
      });
    }

    /* Multer wrote the file under the *old* version's folder because the
       form's `version` field gets set to the new value before storage runs —
       so it actually lands in the new path. We just record whatever multer
       reported. If no file was uploaded, the new draft inherits no file. */
    const filePath = req.file ? projectRelative(req.file.path) : null;

    const r = await db.run(
      `INSERT INTO qms_documents
       (document_id, title, document_type, version, status,
        owner, approver, effective_date, review_date, parent_document,
        department, legacy_tag, file_path, original_filename, file_size,
        mime_type, notes, uploaded_by)
       VALUES (?, ?, ?, ?, 'Draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        prev.document_id,
        prev.title,
        prev.document_type,
        newVersion,
        prev.owner,
        prev.approver,
        req.body.effective_date?.trim() || null,
        req.body.review_date?.trim() || null,
        prev.parent_document,
        prev.department,
        prev.legacy_tag, // keep legacy tag stable across versions
        filePath,
        req.file ? req.file.originalname : null,
        req.file ? req.file.size : null,
        req.file ? req.file.mimetype || null : null,
        req.body.notes?.trim() || null,
        req.session.userId,
      ]
    );

    await logQmsAudit(
      req,
      'updated',
      { document_id: prev.document_id, version: newVersion, title: prev.title },
      {
        previous_version: prev.version,
        file: req.file ? req.file.originalname : null,
      }
    );

    flashRedirect(
      req,
      res,
      `/qms/${r.lastID}`,
      `Created new Draft v${newVersion}. Previous version ${prev.version} retained.`
    );
  }
);

module.exports = router;
