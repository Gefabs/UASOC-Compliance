'use strict';

const bcrypt = require('bcrypt');
const db = require('../db');

(async () => {
  await db.initDb();
  const user = await db.get(
    `SELECT id, username, password_hash, is_active FROM users WHERE username = 'admin' LIMIT 1`
  );
  if (!user) {
    console.log('NO ADMIN USER FOUND. DB:', db.dbPath);
    process.exit(2);
  }
  const submitted = 'admin123';
  const ok = await bcrypt.compare(submitted, user.password_hash);
  console.log(JSON.stringify({
    db_path: db.dbPath,
    admin_id: user.id,
    is_active: user.is_active,
    hash_len: user.password_hash.length,
    bcrypt_compare_admin123: ok,
  }, null, 2));
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(3);
});
