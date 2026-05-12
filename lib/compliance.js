'use strict';

const db = require('../db');

/** Today as YYYY-MM-DD in local calendar (for DB comparisons where values are ISO dates). */
function todayIso() {
  const n = new Date();
  const y = n.getFullYear();
  const m = String(n.getMonth() + 1).padStart(2, '0');
  const d = String(n.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Start of today in local timezone (date-only comparison). */
function startOfTodayLocal() {
  const n = new Date();
  return new Date(n.getFullYear(), n.getMonth(), n.getDate());
}

/**
 * Parse a stored date: supports DD/MM/YYYY (South Africa) and YYYY-MM-DD (ISO).
 * Returns a Date at local midnight for that calendar day, or null if invalid/empty.
 */
function parseFlexibleDate(input) {
  if (input == null) return null;
  const s = String(input).trim();
  if (!s) return null;

  let m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (m) {
    const day = parseInt(m[1], 10);
    const month = parseInt(m[2], 10) - 1;
    const year = parseInt(m[3], 10);
    const dt = new Date(year, month, day);
    if (dt.getFullYear() !== year || dt.getMonth() !== month || dt.getDate() !== day) {
      return null;
    }
    return dt;
  }

  m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) {
    const year = parseInt(m[1], 10);
    const month = parseInt(m[2], 10) - 1;
    const day = parseInt(m[3], 10);
    const dt = new Date(year, month, day);
    if (dt.getFullYear() !== year || dt.getMonth() !== month || dt.getDate() !== day) {
      return null;
    }
    return dt;
  }

  return null;
}

function dateOnlyLocal(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

/** True if the calendar day of `expiry` is strictly before today's calendar day (local). */
function isExpiryInPast(expiryDate) {
  const today = startOfTodayLocal();
  const exp = dateOnlyLocal(expiryDate);
  return exp.getTime() < today.getTime();
}

/**
 * Days from start of today to expiry day (negative = expired).
 * Returns null if expiry cannot be parsed.
 */
function daysFromTodayToExpiry(expiryRaw) {
  const exp = parseFlexibleDate(expiryRaw);
  if (!exp) return null;
  const today = startOfTodayLocal();
  const expDay = dateOnlyLocal(exp);
  return Math.round((expDay.getTime() - today.getTime()) / 86400000);
}

/** Highlight buckets for list UI (not used for compliance boolean). */
function licenseExpiryBucket(expiryRaw) {
  const diff = daysFromTodayToExpiry(expiryRaw);
  if (diff === null) return 'unknown';
  if (diff < 0) return 'expired';
  if (diff <= 30) return 'expiring_30';
  if (diff <= 60) return 'expiring_60';
  if (diff <= 90) return 'expiring_90';
  return 'ok';
}

/**
 * Personnel compliance per project rules. Dates are parsed as real calendar dates (never string compare).
 * Pilots require license type/number and valid future (or today) license + medical expiries.
 * Other roles: Active status + Active competency only (no licence/medical requirement).
 *
 * @returns {{ compliant: boolean, failures: string[] }}
 */
function evaluatePersonnelCompliance(row) {
  const failures = [];

  if (row.status !== 'Active') {
    failures.push(`Employment status is "${row.status}" (must be Active).`);
  }
  if (row.competency_status !== 'Active') {
    failures.push(`Competency is "${row.competency_status}" (must be Active).`);
  }

  const role = row.role;
  const pilotLike = role === 'Pilot';

  if (!pilotLike) {
    return { compliant: failures.length === 0, failures };
  }

  const lt = row.license_type != null ? String(row.license_type).trim() : '';
  const ln = row.license_number != null ? String(row.license_number).trim() : '';
  if (!lt) failures.push('License type is required for Pilot.');
  if (!ln) failures.push('License number is required for Pilot.');

  const licRaw = row.license_expiry_date;
  if (!licRaw || !String(licRaw).trim()) {
    failures.push('License expiry date is required for Pilot.');
  } else {
    const licDate = parseFlexibleDate(licRaw);
    if (!licDate) {
      failures.push(
        `License expiry could not be read (${String(licRaw).trim()}). Use DD/MM/YYYY or YYYY-MM-DD.`
      );
    } else if (isExpiryInPast(licDate)) {
      failures.push(
        `License expired on ${formatDdMmYyyy(licDate)} (before today).`
      );
    }
  }

  const medRaw = row.medical_expiry_date;
  if (!medRaw || !String(medRaw).trim()) {
    failures.push('Medical expiry date is required for Pilot.');
  } else {
    const medDate = parseFlexibleDate(medRaw);
    if (!medDate) {
      failures.push(
        `Medical expiry could not be read (${String(medRaw).trim()}). Use DD/MM/YYYY or YYYY-MM-DD.`
      );
    } else if (isExpiryInPast(medDate)) {
      failures.push(
        `Medical expired on ${formatDdMmYyyy(medDate)} (before today).`
      );
    }
  }

  return { compliant: failures.length === 0, failures };
}

function formatDdMmYyyy(d) {
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

function daysBetweenIso(aIso, bIso) {
  if (!aIso || !bIso) return null;
  const a = parseFlexibleDate(aIso);
  const b = parseFlexibleDate(bIso);
  if (!a || !b) return null;
  const da = dateOnlyLocal(a).getTime();
  const db = dateOnlyLocal(b).getTime();
  return Math.round((db - da) / 86400000);
}

/**
 * SACAA Part 101 — flight-log preconditions
 */
async function assertFlightLogPrerequisites({ pilotId, aircraftId, flightDate }) {
  const errors = [];
  if (!pilotId) errors.push('Pilot is required.');
  if (!aircraftId) errors.push('Aircraft is required.');
  if (!flightDate) errors.push('Flight date is required.');
  if (errors.length) return { ok: false, errors };

  const flightDay = parseFlexibleDate(flightDate);
  if (!flightDay) {
    errors.push('Flight date must be DD/MM/YYYY or YYYY-MM-DD.');
    return { ok: false, errors };
  }

  const pilot = await db.get('SELECT * FROM personnel WHERE id = ?', [pilotId]);
  if (!pilot) {
    errors.push('Pilot record not found.');
  } else {
    if (pilot.status !== 'Active') {
      errors.push(`Pilot ${pilot.full_name} is not Active.`);
    }
    if (pilot.competency_status && pilot.competency_status !== 'Active') {
      errors.push(`Pilot ${pilot.full_name} competency is ${pilot.competency_status}.`);
    }
    const lic = parseFlexibleDate(pilot.license_expiry_date);
    if (!lic) {
      errors.push(`Pilot ${pilot.full_name} has no valid license expiry date.`);
    } else if (dateOnlyLocal(lic).getTime() < dateOnlyLocal(flightDay).getTime()) {
      errors.push(
        `Pilot ${pilot.full_name} license was not valid on the flight date (expiry ${formatDdMmYyyy(lic)}).`
      );
    }
  }

  const aircraft = await db.get('SELECT * FROM rpas_aircraft WHERE id = ?', [aircraftId]);
  if (!aircraft) {
    errors.push('Aircraft record not found.');
  } else if (aircraft.status !== 'Active') {
    errors.push(`Aircraft ${aircraft.registration_number} is not Active (${aircraft.status}).`);
  }

  return { ok: errors.length === 0, errors, pilot, aircraft };
}

module.exports = {
  todayIso,
  startOfTodayLocal,
  parseFlexibleDate,
  formatDdMmYyyy,
  daysBetweenIso,
  licenseExpiryBucket,
  evaluatePersonnelCompliance,
  daysFromTodayToExpiry,
  assertFlightLogPrerequisites,
};
