'use strict';

/**
 * One-shot: create tables and seed. Optional: `node scripts/init.js --force-seed`
 * (force not implemented — delete data/acss.db to reseed).
 */
const db = require('../db');
const { runSeedIfNeeded } = require('../seed');

(async () => {
  await db.initDb();
  await runSeedIfNeeded();
  console.log('Database ready at', db.dbPath);
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
