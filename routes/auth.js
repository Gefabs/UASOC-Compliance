'use strict';

const express = require('express');
const bcrypt = require('bcrypt');
const { body, validationResult } = require('express-validator');
const db = require('../db');

const router = express.Router();

const APPROVER_ROLES = ['Admin', 'Quality Manager', 'Accountable Manager'];
const ARCHIVE_ROLES = ['Admin', 'Quality Manager'];

function isAuthenticated(req) {
  return Boolean(req.session && req.session.user && req.session.user.id);
}

function requireAuth(req, res, next) {
  const debug = process.env.DEBUG_AUTH === '1';
  if (debug) {
    console.log(
      'SESSION CHECK:',
      req.session && req.session.user ? req.session.user : null,
      'url=', req.originalUrl
    );
  }
  if (isAuthenticated(req)) return next();
  return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl || '/dashboard')}`);
}

function currentRole(req) {
  return req.session && req.session.user ? req.session.user.role : null;
}

function requireNotReadOnly(req, res, next) {
  if (!isAuthenticated(req)) return res.redirect('/login');
  if (currentRole(req) === 'Read Only') {
    return res.status(403).render('error', {
      title: 'Forbidden',
      message: 'Read-only users cannot change records.',
    });
  }
  return next();
}

function requireApprover(req, res, next) {
  if (!isAuthenticated(req)) return res.redirect('/login');
  if (APPROVER_ROLES.includes(currentRole(req))) return next();
  return res.status(403).render('error', {
    title: 'Forbidden',
    message: 'Your role cannot approve or confirm controlled revisions.',
  });
}

function requireArchiveAuthority(req, res, next) {
  if (!isAuthenticated(req)) return res.redirect('/login');
  if (ARCHIVE_ROLES.includes(currentRole(req))) return next();
  return res.status(403).render('error', {
    title: 'Forbidden',
    message: 'Your role cannot archive documents.',
  });
}

router.get('/login', (req, res) => {
  if (isAuthenticated(req)) return res.redirect('/dashboard');
  const nextUrl =
    req.query.next && String(req.query.next).startsWith('/')
      ? req.query.next
      : '/dashboard';
  res.render('login', { title: 'Login', error: null, nextUrl });
});

router.post(
  '/login',
  [
    body('username').trim().notEmpty().withMessage('Username is required'),
    body('password').notEmpty().withMessage('Password is required'),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    const nextUrlPost =
      req.body.next && String(req.body.next).startsWith('/')
        ? req.body.next
        : '/dashboard';
    if (!errors.isEmpty()) {
      return res.status(400).render('login', {
        title: 'Login',
        error: errors.array().map((e) => e.msg).join(' '),
        nextUrl: nextUrlPost,
      });
    }
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '').trim();
    const debug = process.env.DEBUG_AUTH === '1';
    if (debug) {
      console.log('[auth] login attempt username=%j db=%s', username, db.dbPath);
    }
    const user = await db.get(
      `SELECT u.id, u.username, u.password_hash, u.full_name, u.is_active, r.name AS role_name
       FROM users u JOIN roles r ON u.role_id = r.id
       WHERE u.username = ?
       LIMIT 1`,
      [username]
    );
    if (debug) {
      console.log(
        '[auth] user_found=%s is_active=%s hash_len=%d',
        Boolean(user),
        user ? user.is_active : 'n/a',
        user && user.password_hash ? user.password_hash.length : 0
      );
    }
    if (!user || !user.is_active) {
      return res.status(401).render('login', {
        title: 'Login',
        error: 'Invalid credentials.',
        nextUrl: nextUrlPost,
      });
    }
    const ok = await bcrypt.compare(password, user.password_hash);
    if (debug) console.log('[auth] bcrypt.compare=%s', ok);
    if (!ok) {
      return res.status(401).render('login', {
        title: 'Login',
        error: 'Invalid credentials.',
        nextUrl: nextUrlPost,
      });
    }
    req.session.user = {
      id: user.id,
      username: user.username,
      fullName: user.full_name,
      role: user.role_name,
    };
    req.session.userId = user.id;
    req.session.username = user.username;
    req.session.fullName = user.full_name;
    req.session.roleName = user.role_name;

    await db.logAudit({
      userId: user.id,
      username: user.username,
      action: 'login',
      entity: 'session',
      recordId: null,
      details: { ip: req.ip },
    });

    req.session.save((saveErr) => {
      if (saveErr) {
        console.error('[auth] session.save error:', saveErr);
        return res.status(500).render('login', {
          title: 'Login',
          error: 'Could not establish session. Please try again.',
          nextUrl: nextUrlPost,
        });
      }
      if (debug) console.log('LOGIN SUCCESS:', req.session.user);
      return res.redirect(nextUrlPost);
    });
  }
);

router.post('/logout', requireAuth, async (req, res) => {
  const u = req.session.user || {};
  await db.logAudit({
    userId: u.id || null,
    username: u.username || null,
    action: 'logout',
    entity: 'session',
    recordId: null,
    details: {},
  });
  req.session.destroy(() => res.redirect('/login'));
});

module.exports = {
  router,
  requireAuth,
  requireNotReadOnly,
  requireApprover,
  requireArchiveAuthority,
  APPROVER_ROLES,
  ARCHIVE_ROLES,
};
