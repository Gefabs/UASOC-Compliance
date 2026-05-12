'use strict';

const path = require('path');
const { formatAuditDetails } = require('../lib/format-audit');
const db = require('../db');

const SYNTHETIC = [
  { label: 'login (local)', entity: 'session', action: 'login', details: '{"ip":"::1"}' },
  { label: 'login (remote)', entity: 'session', action: 'login', details: '{"ip":"196.25.10.4"}' },
  { label: 'logout',         entity: 'session', action: 'logout', details: '{}' },
  { label: 'doc upload',     entity: 'document_files', action: 'upload', details: '{"doc_no":"MR-001","version":"V1","filename":"manual.pdf"}' },
  { label: 'doc approval',   entity: 'document_files', action: 'approval', details: '{"doc_no":"MR-001","version":"V1"}' },
  { label: 'personnel update (no status)', entity: 'Personnel', action: 'update', details: '{"full_name":"Jane Pilot","status_from":"Active","status_to":"Active","retention_until":null}' },
  { label: 'personnel suspended', entity: 'Personnel', action: 'update', details: '{"full_name":"Jane Pilot","status_from":"Active","status_to":"Suspended","retention_until":"2031-05-11"}' },
  { label: 'aircraft create',     entity: 'RPAS Aircraft', action: 'create', details: '{"registration_number":"ZS-RPAS1","retention_until":null}' },
  { label: 'incident status',     entity: 'Incident', action: 'status change', details: '{"from":"Open","to":"In Progress"}' },
  { label: 'register status',     entity: 'Master Register', action: 'status change', details: '{"from":"Draft","to":"Active"}' },
  { label: 'flight create (incident)', entity: 'Flight Log', action: 'create', details: '{"flight_date":"2026-05-11","pilot_id":1,"aircraft_id":2,"incident_flag":1}' },
  { label: 'empty details',       entity: 'session', action: 'logout', details: '' },
  { label: 'null details',        entity: 'Personnel', action: 'delete', details: null },
  { label: 'malformed JSON',      entity: 'session', action: 'login', details: '{ip:"::1' },
  { label: 'plain text',          entity: 'Generic', action: 'note', details: 'Manual note recorded by admin' },
];

(async () => {
  console.log('=== Synthetic samples ===');
  for (const s of SYNTHETIC) {
    const out = formatAuditDetails(s.details, s.entity, s.action);
    console.log(`[${s.label}] ${s.entity} | ${s.action} -> ${out}`);
  }

  await db.initDb();
  const rows = await db.all(
    `SELECT occurred_at, username, action, entity, record_id, details
     FROM audit_log
     ORDER BY id DESC
     LIMIT 25`
  );

  console.log('\n=== Live audit_log rows (latest 25) ===');
  let jsonLeak = 0;
  for (const r of rows) {
    const out = formatAuditDetails(r.details, r.entity, r.action);
    const looksJson = /^\s*[{[]/.test(out);
    if (looksJson) jsonLeak++;
    console.log(`${r.occurred_at} | ${r.username || '—'} | ${r.action} | ${r.entity} | id=${r.record_id || '—'}\n  raw    : ${r.details || ''}\n  output : ${out}`);
  }

  console.log(`\nJSON-looking outputs remaining: ${jsonLeak}`);
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
