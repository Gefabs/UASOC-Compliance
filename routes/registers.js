'use strict';

const express = require('express');
const { body, param, validationResult } = require('express-validator');
const db = require('../db');
const {
  requireAuth,
  requireNotReadOnly,
  APPROVER_ROLES,
  ARCHIVE_ROLES,
} = require('./auth');

const router = express.Router();
router.use(requireAuth);

const STATUSES = ['Draft', 'Active', 'Archived', 'Reference'];

async function loadDocNoOptions() {
  return db.all(
    `SELECT doc_no FROM master_register
     UNION
     SELECT doc_no FROM sop_register
     ORDER BY doc_no`
  );
}

function flashRedirect(req, res, path, msg) {
  req.session.flash = { type: 'success', msg };
  res.redirect(path);
}

/** ---------- Master Register ---------- */
router.get('/master', async (req, res) => {
  const q = (req.query.q || '').trim();
  const status = (req.query.status || '').trim();
  let sql =
    'SELECT * FROM master_register WHERE 1=1';
  const params = [];
  if (q) {
    sql += ' AND (doc_no LIKE ? OR title LIKE ? OR notes LIKE ?)';
    const like = `%${q}%`;
    params.push(like, like, like);
  }
  if (status && STATUSES.includes(status)) {
    sql += ' AND status = ?';
    params.push(status);
  }
  sql += ' ORDER BY doc_no';
  const rows = await db.all(sql, params);
  res.render('registers/master/list', {
    title: 'Master Register',
    rows,
    q,
    status,
    statuses: STATUSES,
  });
});

router.get('/master/new', requireNotReadOnly, (req, res) => {
  res.render('registers/master/form', {
    title: 'New — Master Register',
    row: {},
    action: '/registers/master',
    methodDesc: 'create',
  });
});

router.post(
  '/master',
  requireNotReadOnly,
  [
    body('doc_no').trim().notEmpty(),
    body('title').trim().notEmpty(),
    body('status').isIn(STATUSES),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).render('registers/master/form', {
        title: 'New — Master Register',
        row: req.body,
        action: '/registers/master',
        methodDesc: 'create',
        errors: errors.array(),
      });
    }
    const docNo = req.body.doc_no.trim();
    const unique = await db.isDocNoUniqueGlobally(docNo);
    if (!unique) {
      return res.status(400).render('registers/master/form', {
        title: 'New — Master Register',
        row: req.body,
        action: '/registers/master',
        methodDesc: 'create',
        errors: [{ msg: 'Doc No already exists (Master or SOP Register).' }],
      });
    }
    const r = await db.run(
      `INSERT INTO master_register
       (doc_no, title, document_type, status, issue_date, review_due_date, accountable_manager, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        docNo,
        req.body.title.trim(),
        req.body.document_type?.trim() || null,
        req.body.status,
        req.body.issue_date?.trim() || null,
        req.body.review_due_date?.trim() || null,
        req.body.accountable_manager?.trim() || null,
        req.body.notes?.trim() || null,
      ]
    );
    await db.logAudit({
      userId: req.session.userId,
      username: req.session.username,
      action: 'create',
      entity: 'Master Register',
      recordId: r.lastID,
      details: { doc_no: docNo },
    });
    flashRedirect(req, res, `/registers/master/${r.lastID}`, 'Master Register entry created.');
  }
);

router.get('/master/:id', async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM master_register WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  res.render('registers/master/detail', { title: `Master Register — ${row.doc_no}`, row });
});

router.get('/master/:id/edit', requireNotReadOnly, async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM master_register WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  res.render('registers/master/form', {
    title: `Edit — Master Register`,
    row,
    action: `/registers/master/${id}`,
    methodDesc: 'update',
  });
});

router.post(
  '/master/:id',
  requireNotReadOnly,
  [
    param('id').isInt(),
    body('doc_no').trim().notEmpty(),
    body('title').trim().notEmpty(),
    body('status').isIn(STATUSES),
  ],
  async (req, res) => {
    const id = Number(req.params.id);
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).render('registers/master/form', {
        title: 'Edit — Master Register',
        row: { ...req.body, id },
        action: `/registers/master/${id}`,
        methodDesc: 'update',
        errors: errors.array(),
      });
    }
    const existing = await db.get('SELECT id, status FROM master_register WHERE id = ?', [id]);
    if (!existing) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
    if (
      req.body.status === 'Archived' &&
      existing.status !== 'Archived' &&
      !ARCHIVE_ROLES.includes(req.session.roleName)
    ) {
      return res.status(403).render('registers/master/form', {
        title: 'Edit — Master Register',
        row: { ...req.body, id },
        action: `/registers/master/${id}`,
        methodDesc: 'update',
        errors: [{ msg: 'Your role cannot archive documents.' }],
      });
    }
    const docNo = req.body.doc_no.trim();
    const unique = await db.isDocNoUniqueGlobally(docNo, { excludeMasterId: id });
    if (!unique) {
      return res.status(400).render('registers/master/form', {
        title: 'Edit — Master Register',
        row: { ...req.body, id },
        action: `/registers/master/${id}`,
        methodDesc: 'update',
        errors: [{ msg: 'Doc No already exists (Master or SOP Register).' }],
      });
    }
    await db.run(
      `UPDATE master_register SET
        doc_no = ?, title = ?, document_type = ?, status = ?, issue_date = ?, review_due_date = ?,
        accountable_manager = ?, notes = ?, updated_at = datetime('now')
       WHERE id = ?`,
      [
        docNo,
        req.body.title.trim(),
        req.body.document_type?.trim() || null,
        req.body.status,
        req.body.issue_date?.trim() || null,
        req.body.review_due_date?.trim() || null,
        req.body.accountable_manager?.trim() || null,
        req.body.notes?.trim() || null,
        id,
      ]
    );
    await db.logAudit({
      userId: req.session.userId,
      username: req.session.username,
      action: 'update',
      entity: 'Master Register',
      recordId: id,
      details: { doc_no: docNo },
    });
    if (existing.status !== req.body.status) {
      await db.logAudit({
        userId: req.session.userId,
        username: req.session.username,
        action: 'status change',
        entity: 'Master Register',
        recordId: id,
        details: { from: existing.status, to: req.body.status },
      });
    }
    flashRedirect(req, res, `/registers/master/${id}`, 'Saved.');
  }
);

router.post('/master/:id/delete', requireNotReadOnly, async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM master_register WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  await db.run('DELETE FROM master_register WHERE id = ?', [id]);
  await db.logAudit({
    userId: req.session.userId,
    username: req.session.username,
    action: 'delete',
    entity: 'Master Register',
    recordId: id,
    details: { doc_no: row.doc_no },
  });
  flashRedirect(req, res, '/registers/master', 'Deleted.');
});

/** ---------- SOP Register ---------- */
router.get('/sop', async (req, res) => {
  const q = (req.query.q || '').trim();
  const status = (req.query.status || '').trim();
  let sql = 'SELECT * FROM sop_register WHERE 1=1';
  const params = [];
  if (q) {
    sql += ' AND (doc_no LIKE ? OR sop_title LIKE ? OR department LIKE ? OR notes LIKE ?)';
    const like = `%${q}%`;
    params.push(like, like, like, like);
  }
  if (status && STATUSES.includes(status)) {
    sql += ' AND status = ?';
    params.push(status);
  }
  sql += ' ORDER BY doc_no';
  const rows = await db.all(sql, params);
  res.render('registers/sop/list', {
    title: 'SOP Register',
    rows,
    q,
    status,
    statuses: STATUSES,
  });
});

router.get('/sop/new', requireNotReadOnly, (req, res) => {
  res.render('registers/sop/form', {
    title: 'New — SOP Register',
    row: {},
    action: '/registers/sop',
    methodDesc: 'create',
  });
});

router.post(
  '/sop',
  requireNotReadOnly,
  [
    body('doc_no').trim().notEmpty(),
    body('sop_title').trim().notEmpty(),
    body('status').isIn(STATUSES),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).render('registers/sop/form', {
        title: 'New — SOP Register',
        row: req.body,
        action: '/registers/sop',
        methodDesc: 'create',
        errors: errors.array(),
      });
    }
    const docNo = req.body.doc_no.trim();
    const unique = await db.isDocNoUniqueGlobally(docNo);
    if (!unique) {
      return res.status(400).render('registers/sop/form', {
        title: 'New — SOP Register',
        row: req.body,
        action: '/registers/sop',
        methodDesc: 'create',
        errors: [{ msg: 'Doc No already exists (Master or SOP Register).' }],
      });
    }
    const r = await db.run(
      `INSERT INTO sop_register
       (doc_no, sop_title, department, status, version, effective_date, review_due_date, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        docNo,
        req.body.sop_title.trim(),
        req.body.department?.trim() || null,
        req.body.status,
        req.body.version?.trim() || null,
        req.body.effective_date?.trim() || null,
        req.body.review_due_date?.trim() || null,
        req.body.notes?.trim() || null,
      ]
    );
    await db.logAudit({
      userId: req.session.userId,
      username: req.session.username,
      action: 'create',
      entity: 'SOP Register',
      recordId: r.lastID,
      details: { doc_no: docNo },
    });
    flashRedirect(req, res, `/registers/sop/${r.lastID}`, 'SOP Register entry created.');
  }
);

router.get('/sop/:id', async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM sop_register WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  res.render('registers/sop/detail', { title: `SOP Register — ${row.doc_no}`, row });
});

router.get('/sop/:id/edit', requireNotReadOnly, async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM sop_register WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  res.render('registers/sop/form', {
    title: 'Edit — SOP Register',
    row,
    action: `/registers/sop/${id}`,
    methodDesc: 'update',
  });
});

router.post(
  '/sop/:id',
  requireNotReadOnly,
  [
    param('id').isInt(),
    body('doc_no').trim().notEmpty(),
    body('sop_title').trim().notEmpty(),
    body('status').isIn(STATUSES),
  ],
  async (req, res) => {
    const id = Number(req.params.id);
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).render('registers/sop/form', {
        title: 'Edit — SOP Register',
        row: { ...req.body, id },
        action: `/registers/sop/${id}`,
        methodDesc: 'update',
        errors: errors.array(),
      });
    }
    const existing = await db.get('SELECT id, status FROM sop_register WHERE id = ?', [id]);
    if (!existing) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
    if (
      req.body.status === 'Archived' &&
      existing.status !== 'Archived' &&
      !ARCHIVE_ROLES.includes(req.session.roleName)
    ) {
      return res.status(403).render('registers/sop/form', {
        title: 'Edit — SOP Register',
        row: { ...req.body, id },
        action: `/registers/sop/${id}`,
        methodDesc: 'update',
        errors: [{ msg: 'Your role cannot archive documents.' }],
      });
    }
    const docNo = req.body.doc_no.trim();
    const unique = await db.isDocNoUniqueGlobally(docNo, { excludeSopId: id });
    if (!unique) {
      return res.status(400).render('registers/sop/form', {
        title: 'Edit — SOP Register',
        row: { ...req.body, id },
        action: `/registers/sop/${id}`,
        methodDesc: 'update',
        errors: [{ msg: 'Doc No already exists (Master or SOP Register).' }],
      });
    }
    await db.run(
      `UPDATE sop_register SET
        doc_no = ?, sop_title = ?, department = ?, status = ?, version = ?, effective_date = ?,
        review_due_date = ?, notes = ?, updated_at = datetime('now')
       WHERE id = ?`,
      [
        docNo,
        req.body.sop_title.trim(),
        req.body.department?.trim() || null,
        req.body.status,
        req.body.version?.trim() || null,
        req.body.effective_date?.trim() || null,
        req.body.review_due_date?.trim() || null,
        req.body.notes?.trim() || null,
        id,
      ]
    );
    await db.logAudit({
      userId: req.session.userId,
      username: req.session.username,
      action: 'update',
      entity: 'SOP Register',
      recordId: id,
      details: { doc_no: docNo },
    });
    if (existing.status !== req.body.status) {
      await db.logAudit({
        userId: req.session.userId,
        username: req.session.username,
        action: 'status change',
        entity: 'SOP Register',
        recordId: id,
        details: { from: existing.status, to: req.body.status },
      });
    }
    flashRedirect(req, res, `/registers/sop/${id}`, 'Saved.');
  }
);

router.post('/sop/:id/delete', requireNotReadOnly, async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM sop_register WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  await db.run('DELETE FROM sop_register WHERE id = ?', [id]);
  await db.logAudit({
    userId: req.session.userId,
    username: req.session.username,
    action: 'delete',
    entity: 'SOP Register',
    recordId: id,
    details: { doc_no: row.doc_no },
  });
  flashRedirect(req, res, '/registers/sop', 'Deleted.');
});

/** ---------- Revision Control ---------- */
router.get('/revision', async (req, res) => {
  const q = (req.query.q || '').trim();
  const status = (req.query.status || '').trim();
  let sql = `SELECT r.*, u.username AS approved_by_username
             FROM revision_control r
             LEFT JOIN users u ON r.approved_by_user_id = u.id
             WHERE 1=1`;
  const params = [];
  if (q) {
    sql += ' AND (r.doc_no LIKE ? OR r.revision_no LIKE ? OR r.change_summary LIKE ?)';
    const like = `%${q}%`;
    params.push(like, like, like);
  }
  if (status) {
    sql += ' AND r.status = ?';
    params.push(status);
  }
  sql += ' ORDER BY r.doc_no, r.revision_no';
  const rows = await db.all(sql, params);
  res.render('registers/revision/list', {
    title: 'Revision Control',
    rows,
    q,
    status,
    statuses: STATUSES,
  });
});

router.get('/revision/new', requireNotReadOnly, async (req, res) => {
  const docOptions = await loadDocNoOptions();
  res.render('registers/revision/form', {
    title: 'New — Revision Control',
    row: {},
    docOptions,
    action: '/registers/revision',
    methodDesc: 'create',
  });
});

router.post(
  '/revision',
  requireNotReadOnly,
  [
    body('doc_no').trim().notEmpty(),
    body('revision_no').trim().notEmpty(),
    body('status').isIn(STATUSES),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      const docOptions = await loadDocNoOptions();
      return res.status(400).render('registers/revision/form', {
        title: 'New — Revision Control',
        row: req.body,
        docOptions,
        action: '/registers/revision',
        methodDesc: 'create',
        errors: errors.array(),
      });
    }
    const docNo = req.body.doc_no.trim();
    const exists = await db.docNoExists(docNo);
    if (!exists) {
      const docOptions = await loadDocNoOptions();
      return res.status(400).render('registers/revision/form', {
        title: 'New — Revision Control',
        row: req.body,
        docOptions,
        action: '/registers/revision',
        methodDesc: 'create',
        errors: [{ msg: 'Doc No must exist in Master Register or SOP Register.' }],
      });
    }
    const duplicate = await db.get(
      'SELECT id FROM revision_control WHERE doc_no = ? AND revision_no = ?',
      [docNo, req.body.revision_no.trim()]
    );
    if (duplicate) {
      const docOptions = await loadDocNoOptions();
      return res.status(400).render('registers/revision/form', {
        title: 'New — Revision Control',
        row: req.body,
        docOptions,
        action: '/registers/revision',
        methodDesc: 'create',
        errors: [{ msg: 'Revision number already exists for this Doc No.' }],
      });
    }
    let approvedBy = null;
    if (req.body.status === 'Active') {
      if (!APPROVER_ROLES.includes(req.session.roleName)) {
        const docOptions = await loadDocNoOptions();
        return res.status(403).render('registers/revision/form', {
          title: 'New — Revision Control',
          row: req.body,
          docOptions,
          action: '/registers/revision',
          methodDesc: 'create',
          errors: [{ msg: 'Your role cannot set status to Active (approval).' }],
        });
      }
      approvedBy = req.session.userId;
    }
    const r = await db.run(
      `INSERT INTO revision_control
       (doc_no, revision_no, revision_date, change_summary, status, approved_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        docNo,
        req.body.revision_no.trim(),
        req.body.revision_date?.trim() || null,
        req.body.change_summary?.trim() || null,
        req.body.status,
        approvedBy,
      ]
    );
    await db.logAudit({
      userId: req.session.userId,
      username: req.session.username,
      action: 'create',
      entity: 'Revision Control',
      recordId: r.lastID,
      details: { doc_no: docNo, revision_no: req.body.revision_no.trim() },
    });
    if (approvedBy) {
      await db.logAudit({
        userId: req.session.userId,
        username: req.session.username,
        action: 'approval',
        entity: 'Revision Control',
        recordId: r.lastID,
        details: { doc_no: docNo },
      });
    }
    flashRedirect(req, res, `/registers/revision/${r.lastID}`, 'Revision created.');
  }
);

router.get('/revision/:id', async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get(
    `SELECT r.*, u.username AS approved_by_username
     FROM revision_control r
     LEFT JOIN users u ON r.approved_by_user_id = u.id
     WHERE r.id = ?`,
    [id]
  );
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  res.render('registers/revision/detail', { title: `Revision Control — ${row.doc_no}`, row });
});

router.get('/revision/:id/edit', requireNotReadOnly, async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM revision_control WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  const docOptions = await loadDocNoOptions();
  res.render('registers/revision/form', {
    title: 'Edit — Revision Control',
    row,
    docOptions,
    action: `/registers/revision/${id}`,
    methodDesc: 'update',
  });
});

router.post(
  '/revision/:id',
  requireNotReadOnly,
  [
    param('id').isInt(),
    body('doc_no').trim().notEmpty(),
    body('revision_no').trim().notEmpty(),
    body('status').isIn(STATUSES),
  ],
  async (req, res) => {
    const id = Number(req.params.id);
    const errors = validationResult(req);
    const docOptions = await loadDocNoOptions();
    if (!errors.isEmpty()) {
      return res.status(400).render('registers/revision/form', {
        title: 'Edit — Revision Control',
        row: { ...req.body, id },
        docOptions,
        action: `/registers/revision/${id}`,
        methodDesc: 'update',
        errors: errors.array(),
      });
    }
    const existing = await db.get('SELECT * FROM revision_control WHERE id = ?', [id]);
    if (!existing) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
    const docNo = req.body.doc_no.trim();
    const exists = await db.docNoExists(docNo);
    if (!exists) {
      return res.status(400).render('registers/revision/form', {
        title: 'Edit — Revision Control',
        row: { ...req.body, id },
        docOptions,
        action: `/registers/revision/${id}`,
        methodDesc: 'update',
        errors: [{ msg: 'Doc No must exist in Master Register or SOP Register.' }],
      });
    }
    const dup = await db.get(
      'SELECT id FROM revision_control WHERE doc_no = ? AND revision_no = ? AND id != ?',
      [docNo, req.body.revision_no.trim(), id]
    );
    if (dup) {
      return res.status(400).render('registers/revision/form', {
        title: 'Edit — Revision Control',
        row: { ...req.body, id },
        docOptions,
        action: `/registers/revision/${id}`,
        methodDesc: 'update',
        errors: [{ msg: 'Revision number already exists for this Doc No.' }],
      });
    }
    let approvedBy = existing.approved_by_user_id;
    if (req.body.status === 'Active' && existing.status !== 'Active') {
      if (!APPROVER_ROLES.includes(req.session.roleName)) {
        return res.status(403).render('registers/revision/form', {
          title: 'Edit — Revision Control',
          row: { ...req.body, id },
          docOptions,
          action: `/registers/revision/${id}`,
          methodDesc: 'update',
          errors: [{ msg: 'Your role cannot approve (set Active).' }],
        });
      }
      approvedBy = req.session.userId;
    }
    await db.run(
      `UPDATE revision_control SET
        doc_no = ?, revision_no = ?, revision_date = ?, change_summary = ?, status = ?,
        approved_by_user_id = ?, updated_at = datetime('now')
       WHERE id = ?`,
      [
        docNo,
        req.body.revision_no.trim(),
        req.body.revision_date?.trim() || null,
        req.body.change_summary?.trim() || null,
        req.body.status,
        approvedBy,
        id,
      ]
    );
    await db.logAudit({
      userId: req.session.userId,
      username: req.session.username,
      action: 'update',
      entity: 'Revision Control',
      recordId: id,
      details: { doc_no: docNo },
    });
    if (req.body.status === 'Active' && existing.status !== 'Active') {
      await db.logAudit({
        userId: req.session.userId,
        username: req.session.username,
        action: 'approval',
        entity: 'Revision Control',
        recordId: id,
        details: { doc_no: docNo },
      });
    }
    flashRedirect(req, res, `/registers/revision/${id}`, 'Saved.');
  }
);

router.post('/revision/:id/delete', requireNotReadOnly, async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM revision_control WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  await db.run('DELETE FROM revision_control WHERE id = ?', [id]);
  await db.logAudit({
    userId: req.session.userId,
    username: req.session.username,
    action: 'delete',
    entity: 'Revision Control',
    recordId: id,
    details: { doc_no: row.doc_no },
  });
  flashRedirect(req, res, '/registers/revision', 'Deleted.');
});

/** ---------- Distribution Register ---------- */
router.get('/distribution', async (req, res) => {
  const q = (req.query.q || '').trim();
  let sql = 'SELECT * FROM distribution_register WHERE 1=1';
  const params = [];
  if (q) {
    sql += ' AND (doc_no LIKE ? OR distributed_to LIKE ? OR notes LIKE ?)';
    const like = `%${q}%`;
    params.push(like, like, like);
  }
  sql += ' ORDER BY doc_no, distribution_date DESC';
  const rows = await db.all(sql, params);
  res.render('registers/distribution/list', { title: 'Distribution Register', rows, q });
});

router.get('/distribution/new', requireNotReadOnly, async (req, res) => {
  const docOptions = await loadDocNoOptions();
  res.render('registers/distribution/form', {
    title: 'New — Distribution Register',
    row: {},
    docOptions,
    action: '/registers/distribution',
    methodDesc: 'create',
  });
});

router.post(
  '/distribution',
  requireNotReadOnly,
  [body('doc_no').trim().notEmpty(), body('distributed_to').trim().notEmpty()],
  async (req, res) => {
    const errors = validationResult(req);
    const docOptions = await loadDocNoOptions();
    if (!errors.isEmpty()) {
      return res.status(400).render('registers/distribution/form', {
        title: 'New — Distribution Register',
        row: req.body,
        docOptions,
        action: '/registers/distribution',
        methodDesc: 'create',
        errors: errors.array(),
      });
    }
    const docNo = req.body.doc_no.trim();
    const exists = await db.docNoExists(docNo);
    if (!exists) {
      return res.status(400).render('registers/distribution/form', {
        title: 'New — Distribution Register',
        row: req.body,
        docOptions,
        action: '/registers/distribution',
        methodDesc: 'create',
        errors: [{ msg: 'Doc No must exist in Master Register or SOP Register.' }],
      });
    }
    const r = await db.run(
      `INSERT INTO distribution_register
       (doc_no, distributed_to, role_or_person, distribution_date, acknowledgment_required, notes)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        docNo,
        req.body.distributed_to.trim(),
        req.body.role_or_person?.trim() || null,
        req.body.distribution_date?.trim() || null,
        req.body.acknowledgment_required === '1' || req.body.acknowledgment_required === 'on' ? 1 : 0,
        req.body.notes?.trim() || null,
      ]
    );
    await db.logAudit({
      userId: req.session.userId,
      username: req.session.username,
      action: 'create',
      entity: 'Distribution Register',
      recordId: r.lastID,
      details: { doc_no: docNo },
    });
    flashRedirect(req, res, `/registers/distribution/${r.lastID}`, 'Distribution recorded.');
  }
);

router.get('/distribution/:id', async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM distribution_register WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  res.render('registers/distribution/detail', {
    title: `Distribution Register — ${row.doc_no}`,
    row,
  });
});

router.get('/distribution/:id/edit', requireNotReadOnly, async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM distribution_register WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  const docOptions = await loadDocNoOptions();
  res.render('registers/distribution/form', {
    title: 'Edit — Distribution Register',
    row,
    docOptions,
    action: `/registers/distribution/${id}`,
    methodDesc: 'update',
  });
});

router.post(
  '/distribution/:id',
  requireNotReadOnly,
  [param('id').isInt(), body('doc_no').trim().notEmpty(), body('distributed_to').trim().notEmpty()],
  async (req, res) => {
    const id = Number(req.params.id);
    const errors = validationResult(req);
    const docOptions = await loadDocNoOptions();
    if (!errors.isEmpty()) {
      return res.status(400).render('registers/distribution/form', {
        title: 'Edit — Distribution Register',
        row: { ...req.body, id },
        docOptions,
        action: `/registers/distribution/${id}`,
        methodDesc: 'update',
        errors: errors.array(),
      });
    }
    const existing = await db.get('SELECT id FROM distribution_register WHERE id = ?', [id]);
    if (!existing) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
    const docNo = req.body.doc_no.trim();
    const exists = await db.docNoExists(docNo);
    if (!exists) {
      return res.status(400).render('registers/distribution/form', {
        title: 'Edit — Distribution Register',
        row: { ...req.body, id },
        docOptions,
        action: `/registers/distribution/${id}`,
        methodDesc: 'update',
        errors: [{ msg: 'Doc No must exist in Master Register or SOP Register.' }],
      });
    }
    await db.run(
      `UPDATE distribution_register SET
        doc_no = ?, distributed_to = ?, role_or_person = ?, distribution_date = ?,
        acknowledgment_required = ?, notes = ?, updated_at = datetime('now')
       WHERE id = ?`,
      [
        docNo,
        req.body.distributed_to.trim(),
        req.body.role_or_person?.trim() || null,
        req.body.distribution_date?.trim() || null,
        req.body.acknowledgment_required === '1' || req.body.acknowledgment_required === 'on' ? 1 : 0,
        req.body.notes?.trim() || null,
        id,
      ]
    );
    await db.logAudit({
      userId: req.session.userId,
      username: req.session.username,
      action: 'update',
      entity: 'Distribution Register',
      recordId: id,
      details: { doc_no: docNo },
    });
    flashRedirect(req, res, `/registers/distribution/${id}`, 'Saved.');
  }
);

router.post('/distribution/:id/delete', requireNotReadOnly, async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM distribution_register WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  await db.run('DELETE FROM distribution_register WHERE id = ?', [id]);
  await db.logAudit({
    userId: req.session.userId,
    username: req.session.username,
    action: 'delete',
    entity: 'Distribution Register',
    recordId: id,
    details: { doc_no: row.doc_no },
  });
  flashRedirect(req, res, '/registers/distribution', 'Deleted.');
});

/** ---------- Forms & Appendices ---------- */
const ITEM_TYPES = ['Form', 'Appendix'];

router.get('/forms', async (req, res) => {
  const q = (req.query.q || '').trim();
  const status = (req.query.status || '').trim();
  let sql = 'SELECT * FROM forms_appendices WHERE 1=1';
  const params = [];
  if (q) {
    sql += ' AND (doc_no LIKE ? OR title LIKE ? OR reference LIKE ? OR notes LIKE ?)';
    const like = `%${q}%`;
    params.push(like, like, like, like);
  }
  if (status && STATUSES.includes(status)) {
    sql += ' AND status = ?';
    params.push(status);
  }
  sql += ' ORDER BY doc_no, item_type, title';
  const rows = await db.all(sql, params);
  res.render('registers/forms/list', {
    title: 'Forms & Appendices',
    rows,
    q,
    status,
    statuses: STATUSES,
  });
});

router.get('/forms/new', requireNotReadOnly, async (req, res) => {
  const docOptions = await loadDocNoOptions();
  res.render('registers/forms/form', {
    title: 'New — Forms & Appendices',
    row: {},
    docOptions,
    itemTypes: ITEM_TYPES,
    action: '/registers/forms',
    methodDesc: 'create',
  });
});

router.post(
  '/forms',
  requireNotReadOnly,
  [
    body('doc_no').trim().notEmpty(),
    body('title').trim().notEmpty(),
    body('item_type').isIn(ITEM_TYPES),
    body('status').isIn(STATUSES),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    const docOptions = await loadDocNoOptions();
    if (!errors.isEmpty()) {
      return res.status(400).render('registers/forms/form', {
        title: 'New — Forms & Appendices',
        row: req.body,
        docOptions,
        itemTypes: ITEM_TYPES,
        action: '/registers/forms',
        methodDesc: 'create',
        errors: errors.array(),
      });
    }
    const docNo = req.body.doc_no.trim();
    const exists = await db.docNoExists(docNo);
    if (!exists) {
      return res.status(400).render('registers/forms/form', {
        title: 'New — Forms & Appendices',
        row: req.body,
        docOptions,
        itemTypes: ITEM_TYPES,
        action: '/registers/forms',
        methodDesc: 'create',
        errors: [{ msg: 'Doc No must exist in Master Register or SOP Register.' }],
      });
    }
    const r = await db.run(
      `INSERT INTO forms_appendices
       (doc_no, item_type, reference, title, status, notes)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        docNo,
        req.body.item_type,
        req.body.reference?.trim() || null,
        req.body.title.trim(),
        req.body.status,
        req.body.notes?.trim() || null,
      ]
    );
    await db.logAudit({
      userId: req.session.userId,
      username: req.session.username,
      action: 'create',
      entity: 'Forms & Appendices',
      recordId: r.lastID,
      details: { doc_no: docNo },
    });
    flashRedirect(req, res, `/registers/forms/${r.lastID}`, 'Item created.');
  }
);

router.get('/forms/:id', async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM forms_appendices WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  res.render('registers/forms/detail', {
    title: `Forms & Appendices — ${row.doc_no}`,
    row,
  });
});

router.get('/forms/:id/edit', requireNotReadOnly, async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM forms_appendices WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  const docOptions = await loadDocNoOptions();
  res.render('registers/forms/form', {
    title: 'Edit — Forms & Appendices',
    row,
    docOptions,
    itemTypes: ITEM_TYPES,
    action: `/registers/forms/${id}`,
    methodDesc: 'update',
  });
});

router.post(
  '/forms/:id',
  requireNotReadOnly,
  [
    param('id').isInt(),
    body('doc_no').trim().notEmpty(),
    body('title').trim().notEmpty(),
    body('item_type').isIn(ITEM_TYPES),
    body('status').isIn(STATUSES),
  ],
  async (req, res) => {
    const id = Number(req.params.id);
    const errors = validationResult(req);
    const docOptions = await loadDocNoOptions();
    if (!errors.isEmpty()) {
      return res.status(400).render('registers/forms/form', {
        title: 'Edit — Forms & Appendices',
        row: { ...req.body, id },
        docOptions,
        itemTypes: ITEM_TYPES,
        action: `/registers/forms/${id}`,
        methodDesc: 'update',
        errors: errors.array(),
      });
    }
    const existing = await db.get('SELECT * FROM forms_appendices WHERE id = ?', [id]);
    if (!existing) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
    const docNo = req.body.doc_no.trim();
    const exists = await db.docNoExists(docNo);
    if (!exists) {
      return res.status(400).render('registers/forms/form', {
        title: 'Edit — Forms & Appendices',
        row: { ...req.body, id },
        docOptions,
        itemTypes: ITEM_TYPES,
        action: `/registers/forms/${id}`,
        methodDesc: 'update',
        errors: [{ msg: 'Doc No must exist in Master Register or SOP Register.' }],
      });
    }
    if (req.body.status === 'Archived' && existing.status !== 'Archived') {
      if (!ARCHIVE_ROLES.includes(req.session.roleName)) {
        return res.status(403).render('registers/forms/form', {
          title: 'Edit — Forms & Appendices',
          row: { ...req.body, id },
          docOptions,
          itemTypes: ITEM_TYPES,
          action: `/registers/forms/${id}`,
          methodDesc: 'update',
          errors: [{ msg: 'Your role cannot archive.' }],
        });
      }
    }
    await db.run(
      `UPDATE forms_appendices SET
        doc_no = ?, item_type = ?, reference = ?, title = ?, status = ?, notes = ?, updated_at = datetime('now')
       WHERE id = ?`,
      [
        docNo,
        req.body.item_type,
        req.body.reference?.trim() || null,
        req.body.title.trim(),
        req.body.status,
        req.body.notes?.trim() || null,
        id,
      ]
    );
    await db.logAudit({
      userId: req.session.userId,
      username: req.session.username,
      action: 'update',
      entity: 'Forms & Appendices',
      recordId: id,
      details: { doc_no: docNo },
    });
    if (req.body.status !== existing.status) {
      await db.logAudit({
        userId: req.session.userId,
        username: req.session.username,
        action: 'status change',
        entity: 'Forms & Appendices',
        recordId: id,
        details: { from: existing.status, to: req.body.status },
      });
    }
    flashRedirect(req, res, `/registers/forms/${id}`, 'Saved.');
  }
);

router.post('/forms/:id/delete', requireNotReadOnly, async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM forms_appendices WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  await db.run('DELETE FROM forms_appendices WHERE id = ?', [id]);
  await db.logAudit({
    userId: req.session.userId,
    username: req.session.username,
    action: 'delete',
    entity: 'Forms & Appendices',
    recordId: id,
    details: { doc_no: row.doc_no },
  });
  flashRedirect(req, res, '/registers/forms', 'Deleted.');
});

module.exports = router;
