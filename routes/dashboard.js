'use strict';

const express = require('express');
const db = require('../db');
const { requireAuth } = require('./auth');
const { todayIso, evaluatePersonnelCompliance } = require('../lib/compliance');
const { expiryStatus } = require('../lib/expiry');

const PERSONNEL_WARN_DAYS = 45;

const router = express.Router();
router.use(requireAuth);

async function renderDashboard(req, res) {
  const today = todayIso();

  const totalRow = await db.get(`
    SELECT COUNT(*) AS c FROM (
      SELECT doc_no FROM master_register
      UNION
      SELECT doc_no FROM sop_register
    )
  `);
  const activeRow = await db.get(`
    SELECT COALESCE(SUM(c), 0) AS c FROM (
      SELECT COUNT(*) AS c FROM master_register WHERE status = 'Active'
      UNION ALL
      SELECT COUNT(*) FROM sop_register WHERE status = 'Active'
    )
  `);
  const draftRow = await db.get(`
    SELECT COALESCE(SUM(c), 0) AS c FROM (
      SELECT COUNT(*) AS c FROM master_register WHERE status = 'Draft'
      UNION ALL
      SELECT COUNT(*) FROM sop_register WHERE status = 'Draft'
    )
  `);
  const openRevisions = await db.get(
    `SELECT COUNT(*) AS c FROM revision_control WHERE status = 'Draft'`
  );
  const dueMaster = await db.get(
    `SELECT COUNT(*) AS c FROM master_register
     WHERE status = 'Active' AND review_due_date IS NOT NULL AND review_due_date <= ?`,
    [today]
  );
  const dueSop = await db.get(
    `SELECT COUNT(*) AS c FROM sop_register
     WHERE status = 'Active' AND review_due_date IS NOT NULL AND review_due_date <= ?`,
    [today]
  );

  const pilotRows = await db.all(
    `SELECT * FROM personnel WHERE role = 'Pilot'`
  );
  let pilotsCompliant = 0;
  let pilotsNonCompliant = 0;
  for (const p of pilotRows) {
    if (evaluatePersonnelCompliance(p).compliant) pilotsCompliant += 1;
    else pilotsNonCompliant += 1;
  }

  const fleet = await db.all(
    `SELECT status, COUNT(*) AS c FROM rpas_aircraft GROUP BY status`
  );
  const fleetCounts = { Active: 0, Inactive: 0, Suspended: 0 };
  fleet.forEach((row) => {
    if (fleetCounts[row.status] !== undefined) {
      fleetCounts[row.status] = row.c;
    }
  });

  const firstOfMonth = today.slice(0, 8) + '01';
  const flightsMonth = await db.get(
    `SELECT COUNT(*) AS c FROM flight_logs WHERE flight_date >= ?`,
    [firstOfMonth]
  );

  const openIncidents = await db.get(
    `SELECT COUNT(*) AS c FROM incidents WHERE status != 'Closed'`
  );
  const criticalIncidents = await db.get(
    `SELECT COUNT(*) AS c FROM incidents WHERE status != 'Closed' AND severity = 'Critical'`
  );

  const openAudits = await db.get(
    `SELECT COUNT(*) AS c FROM audits WHERE status != 'Closed'`
  );

  const recent = await db.all(
    `SELECT id, occurred_at, username, action, entity, record_id, details
     FROM audit_log
     ORDER BY occurred_at DESC
     LIMIT 15`
  );

  /* Personnel compliance expiry alerts (Admin only banner).
     RPC = license_expiry_date, Medical = medical_expiry_date.
     SA ID intentionally excluded — it does not expire. */
  const isAdmin =
    req.session && req.session.user && req.session.user.role === 'Admin';
  let expiryAlerts = [];
  if (isAdmin) {
    const personnel = await db.all(
      `SELECT id, full_name, license_expiry_date, medical_expiry_date
       FROM personnel
       WHERE status = 'Active'
         AND (license_expiry_date IS NOT NULL OR medical_expiry_date IS NOT NULL)`
    );
    for (const p of personnel) {
      const rpc = expiryStatus(p.license_expiry_date, PERSONNEL_WARN_DAYS);
      if (rpc.state === 'expired' || rpc.state === 'expiring') {
        expiryAlerts.push({
          personnelId: p.id,
          fullName: p.full_name,
          docLabel: 'RPC Certificate',
          docKind: 'rpc',
          expiryDate: p.license_expiry_date,
          state: rpc.state,
          daysUntil: rpc.daysUntil,
        });
      }
      const med = expiryStatus(p.medical_expiry_date, PERSONNEL_WARN_DAYS);
      if (med.state === 'expired' || med.state === 'expiring') {
        expiryAlerts.push({
          personnelId: p.id,
          fullName: p.full_name,
          docLabel: 'Medical Certificate',
          docKind: 'medical',
          expiryDate: p.medical_expiry_date,
          state: med.state,
          daysUntil: med.daysUntil,
        });
      }
    }
    expiryAlerts.sort((a, b) => {
      if (a.state !== b.state) return a.state === 'expired' ? -1 : 1;
      return (a.daysUntil ?? 0) - (b.daysUntil ?? 0);
    });
  }

  res.render('dashboard', {
    title: 'Dashboard',
    expiryAlerts,
    personnelWarnDays: PERSONNEL_WARN_DAYS,
    stats: {
      totalDocuments: totalRow.c || 0,
      activeDocuments: activeRow.c || 0,
      draftDocuments: draftRow.c || 0,
      openRevisions: openRevisions.c || 0,
      dueForReview: (dueMaster.c || 0) + (dueSop.c || 0),
      pilotsActive: pilotsCompliant,
      pilotsExpired: pilotsNonCompliant,
      fleet: fleetCounts,
      flightsMonth: flightsMonth.c || 0,
      openIncidents: openIncidents.c || 0,
      criticalIncidents: criticalIncidents.c || 0,
      openAudits: openAudits.c || 0,
    },
    recentAudit: recent,
  });
}

router.get('/', renderDashboard);
router.get('/dashboard', renderDashboard);

module.exports = router;
