'use strict';

require('dotenv').config();
const path = require('path');
const fs = require('fs');
const express = require('express');
const helmet = require('helmet');
const morgan = require('morgan');
const session = require('express-session');
const SQLiteStoreFactory = require('connect-sqlite3')(session);

const db = require('./db');
const { runSeedIfNeeded } = require('./seed');
const { formatAuditDetails } = require('./lib/format-audit');
const { expiryStatus } = require('./lib/expiry');
const authRoutes = require('./routes/auth');
const dashboardRoutes = require('./routes/dashboard');
const registersRoutes = require('./routes/registers');
const documentsRoutes = require('./routes/documents');
const auditRoutes = require('./routes/audit');
const personnelRoutes = require('./routes/personnel');
const fleetRoutes = require('./routes/fleet');
const flightsRoutes = require('./routes/flights');
const smsRoutes = require('./routes/sms');
const auditsRoutes = require('./routes/audits');
const qmsRoutes = require('./routes/qms');

const port = Number(process.env.PORT) || 3000;

function formatSaDate(input) {
  if (input == null || input === '') return '';
  const s = String(input).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split('-');
    return `${d}/${m}/${y}`;
  }
  const dt = new Date(s);
  if (!Number.isNaN(dt.getTime())) {
    const d = String(dt.getUTCDate()).padStart(2, '0');
    const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const y = dt.getUTCFullYear();
    return `${d}/${m}/${y}`;
  }
  return s;
}

function formatSaDateTime(iso) {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return String(iso);
  const d = String(dt.getDate()).padStart(2, '0');
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const y = dt.getFullYear();
  const hh = String(dt.getHours()).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  const ss = String(dt.getSeconds()).padStart(2, '0');
  return `${d}/${m}/${y} ${hh}:${mm}:${ss}`;
}

async function bootstrap() {
  await db.initDb();
  await runSeedIfNeeded();

  const app = express();
  app.disable('x-powered-by');

  const dataDir = path.join(__dirname, 'data');
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  const sessionDbPath =
    process.env.SESSION_DB_PATH || path.join(dataDir, 'sessions.db');

  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(morgan('combined'));
  app.use(express.urlencoded({ extended: true }));
  app.use(express.json());

  app.use(
    session({
      store: new SQLiteStoreFactory({
        db: path.basename(sessionDbPath),
        dir: path.dirname(sessionDbPath),
      }),
      secret: process.env.SESSION_SECRET || 'dev-secret-change-me',
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        maxAge: 7 * 24 * 60 * 60 * 1000,
      },
    })
  );

  app.use(express.static(path.join(__dirname, 'public')));

  app.use((req, res, next) => {
    res.locals.flash = req.session.flash;
    req.session.flash = null;
    const sessUser = req.session && req.session.user;
    res.locals.currentUser = sessUser
      ? {
          id: sessUser.id,
          username: sessUser.username,
          fullName: sessUser.fullName,
          roleName: sessUser.role,
        }
      : null;
    res.locals.formatSaDate = formatSaDate;
    res.locals.formatSaDateTime = formatSaDateTime;
    res.locals.formatAuditDetails = formatAuditDetails;
    res.locals.expiryStatus = expiryStatus;
    next();
  });

  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, 'views'));

  app.use(authRoutes.router);
  app.use('/', dashboardRoutes);
  app.use('/registers', registersRoutes);
  app.use('/documents', documentsRoutes);
  app.use('/audit', auditRoutes);
  app.use('/personnel', personnelRoutes);
  app.use('/fleet', fleetRoutes);
  app.use('/flights', flightsRoutes);
  app.use('/sms', smsRoutes);
  app.use('/audits', auditsRoutes);
  app.use('/qms', qmsRoutes);

  app.use((req, res) => {
    res.status(404).render('error', { title: 'Not found', message: 'Page not found.' });
  });

  app.use((err, req, res, next) => {
    console.error(err);
    res.status(500).render('error', {
      title: 'Error',
      message: err.message || 'Unexpected server error.',
    });
  });

  app.listen(port, () => {
    console.log(`ACSS listening on http://localhost:${port}`);
  });
}

bootstrap().catch((e) => {
  console.error(e);
  process.exit(1);
});
