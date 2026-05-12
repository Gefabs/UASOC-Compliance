'use strict';

const express = require('express');
const { body, param, validationResult } = require('express-validator');
const db = require('../db');
const { requireAuth, requireNotReadOnly } = require('./auth');

const router = express.Router();
router.use(requireAuth);

const SEVERITIES = ['Minor', 'Major', 'Critical'];
const STATUSES = ['Open', 'In Progress', 'Closed'];

function flashRedirect(req, res, path, msg) {
  req.session.flash = { type: 'success', msg };
  res.redirect(path);
}

async function loadFlightOptions() {
  return db.all(
    `SELECT f.id, f.flight_date, p.full_name AS pilot_name, a.registration_number
     FROM flight_logs f
     LEFT JOIN personnel p ON f.pilot_id = p.id
     LEFT JOIN rpas_aircraft a ON f.aircraft_id = a.id
     ORDER BY f.flight_date DESC LIMIT 200`
  );
}
async function loadPersonnelOptions() {
  return db.all(`SELECT id, full_name, role FROM personnel ORDER BY full_name`);
}

router.get('/', async (req, res) => {
  const q = (req.query.q || '').trim();
  const status = (req.query.status || '').trim();
  const severity = (req.query.severity || '').trim();
  let sql = `SELECT i.*, p.full_name AS personnel_name, f.flight_date
             FROM incidents i
             LEFT JOIN personnel p ON i.personnel_id = p.id
             LEFT JOIN flight_logs f ON i.flight_log_id = f.id
             WHERE 1=1`;
  const params = [];
  if (q) {
    sql += ` AND (i.description LIKE ? OR i.root_cause LIKE ? OR i.reported_by LIKE ? OR i.responsible_person LIKE ?)`;
    const like = `%${q}%`;
    params.push(like, like, like, like);
  }
  if (status) {
    sql += ' AND i.status = ?';
    params.push(status);
  }
  if (severity) {
    sql += ' AND i.severity = ?';
    params.push(severity);
  }
  sql += ' ORDER BY i.report_date DESC, i.id DESC';
  const rows = await db.all(sql, params);
  res.render('sms/list', {
    title: 'Incidents (SMS)',
    rows,
    q,
    status,
    severity,
    statuses: STATUSES,
    severities: SEVERITIES,
  });
});

router.get('/new', requireNotReadOnly, async (req, res) => {
  const flights = await loadFlightOptions();
  const personnel = await loadPersonnelOptions();
  res.render('sms/form', {
    title: 'New — Incident',
    row: {},
    flights,
    personnel,
    severities: SEVERITIES,
    statuses: STATUSES,
    action: '/sms',
  });
});

router.post(
  '/',
  requireNotReadOnly,
  [
    body('report_date').trim().notEmpty(),
    body('severity').isIn(SEVERITIES),
    body('status').isIn(STATUSES),
  ],
  async (req, res) => {
    const flights = await loadFlightOptions();
    const personnel = await loadPersonnelOptions();
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).render('sms/form', {
        title: 'New — Incident',
        row: req.body,
        flights,
        personnel,
        severities: SEVERITIES,
        statuses: STATUSES,
        action: '/sms',
        errors: errors.array(),
      });
    }
    const flightLogId = req.body.flight_log_id ? Number(req.body.flight_log_id) : null;
    const personnelId = req.body.personnel_id ? Number(req.body.personnel_id) : null;
    const r = await db.run(
      `INSERT INTO incidents
       (report_date, reported_by, severity, description, root_cause, corrective_action,
        responsible_person, due_date, status, closure_date, flight_log_id, personnel_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        req.body.report_date.trim(),
        req.body.reported_by?.trim() || null,
        req.body.severity,
        req.body.description?.trim() || null,
        req.body.root_cause?.trim() || null,
        req.body.corrective_action?.trim() || null,
        req.body.responsible_person?.trim() || null,
        req.body.due_date?.trim() || null,
        req.body.status,
        req.body.closure_date?.trim() || null,
        flightLogId,
        personnelId,
      ]
    );
    if (flightLogId) {
      await db.run('UPDATE flight_logs SET incident_flag = 1 WHERE id = ?', [
        flightLogId,
      ]);
    }
    await db.logAudit({
      userId: req.session.userId,
      username: req.session.username,
      action: 'create',
      entity: 'Incident',
      recordId: r.lastID,
      details: { severity: req.body.severity, status: req.body.status },
    });
    flashRedirect(req, res, `/sms/${r.lastID}`, 'Incident recorded.');
  }
);

router.get('/:id', async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get(
    `SELECT i.*, p.full_name AS personnel_name, f.flight_date, a.registration_number
     FROM incidents i
     LEFT JOIN personnel p ON i.personnel_id = p.id
     LEFT JOIN flight_logs f ON i.flight_log_id = f.id
     LEFT JOIN rpas_aircraft a ON f.aircraft_id = a.id
     WHERE i.id = ?`,
    [id]
  );
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  res.render('sms/detail', { title: `Incident #${row.id}`, row });
});

router.get('/:id/edit', requireNotReadOnly, async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM incidents WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  const flights = await loadFlightOptions();
  const personnel = await loadPersonnelOptions();
  res.render('sms/form', {
    title: 'Edit — Incident',
    row,
    flights,
    personnel,
    severities: SEVERITIES,
    statuses: STATUSES,
    action: `/sms/${id}`,
  });
});

router.post(
  '/:id',
  requireNotReadOnly,
  [
    param('id').isInt(),
    body('report_date').trim().notEmpty(),
    body('severity').isIn(SEVERITIES),
    body('status').isIn(STATUSES),
  ],
  async (req, res) => {
    const id = Number(req.params.id);
    const existing = await db.get('SELECT * FROM incidents WHERE id = ?', [id]);
    if (!existing) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
    const flights = await loadFlightOptions();
    const personnel = await loadPersonnelOptions();
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).render('sms/form', {
        title: 'Edit — Incident',
        row: { ...req.body, id },
        flights,
        personnel,
        severities: SEVERITIES,
        statuses: STATUSES,
        action: `/sms/${id}`,
        errors: errors.array(),
      });
    }
    const flightLogId = req.body.flight_log_id ? Number(req.body.flight_log_id) : null;
    const personnelId = req.body.personnel_id ? Number(req.body.personnel_id) : null;
    await db.run(
      `UPDATE incidents SET
        report_date = ?, reported_by = ?, severity = ?, description = ?, root_cause = ?,
        corrective_action = ?, responsible_person = ?, due_date = ?, status = ?,
        closure_date = ?, flight_log_id = ?, personnel_id = ?, updated_at = datetime('now')
       WHERE id = ?`,
      [
        req.body.report_date.trim(),
        req.body.reported_by?.trim() || null,
        req.body.severity,
        req.body.description?.trim() || null,
        req.body.root_cause?.trim() || null,
        req.body.corrective_action?.trim() || null,
        req.body.responsible_person?.trim() || null,
        req.body.due_date?.trim() || null,
        req.body.status,
        req.body.closure_date?.trim() || null,
        flightLogId,
        personnelId,
        id,
      ]
    );
    if (flightLogId) {
      await db.run('UPDATE flight_logs SET incident_flag = 1 WHERE id = ?', [
        flightLogId,
      ]);
    }
    await db.logAudit({
      userId: req.session.userId,
      username: req.session.username,
      action: 'update',
      entity: 'Incident',
      recordId: id,
      details: { status: req.body.status },
    });
    if (existing.status !== req.body.status) {
      await db.logAudit({
        userId: req.session.userId,
        username: req.session.username,
        action: 'status change',
        entity: 'Incident',
        recordId: id,
        details: { from: existing.status, to: req.body.status },
      });
    }
    flashRedirect(req, res, `/sms/${id}`, 'Saved.');
  }
);

router.post('/:id/delete', requireNotReadOnly, async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM incidents WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  await db.run('DELETE FROM incidents WHERE id = ?', [id]);
  await db.logAudit({
    userId: req.session.userId,
    username: req.session.username,
    action: 'delete',
    entity: 'Incident',
    recordId: id,
    details: { severity: row.severity },
  });
  flashRedirect(req, res, '/sms', 'Deleted.');
});

module.exports = router;
