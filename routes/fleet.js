'use strict';

const express = require('express');
const { body, param, validationResult } = require('express-validator');
const db = require('../db');
const { requireAuth, requireNotReadOnly } = require('./auth');
const { retentionUntilForOperationalStatus } = require('../lib/retention');

const router = express.Router();
router.use(requireAuth);

const STATUSES = ['Active', 'Inactive', 'Suspended'];

function flashRedirect(req, res, path, msg) {
  req.session.flash = { type: 'success', msg };
  res.redirect(path);
}

router.get('/', async (req, res) => {
  const q = (req.query.q || '').trim();
  const status = (req.query.status || '').trim();
  let sql = 'SELECT * FROM rpas_aircraft WHERE 1=1';
  const params = [];
  if (q) {
    sql += ` AND (registration_number LIKE ? OR serial_number LIKE ? OR make_model LIKE ?)`;
    const like = `%${q}%`;
    params.push(like, like, like);
  }
  if (status) {
    sql += ' AND status = ?';
    params.push(status);
  }
  sql += ' ORDER BY registration_number';
  const rows = await db.all(sql, params);
  res.render('fleet/list', {
    title: 'RPAS Fleet',
    rows,
    q,
    status,
    statuses: STATUSES,
  });
});

router.get('/new', requireNotReadOnly, (req, res) => {
  res.render('fleet/form', {
    title: 'New — Aircraft',
    row: {},
    statuses: STATUSES,
    action: '/fleet',
  });
});

router.post(
  '/',
  requireNotReadOnly,
  [
    body('registration_number').trim().notEmpty(),
    body('status').isIn(STATUSES),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).render('fleet/form', {
        title: 'New — Aircraft',
        row: req.body,
        statuses: STATUSES,
        action: '/fleet',
        errors: errors.array(),
      });
    }
    const reg = req.body.registration_number.trim();
    const dup = await db.get(
      'SELECT id FROM rpas_aircraft WHERE registration_number = ?',
      [reg]
    );
    if (dup) {
      return res.status(400).render('fleet/form', {
        title: 'New — Aircraft',
        row: req.body,
        statuses: STATUSES,
        action: '/fleet',
        errors: [{ msg: 'Registration number already exists.' }],
      });
    }
    const retentionUntil = retentionUntilForOperationalStatus(req.body.status);
    const r = await db.run(
      `INSERT INTO rpas_aircraft
       (registration_number, serial_number, make_model, category, status,
        total_flight_hours, last_service_date, next_service_due, notes, retention_until)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        reg,
        req.body.serial_number?.trim() || null,
        req.body.make_model?.trim() || null,
        req.body.category?.trim() || null,
        req.body.status,
        Number(req.body.total_flight_hours) || 0,
        req.body.last_service_date?.trim() || null,
        req.body.next_service_due?.trim() || null,
        req.body.notes?.trim() || null,
        retentionUntil,
      ]
    );
    await db.logAudit({
      userId: req.session.userId,
      username: req.session.username,
      action: 'create',
      entity: 'RPAS Aircraft',
      recordId: r.lastID,
      details: { registration_number: reg, retention_until: retentionUntil },
    });
    flashRedirect(req, res, `/fleet/${r.lastID}`, 'Aircraft added.');
  }
);

router.get('/:id', async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM rpas_aircraft WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  const flights = await db.all(
    `SELECT f.id, f.flight_date, f.outcome, f.incident_flag, f.flight_duration,
            p.full_name AS pilot_name
     FROM flight_logs f
     LEFT JOIN personnel p ON f.pilot_id = p.id
     WHERE f.aircraft_id = ?
     ORDER BY f.flight_date DESC LIMIT 50`,
    [id]
  );
  res.render('fleet/detail', {
    title: `Aircraft — ${row.registration_number}`,
    row,
    flights,
  });
});

router.get('/:id/edit', requireNotReadOnly, async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM rpas_aircraft WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  res.render('fleet/form', {
    title: 'Edit — Aircraft',
    row,
    statuses: STATUSES,
    action: `/fleet/${id}`,
  });
});

router.post(
  '/:id',
  requireNotReadOnly,
  [
    param('id').isInt(),
    body('registration_number').trim().notEmpty(),
    body('status').isIn(STATUSES),
  ],
  async (req, res) => {
    const id = Number(req.params.id);
    const prev = await db.get('SELECT * FROM rpas_aircraft WHERE id = ?', [id]);
    if (!prev) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).render('fleet/form', {
        title: 'Edit — Aircraft',
        row: { ...req.body, id },
        statuses: STATUSES,
        action: `/fleet/${id}`,
        errors: errors.array(),
      });
    }
    const reg = req.body.registration_number.trim();
    const dup = await db.get(
      'SELECT id FROM rpas_aircraft WHERE registration_number = ? AND id != ?',
      [reg, id]
    );
    if (dup) {
      return res.status(400).render('fleet/form', {
        title: 'Edit — Aircraft',
        row: { ...req.body, id },
        statuses: STATUSES,
        action: `/fleet/${id}`,
        errors: [{ msg: 'Registration number already in use.' }],
      });
    }
    const retentionUntil = retentionUntilForOperationalStatus(req.body.status);
    await db.run(
      `UPDATE rpas_aircraft SET
        registration_number = ?, serial_number = ?, make_model = ?, category = ?,
        status = ?, total_flight_hours = ?, last_service_date = ?, next_service_due = ?,
        notes = ?, retention_until = ?, updated_at = datetime('now')
       WHERE id = ?`,
      [
        reg,
        req.body.serial_number?.trim() || null,
        req.body.make_model?.trim() || null,
        req.body.category?.trim() || null,
        req.body.status,
        Number(req.body.total_flight_hours) || 0,
        req.body.last_service_date?.trim() || null,
        req.body.next_service_due?.trim() || null,
        req.body.notes?.trim() || null,
        retentionUntil,
        id,
      ]
    );
    await db.logAudit({
      userId: req.session.userId,
      username: req.session.username,
      action: 'update',
      entity: 'RPAS Aircraft',
      recordId: id,
      details: {
        registration_number: reg,
        status_from: prev.status,
        status_to: req.body.status,
        retention_until: retentionUntil,
      },
    });
    flashRedirect(req, res, `/fleet/${id}`, 'Saved.');
  }
);

router.post('/:id/delete', requireNotReadOnly, async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM rpas_aircraft WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  if (row.status === 'Inactive' || row.status === 'Suspended') {
    return res.status(400).render('error', {
      title: 'Retention policy',
      message:
        'Inactive or suspended aircraft records are retained for compliance (minimum five years) and cannot be deleted through normal operations.',
    });
  }
  const linked = await db.get('SELECT COUNT(*) AS c FROM flight_logs WHERE aircraft_id = ?', [id]);
  if (linked.c > 0) {
    return res.status(400).render('error', {
      title: 'Cannot delete',
      message: `Aircraft is linked to ${linked.c} flight log(s). Set status to Inactive or Suspended instead.`,
    });
  }
  await db.run('DELETE FROM rpas_aircraft WHERE id = ?', [id]);
  await db.logAudit({
    userId: req.session.userId,
    username: req.session.username,
    action: 'delete',
    entity: 'RPAS Aircraft',
    recordId: id,
    details: { registration_number: row.registration_number },
  });
  flashRedirect(req, res, '/fleet', 'Deleted.');
});

module.exports = router;
