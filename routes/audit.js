'use strict';

const express = require('express');
const db = require('../db');
const { requireAuth } = require('./auth');

const router = express.Router();
router.use(requireAuth);

router.get('/', async (req, res) => {
  const q = (req.query.q || '').trim();
  const entity = (req.query.entity || '').trim();
  const action = (req.query.action || '').trim();
  let sql = `SELECT a.*, u.full_name AS user_full_name
             FROM audit_log a
             LEFT JOIN users u ON a.user_id = u.id
             WHERE 1=1`;
  const params = [];
  if (q) {
    sql += ` AND (
      a.username LIKE ? OR a.action LIKE ? OR a.entity LIKE ? OR a.details LIKE ? OR a.record_id LIKE ?
    )`;
    const like = `%${q}%`;
    params.push(like, like, like, like, like);
  }
  if (entity) {
    sql += ' AND a.entity = ?';
    params.push(entity);
  }
  if (action) {
    sql += ' AND a.action = ?';
    params.push(action);
  }
  sql += ' ORDER BY datetime(a.occurred_at) DESC LIMIT 500';
  const rows = await db.all(sql, params);
  const entities = await db.all(
    'SELECT DISTINCT entity FROM audit_log ORDER BY entity'
  );
  const actions = await db.all(
    'SELECT DISTINCT action FROM audit_log ORDER BY action'
  );
  res.render('audit/list', {
    title: 'Audit Log',
    rows,
    q,
    entity,
    action,
    entityOptions: entities.map((e) => e.entity),
    actionOptions: actions.map((a) => a.action),
  });
});

module.exports = router;
