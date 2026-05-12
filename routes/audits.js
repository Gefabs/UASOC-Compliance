'use strict';

const express = require('express');
const { body, param, validationResult } = require('express-validator');
const db = require('../db');
const { requireAuth, requireNotReadOnly } = require('./auth');

const router = express.Router();
router.use(requireAuth);

const TYPES = ['Internal', 'External', 'SACAA'];
const STATUSES = ['Open', 'In Progress', 'Closed'];

function flashRedirect(req, res, path, msg) {
  req.session.flash = { type: 'success', msg };
  res.redirect(path);
}

async function loadDocOptions() {
  return db.all(
    `SELECT doc_no FROM master_register
     UNION
     SELECT doc_no FROM sop_register
     ORDER BY doc_no`
  );
}

router.get('/', async (req, res) => {
  const q = (req.query.q || '').trim();
  const type = (req.query.type || '').trim();
  const status = (req.query.status || '').trim();
  let sql = 'SELECT * FROM audits WHERE 1=1';
  const params = [];
  if (q) {
    sql += ` AND (auditor LIKE ? OR scope LIKE ? OR findings_summary LIKE ? OR related_doc_no LIKE ?)`;
    const like = `%${q}%`;
    params.push(like, like, like, like);
  }
  if (type) {
    sql += ' AND audit_type = ?';
    params.push(type);
  }
  if (status) {
    sql += ' AND status = ?';
    params.push(status);
  }
  sql += ' ORDER BY audit_date DESC, id DESC';
  const rows = await db.all(sql, params);
  res.render('audits/list', {
    title: 'Audits',
    rows,
    q,
    type,
    status,
    types: TYPES,
    statuses: STATUSES,
  });
});

router.get('/new', requireNotReadOnly, async (req, res) => {
  const docOptions = await loadDocOptions();
  res.render('audits/form', {
    title: 'New — Audit',
    row: {},
    docOptions,
    types: TYPES,
    statuses: STATUSES,
    action: '/audits',
  });
});

router.post(
  '/',
  requireNotReadOnly,
  [body('audit_type').isIn(TYPES), body('status').isIn(STATUSES)],
  async (req, res) => {
    const docOptions = await loadDocOptions();
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).render('audits/form', {
        title: 'New — Audit',
        row: req.body,
        docOptions,
        types: TYPES,
        statuses: STATUSES,
        action: '/audits',
        errors: errors.array(),
      });
    }
    const r = await db.run(
      `INSERT INTO audits
       (audit_type, audit_date, auditor, scope, findings_summary, status,
        related_doc_no, closure_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        req.body.audit_type,
        req.body.audit_date?.trim() || null,
        req.body.auditor?.trim() || null,
        req.body.scope?.trim() || null,
        req.body.findings_summary?.trim() || null,
        req.body.status,
        req.body.related_doc_no?.trim() || null,
        req.body.closure_date?.trim() || null,
      ]
    );
    await db.logAudit({
      userId: req.session.userId,
      username: req.session.username,
      action: 'create',
      entity: 'Audit',
      recordId: r.lastID,
      details: { audit_type: req.body.audit_type, status: req.body.status },
    });
    flashRedirect(req, res, `/audits/${r.lastID}`, 'Audit created.');
  }
);

router.get('/:id', async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM audits WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  res.render('audits/detail', { title: `Audit #${row.id}`, row });
});

router.get('/:id/edit', requireNotReadOnly, async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM audits WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  const docOptions = await loadDocOptions();
  res.render('audits/form', {
    title: 'Edit — Audit',
    row,
    docOptions,
    types: TYPES,
    statuses: STATUSES,
    action: `/audits/${id}`,
  });
});

router.post(
  '/:id',
  requireNotReadOnly,
  [param('id').isInt(), body('audit_type').isIn(TYPES), body('status').isIn(STATUSES)],
  async (req, res) => {
    const id = Number(req.params.id);
    const existing = await db.get('SELECT * FROM audits WHERE id = ?', [id]);
    if (!existing) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
    const docOptions = await loadDocOptions();
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).render('audits/form', {
        title: 'Edit — Audit',
        row: { ...req.body, id },
        docOptions,
        types: TYPES,
        statuses: STATUSES,
        action: `/audits/${id}`,
        errors: errors.array(),
      });
    }
    await db.run(
      `UPDATE audits SET
        audit_type = ?, audit_date = ?, auditor = ?, scope = ?, findings_summary = ?,
        status = ?, related_doc_no = ?, closure_date = ?, updated_at = datetime('now')
       WHERE id = ?`,
      [
        req.body.audit_type,
        req.body.audit_date?.trim() || null,
        req.body.auditor?.trim() || null,
        req.body.scope?.trim() || null,
        req.body.findings_summary?.trim() || null,
        req.body.status,
        req.body.related_doc_no?.trim() || null,
        req.body.closure_date?.trim() || null,
        id,
      ]
    );
    await db.logAudit({
      userId: req.session.userId,
      username: req.session.username,
      action: 'update',
      entity: 'Audit',
      recordId: id,
      details: { status: req.body.status },
    });
    if (existing.status !== req.body.status) {
      await db.logAudit({
        userId: req.session.userId,
        username: req.session.username,
        action: 'status change',
        entity: 'Audit',
        recordId: id,
        details: { from: existing.status, to: req.body.status },
      });
    }
    flashRedirect(req, res, `/audits/${id}`, 'Saved.');
  }
);

router.post('/:id/delete', requireNotReadOnly, async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM audits WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  await db.run('DELETE FROM audits WHERE id = ?', [id]);
  await db.logAudit({
    userId: req.session.userId,
    username: req.session.username,
    action: 'delete',
    entity: 'Audit',
    recordId: id,
    details: { audit_type: row.audit_type },
  });
  flashRedirect(req, res, '/audits', 'Deleted.');
});

module.exports = router;
