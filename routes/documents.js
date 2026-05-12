'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { body, validationResult } = require('express-validator');
const db = require('../db');
const { requireAuth, requireNotReadOnly, APPROVER_ROLES } = require('./auth');

const router = express.Router();
router.use(requireAuth);

const STATUSES = ['Draft', 'Active', 'Archived', 'Reference'];

function safeSegment(s) {
  const t = String(s || '').replace(/[/\\:*?"<>|]/g, '_').trim();
  return t || '_';
}

const uploadRoot = path.resolve(
  process.env.UPLOAD_DIR || path.join(__dirname, '..', 'uploads', 'controlled')
);

if (!fs.existsSync(uploadRoot)) {
  fs.mkdirSync(uploadRoot, { recursive: true });
}

const storage = multer.diskStorage({
  destination(req, file, cb) {
    const docNo = safeSegment(req.body.doc_no);
    const version = safeSegment(req.body.version);
    const dir = path.join(uploadRoot, docNo, version);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename(req, file, cb) {
    const base = path.basename(file.originalname).replace(/[/\\]/g, '_');
    cb(null, base);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 },
});

router.get('/', async (req, res) => {
  const rows = await db.all(
    `SELECT doc_no,
            COUNT(*) AS versions,
            MAX(created_at) AS last_upload
     FROM document_files
     GROUP BY doc_no
     ORDER BY doc_no`
  );
  res.render('documents/library', { title: 'Document library', rows });
});

router.get('/upload', requireNotReadOnly, async (req, res) => {
  const docOptions = await db.all(
    `SELECT doc_no FROM master_register
     UNION
     SELECT doc_no FROM sop_register
     ORDER BY doc_no`
  );
  res.render('documents/upload', {
    title: 'Upload controlled file',
    docOptions,
    errors: null,
    body: {},
  });
});

router.post(
  '/upload',
  requireNotReadOnly,
  upload.single('file'),
  [
    body('doc_no').trim().notEmpty(),
    body('version').trim().notEmpty(),
    body('status_at_upload').isIn(STATUSES),
  ],
  async (req, res) => {
    const ve = validationResult(req);
    const errors = ve.array();
    if (!req.file) {
      errors.push({ msg: 'File is required', path: 'file' });
    }
    const docOptions = await db.all(
      `SELECT doc_no FROM master_register
       UNION
       SELECT doc_no FROM sop_register
       ORDER BY doc_no`
    );
    if (errors.length) {
      if (req.file) {
        try {
          fs.unlinkSync(req.file.path);
        } catch (_) {
          /* ignore */
        }
      }
      return res.status(400).render('documents/upload', {
        title: 'Upload controlled file',
        docOptions,
        errors,
        body: req.body || {},
      });
    }
    const docNo = req.body.doc_no.trim();
    const version = req.body.version.trim();
    const exists = await db.docNoExists(docNo);
    if (!exists) {
      try {
        fs.unlinkSync(req.file.path);
      } catch (_) {
        /* ignore */
      }
      return res.status(400).render('documents/upload', {
        title: 'Upload controlled file',
        docOptions,
        errors: [{ msg: 'Doc No must exist in Master Register or SOP Register.' }],
        body: req.body,
      });
    }
    const dup = await db.get(
      'SELECT id FROM document_files WHERE doc_no = ? AND version = ?',
      [docNo, version]
    );
    if (dup) {
      try {
        fs.unlinkSync(req.file.path);
      } catch (_) {
        /* ignore */
      }
      return res.status(400).render('documents/upload', {
        title: 'Upload controlled file',
        docOptions,
        errors: [
          {
            msg:
              'Version already exists for this Doc No. Previous files are never overwritten — use a new version number.',
          },
        ],
        body: req.body,
      });
    }
    const projectRoot = path.join(__dirname, '..');
    const rel = path.relative(projectRoot, req.file.path).replace(/\\/g, '/');
    const ins = await db.run(
      `INSERT INTO document_files
       (doc_no, version, original_filename, stored_path, file_size, mime_type, status_at_upload, uploaded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        docNo,
        version,
        req.file.originalname,
        rel,
        req.file.size,
        req.file.mimetype || null,
        req.body.status_at_upload,
        req.session.userId,
      ]
    );
    await db.logAudit({
      userId: req.session.userId,
      username: req.session.username,
      action: 'upload',
      entity: 'document_files',
      recordId: ins.lastID,
      details: { doc_no: docNo, version, filename: req.file.originalname },
    });
    req.session.flash = { type: 'success', msg: 'New file version stored.' };
    res.redirect(`/documents/${encodeURIComponent(docNo)}`);
  }
);

router.post('/files/:id/approve', requireNotReadOnly, async (req, res) => {
  if (!APPROVER_ROLES.includes(req.session.roleName)) {
    return res.status(403).render('error', {
      title: 'Forbidden',
      message: 'Your role cannot approve documents.',
    });
  }
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM document_files WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'File not found.' });
  if (row.approved_at) {
    req.session.flash = { type: 'success', msg: 'File is already approved.' };
    return res.redirect(`/documents/${encodeURIComponent(row.doc_no)}`);
  }
  await db.run(
    `UPDATE document_files SET approved_by = ?, approved_at = datetime('now') WHERE id = ?`,
    [req.session.userId, id]
  );
  await db.logAudit({
    userId: req.session.userId,
    username: req.session.username,
    action: 'approval',
    entity: 'document_files',
    recordId: id,
    details: { doc_no: row.doc_no, version: row.version },
  });
  req.session.flash = { type: 'success', msg: 'File approved.' };
  res.redirect(`/documents/${encodeURIComponent(row.doc_no)}`);
});

router.post('/files/:id/reject', requireNotReadOnly, async (req, res) => {
  if (!APPROVER_ROLES.includes(req.session.roleName)) {
    return res.status(403).render('error', {
      title: 'Forbidden',
      message: 'Your role cannot change document approval state.',
    });
  }
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM document_files WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'File not found.' });
  if (!row.approved_at) {
    req.session.flash = { type: 'success', msg: 'File is already in Draft.' };
    return res.redirect(`/documents/${encodeURIComponent(row.doc_no)}`);
  }
  await db.run(
    `UPDATE document_files SET approved_by = NULL, approved_at = NULL WHERE id = ?`,
    [id]
  );
  await db.logAudit({
    userId: req.session.userId,
    username: req.session.username,
    action: 'reject',
    entity: 'document_files',
    recordId: id,
    details: { doc_no: row.doc_no, version: row.version },
  });
  req.session.flash = { type: 'success', msg: 'File returned to Draft.' };
  res.redirect(`/documents/${encodeURIComponent(row.doc_no)}`);
});

router.get('/download/latest/:docNo', async (req, res) => {
  const docNo = req.params.docNo;
  const row = await db.get(
    `SELECT * FROM document_files
     WHERE doc_no = ? AND approved_at IS NOT NULL
     ORDER BY datetime(approved_at) DESC LIMIT 1`,
    [docNo]
  );
  if (!row) {
    return res.status(404).render('error', {
      title: 'Not approved',
      message: 'No approved version exists for this Doc No. Documents must be approved before use.',
    });
  }
  return finishDownload(req, res, row, docNo);
});

router.get('/download/any/:docNo', async (req, res) => {
  const docNo = req.params.docNo;
  const row = await db.get(
    `SELECT * FROM document_files WHERE doc_no = ? ORDER BY datetime(created_at) DESC LIMIT 1`,
    [docNo]
  );
  if (!row) {
    return res.status(404).render('error', {
      title: 'Not found',
      message: 'No controlled files for this Doc No.',
    });
  }
  return finishDownload(req, res, row, docNo);
});

async function finishDownload(req, res, row, docNo) {
  const abs = path.join(__dirname, '..', row.stored_path);
  if (!fs.existsSync(abs)) {
    return res.status(404).render('error', {
      title: 'Not found',
      message: 'File missing on disk.',
    });
  }
  await db.logAudit({
    userId: req.session.userId,
    username: req.session.username,
    action: 'download',
    entity: 'document_files',
    recordId: row.id,
    details: { doc_no: docNo, version: row.version },
  });
  res.download(abs, row.original_filename);
}

router.get('/download/:id', async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM document_files WHERE id = ?', [id]);
  if (!row) {
    return res.status(404).render('error', { title: 'Not found', message: 'File not found.' });
  }
  const abs = path.join(__dirname, '..', row.stored_path);
  if (!fs.existsSync(abs)) {
    return res.status(404).render('error', {
      title: 'Not found',
      message: 'File missing on disk.',
    });
  }
  await db.logAudit({
    userId: req.session.userId,
    username: req.session.username,
    action: 'download',
    entity: 'document_files',
    recordId: row.id,
    details: { doc_no: row.doc_no, version: row.version },
  });
  res.download(abs, row.original_filename);
});

function previewKind(row) {
  const mime = (row.mime_type || '').toLowerCase();
  const name = (row.original_filename || '').toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  if (mime === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
  if (
    mime.startsWith('text/') ||
    name.endsWith('.txt') ||
    name.endsWith('.csv') ||
    name.endsWith('.md')
  ) {
    return 'text';
  }
  return 'none';
}

/** Resolve latest approved file for Doc No, else latest upload — then open preview. */
router.get('/preview/by-doc/:docNo', async (req, res) => {
  const docNo = req.params.docNo;
  let row = await db.get(
    `SELECT * FROM document_files
     WHERE doc_no = ? AND approved_at IS NOT NULL
     ORDER BY datetime(approved_at) DESC LIMIT 1`,
    [docNo]
  );
  if (!row) {
    row = await db.get(
      `SELECT * FROM document_files WHERE doc_no = ?
       ORDER BY datetime(created_at) DESC LIMIT 1`,
      [docNo]
    );
  }
  if (!row) {
    return res.status(404).render('error', {
      title: 'No file',
      message: 'No controlled file exists for this Doc No.',
    });
  }
  res.redirect(`/documents/preview/${row.id}`);
});

router.get('/preview/:id', async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM document_files WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'File not found.' });
  const abs = path.join(__dirname, '..', row.stored_path);
  if (!fs.existsSync(abs)) {
    return res.status(404).render('error', {
      title: 'Not found',
      message: 'File missing on disk.',
    });
  }
  const kind = previewKind(row);
  await db.logAudit({
    userId: req.session.userId,
    username: req.session.username,
    action: 'preview',
    entity: 'document_files',
    recordId: row.id,
    details: {
      doc_no: row.doc_no,
      version: row.version,
      filename: row.original_filename,
    },
  });
  let textContent = null;
  if (kind === 'text') {
    try {
      textContent = fs.readFileSync(abs, 'utf8');
      if (textContent.length > 500000) {
        textContent = `${textContent.slice(0, 500000)}\n… (truncated)`;
      }
    } catch (_) {
      textContent = null;
    }
  }
  res.render('documents/preview', {
    title: `Preview — ${row.original_filename}`,
    row,
    kind,
    textContent,
    docNo: row.doc_no,
  });
});

/** Stream file inline for iframe/img (same-origin). Audit logged on preview page only. */
router.get('/inline/:id', async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM document_files WHERE id = ?', [id]);
  if (!row) return res.status(404).send('Not found');
  const abs = path.join(__dirname, '..', row.stored_path);
  if (!fs.existsSync(abs)) return res.status(404).send('Missing');
  const kind = previewKind(row);
  if (kind === 'none') {
    return res.status(415).send('Preview not available for this type.');
  }
  const mime = row.mime_type || 'application/octet-stream';
  res.setHeader('Content-Type', mime);
  res.setHeader(
    'Content-Disposition',
    `inline; filename*=UTF-8''${encodeURIComponent(row.original_filename)}`
  );
  fs.createReadStream(abs).pipe(res);
});

router.get('/:docNo', async (req, res) => {
  const docNo = req.params.docNo;

  const master = await db.get('SELECT * FROM master_register WHERE doc_no = ?', [docNo]);
  const sop = master
    ? null
    : await db.get('SELECT * FROM sop_register WHERE doc_no = ?', [docNo]);
  const parent = master
    ? {
        register: 'Master Register',
        url: `/registers/master/${master.id}`,
        title: master.title,
        status: master.status,
        issue_date: master.issue_date,
        document_type: master.document_type,
      }
    : sop
      ? {
          register: 'SOP Register',
          url: `/registers/sop/${sop.id}`,
          title: sop.sop_title,
          status: sop.status,
          issue_date: sop.effective_date,
          document_type: 'SOP',
        }
      : null;

  const files = await db.all(
    `SELECT f.*, u.username AS uploaded_by_username, ap.username AS approved_by_username
     FROM document_files f
     LEFT JOIN users u ON f.uploaded_by = u.id
     LEFT JOIN users ap ON f.approved_by = ap.id
     WHERE f.doc_no = ?
     ORDER BY datetime(f.created_at) DESC`,
    [docNo]
  );

  if (!parent && !files.length) {
    return res.status(404).render('error', {
      title: 'Not found',
      message: 'No record or uploads for this Doc No.',
    });
  }

  const latestApproved = files.find((f) => f.approved_at) || null;
  const revisions = await db.all(
    `SELECT r.*, u.username AS approved_by_username
     FROM revision_control r
     LEFT JOIN users u ON r.approved_by_user_id = u.id
     WHERE r.doc_no = ?
     ORDER BY r.revision_no DESC, r.id DESC`,
    [docNo]
  );

  const APPROVER_ROLES_CONST = ['Admin', 'Quality Manager', 'Accountable Manager'];
  const canApprove =
    req.session &&
    req.session.roleName &&
    APPROVER_ROLES_CONST.includes(req.session.roleName);

  res.render('documents/detail', {
    title: `Controlled document — ${docNo}`,
    docNo,
    parent,
    files,
    latestApproved,
    revisions,
    canApprove,
  });
});

module.exports = router;
