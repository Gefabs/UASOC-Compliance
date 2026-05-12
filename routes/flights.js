'use strict';

const express = require('express');
const { body, param, validationResult } = require('express-validator');
const db = require('../db');
const { requireAuth, requireNotReadOnly } = require('./auth');
const { assertFlightLogPrerequisites } = require('../lib/compliance');

const router = express.Router();
router.use(requireAuth);

const OUTCOMES = ['Successful', 'Cancelled', 'Aborted', 'Incident'];

function flashRedirect(req, res, path, msg) {
  req.session.flash = { type: 'success', msg };
  res.redirect(path);
}

async function loadPilotOptions() {
  return db.all(
    `SELECT id, full_name, role, status, competency_status, license_expiry_date
     FROM personnel
     WHERE role = 'Pilot' AND status = 'Active'
     ORDER BY full_name`
  );
}
async function loadAircraftOptions() {
  return db.all(
    `SELECT id, registration_number, make_model, status
     FROM rpas_aircraft
     WHERE status = 'Active'
     ORDER BY registration_number`
  );
}
async function loadAllPilotOptions() {
  return db.all(
    `SELECT id, full_name, role, status FROM personnel ORDER BY full_name`
  );
}
async function loadAllAircraftOptions() {
  return db.all(
    `SELECT id, registration_number, status FROM rpas_aircraft ORDER BY registration_number`
  );
}

router.get('/', async (req, res) => {
  const q = (req.query.q || '').trim();
  const onlyIncidents = req.query.incidents === '1';
  let sql = `SELECT f.*, p.full_name AS pilot_name, a.registration_number
             FROM flight_logs f
             LEFT JOIN personnel p ON f.pilot_id = p.id
             LEFT JOIN rpas_aircraft a ON f.aircraft_id = a.id
             WHERE 1=1`;
  const params = [];
  if (q) {
    sql += ` AND (f.location LIKE ? OR f.mission_description LIKE ? OR p.full_name LIKE ? OR a.registration_number LIKE ?)`;
    const like = `%${q}%`;
    params.push(like, like, like, like);
  }
  if (onlyIncidents) {
    sql += ' AND f.incident_flag = 1';
  }
  sql += ' ORDER BY f.flight_date DESC, f.id DESC';
  const rows = await db.all(sql, params);
  res.render('flights/list', {
    title: 'Flight logs',
    rows,
    q,
    onlyIncidents,
  });
});

router.get('/new', requireNotReadOnly, async (req, res) => {
  const pilots = await loadPilotOptions();
  const aircraft = await loadAircraftOptions();
  res.render('flights/form', {
    title: 'New — Flight log',
    row: {},
    pilots,
    aircraft,
    outcomes: OUTCOMES,
    action: '/flights',
  });
});

router.post(
  '/',
  requireNotReadOnly,
  [
    body('flight_date').trim().notEmpty(),
    body('pilot_id').isInt({ min: 1 }),
    body('aircraft_id').isInt({ min: 1 }),
    body('flight_duration').isFloat({ min: 0 }),
  ],
  async (req, res) => {
    const pilots = await loadPilotOptions();
    const aircraft = await loadAircraftOptions();
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).render('flights/form', {
        title: 'New — Flight log',
        row: req.body,
        pilots,
        aircraft,
        outcomes: OUTCOMES,
        action: '/flights',
        errors: errors.array(),
      });
    }
    const pilotId = Number(req.body.pilot_id);
    const aircraftId = Number(req.body.aircraft_id);
    const flightDate = req.body.flight_date.trim();
    const check = await assertFlightLogPrerequisites({ pilotId, aircraftId, flightDate });
    if (!check.ok) {
      return res.status(400).render('flights/form', {
        title: 'New — Flight log',
        row: req.body,
        pilots,
        aircraft,
        outcomes: OUTCOMES,
        action: '/flights',
        errors: check.errors.map((m) => ({ msg: m })),
      });
    }
    const incidentFlag =
      req.body.incident_flag === '1' || req.body.incident_flag === 'on' ? 1 : 0;
    const duration = Number(req.body.flight_duration) || 0;
    const r = await db.run(
      `INSERT INTO flight_logs
       (flight_date, pilot_id, aircraft_id, location, mission_description,
        weather_conditions, flight_duration, outcome, incident_flag, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        flightDate,
        pilotId,
        aircraftId,
        req.body.location?.trim() || null,
        req.body.mission_description?.trim() || null,
        req.body.weather_conditions?.trim() || null,
        duration,
        req.body.outcome?.trim() || null,
        incidentFlag,
        req.body.notes?.trim() || null,
      ]
    );
    await db.run(
      `UPDATE rpas_aircraft SET total_flight_hours = total_flight_hours + ?, updated_at = datetime('now') WHERE id = ?`,
      [duration, aircraftId]
    );
    await db.logAudit({
      userId: req.session.userId,
      username: req.session.username,
      action: 'create',
      entity: 'Flight Log',
      recordId: r.lastID,
      details: {
        flight_date: flightDate,
        pilot_id: pilotId,
        aircraft_id: aircraftId,
        incident_flag: incidentFlag,
      },
    });

    if (incidentFlag) {
      const ins = await db.run(
        `INSERT INTO incidents
         (report_date, reported_by, severity, description, status, flight_log_id, personnel_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          flightDate,
          req.session.username || null,
          'Minor',
          `Auto-created from flight log #${r.lastID}. Pilot ${check.pilot.full_name}, aircraft ${check.aircraft.registration_number}.`,
          'Open',
          r.lastID,
          pilotId,
        ]
      );
      await db.logAudit({
        userId: req.session.userId,
        username: req.session.username,
        action: 'create',
        entity: 'Incident',
        recordId: ins.lastID,
        details: { source: 'flight_log', flight_log_id: r.lastID },
      });
    }

    flashRedirect(
      req,
      res,
      `/flights/${r.lastID}`,
      incidentFlag ? 'Flight logged and incident opened.' : 'Flight logged.'
    );
  }
);

router.get('/:id', async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get(
    `SELECT f.*, p.full_name AS pilot_name, p.license_number, p.license_expiry_date,
            a.registration_number, a.make_model
     FROM flight_logs f
     LEFT JOIN personnel p ON f.pilot_id = p.id
     LEFT JOIN rpas_aircraft a ON f.aircraft_id = a.id
     WHERE f.id = ?`,
    [id]
  );
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  const incidents = await db.all(
    `SELECT id, report_date, severity, status FROM incidents
     WHERE flight_log_id = ? ORDER BY report_date DESC`,
    [id]
  );
  res.render('flights/detail', {
    title: `Flight log #${row.id}`,
    row,
    incidents,
  });
});

router.get('/:id/edit', requireNotReadOnly, async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM flight_logs WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  // Show all pilots/aircraft on edit so historical references remain visible.
  const pilots = await loadAllPilotOptions();
  const aircraft = await loadAllAircraftOptions();
  res.render('flights/form', {
    title: 'Edit — Flight log',
    row,
    pilots,
    aircraft,
    outcomes: OUTCOMES,
    action: `/flights/${id}`,
  });
});

router.post(
  '/:id',
  requireNotReadOnly,
  [
    param('id').isInt(),
    body('flight_date').trim().notEmpty(),
    body('pilot_id').isInt({ min: 1 }),
    body('aircraft_id').isInt({ min: 1 }),
    body('flight_duration').isFloat({ min: 0 }),
  ],
  async (req, res) => {
    const id = Number(req.params.id);
    const existing = await db.get('SELECT * FROM flight_logs WHERE id = ?', [id]);
    if (!existing) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
    const pilots = await loadAllPilotOptions();
    const aircraft = await loadAllAircraftOptions();
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).render('flights/form', {
        title: 'Edit — Flight log',
        row: { ...req.body, id },
        pilots,
        aircraft,
        outcomes: OUTCOMES,
        action: `/flights/${id}`,
        errors: errors.array(),
      });
    }
    const pilotId = Number(req.body.pilot_id);
    const aircraftId = Number(req.body.aircraft_id);
    const flightDate = req.body.flight_date.trim();
    const check = await assertFlightLogPrerequisites({ pilotId, aircraftId, flightDate });
    if (!check.ok) {
      return res.status(400).render('flights/form', {
        title: 'Edit — Flight log',
        row: { ...req.body, id },
        pilots,
        aircraft,
        outcomes: OUTCOMES,
        action: `/flights/${id}`,
        errors: check.errors.map((m) => ({ msg: m })),
      });
    }
    const incidentFlag =
      req.body.incident_flag === '1' || req.body.incident_flag === 'on' ? 1 : 0;
    const newDuration = Number(req.body.flight_duration) || 0;
    await db.run(
      `UPDATE flight_logs SET
        flight_date = ?, pilot_id = ?, aircraft_id = ?, location = ?, mission_description = ?,
        weather_conditions = ?, flight_duration = ?, outcome = ?, incident_flag = ?, notes = ?,
        updated_at = datetime('now')
       WHERE id = ?`,
      [
        flightDate,
        pilotId,
        aircraftId,
        req.body.location?.trim() || null,
        req.body.mission_description?.trim() || null,
        req.body.weather_conditions?.trim() || null,
        newDuration,
        req.body.outcome?.trim() || null,
        incidentFlag,
        req.body.notes?.trim() || null,
        id,
      ]
    );
    if (existing.aircraft_id === aircraftId) {
      const delta = newDuration - (existing.flight_duration || 0);
      if (delta !== 0) {
        await db.run(
          `UPDATE rpas_aircraft SET total_flight_hours = total_flight_hours + ?, updated_at = datetime('now') WHERE id = ?`,
          [delta, aircraftId]
        );
      }
    } else {
      await db.run(
        `UPDATE rpas_aircraft SET total_flight_hours = total_flight_hours - ?, updated_at = datetime('now') WHERE id = ?`,
        [existing.flight_duration || 0, existing.aircraft_id]
      );
      await db.run(
        `UPDATE rpas_aircraft SET total_flight_hours = total_flight_hours + ?, updated_at = datetime('now') WHERE id = ?`,
        [newDuration, aircraftId]
      );
    }
    await db.logAudit({
      userId: req.session.userId,
      username: req.session.username,
      action: 'update',
      entity: 'Flight Log',
      recordId: id,
      details: { flight_date: flightDate, incident_flag: incidentFlag },
    });
    if (incidentFlag && !existing.incident_flag) {
      const existsInc = await db.get(
        'SELECT id FROM incidents WHERE flight_log_id = ? AND status != "Closed" LIMIT 1',
        [id]
      );
      if (!existsInc) {
        const ins = await db.run(
          `INSERT INTO incidents
           (report_date, reported_by, severity, description, status, flight_log_id, personnel_id)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            flightDate,
            req.session.username || null,
            'Minor',
            `Auto-created from flight log #${id} (edit).`,
            'Open',
            id,
            pilotId,
          ]
        );
        await db.logAudit({
          userId: req.session.userId,
          username: req.session.username,
          action: 'create',
          entity: 'Incident',
          recordId: ins.lastID,
          details: { source: 'flight_log_edit', flight_log_id: id },
        });
      }
    }
    flashRedirect(req, res, `/flights/${id}`, 'Saved.');
  }
);

router.post('/:id/delete', requireNotReadOnly, async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM flight_logs WHERE id = ?', [id]);
  if (!row) return res.status(404).render('error', { title: 'Not found', message: 'Record not found.' });
  await db.run('DELETE FROM flight_logs WHERE id = ?', [id]);
  await db.run(
    `UPDATE rpas_aircraft SET total_flight_hours = total_flight_hours - ?, updated_at = datetime('now') WHERE id = ?`,
    [row.flight_duration || 0, row.aircraft_id]
  );
  await db.logAudit({
    userId: req.session.userId,
    username: req.session.username,
    action: 'delete',
    entity: 'Flight Log',
    recordId: id,
    details: { flight_date: row.flight_date },
  });
  flashRedirect(req, res, '/flights', 'Deleted.');
});

module.exports = router;
