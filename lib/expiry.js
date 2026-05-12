'use strict';

const { daysFromTodayToExpiry } = require('./compliance');

/**
 * Renewal-alert helper for any date stored as `YYYY-MM-DD` or `DD/MM/YYYY`.
 * Returns `{ state, label, daysUntil }` where `state` is one of:
 *   - 'none'     : missing/unparseable input
 *   - 'expired'  : date is strictly before today
 *   - 'expiring' : within `warnWithinDays` (inclusive) of today
 *   - 'active'   : further out than the threshold
 *
 * Never throws. Pure presentation helper — does not touch the DB.
 *
 * @param {string|null|undefined} input
 * @param {number} [warnWithinDays=30]
 */
function expiryStatus(input, warnWithinDays) {
  const days = Number.isFinite(warnWithinDays) ? warnWithinDays : 30;
  const diff = daysFromTodayToExpiry(input);
  if (diff === null) return { state: 'none', label: '', daysUntil: null };
  if (diff < 0) return { state: 'expired', label: 'Expired', daysUntil: diff };
  if (diff <= days) {
    return {
      state: 'expiring',
      label: diff === 0 ? 'Expires today' : 'Expiring Soon',
      daysUntil: diff,
    };
  }
  return { state: 'active', label: 'Active', daysUntil: diff };
}

/**
 * SACAA Part 101 personnel compliance documents.
 * SA ID has no expiry — it appears here intentionally with `tracksExpiry: false`.
 */
const PERSONNEL_DOC_KINDS = {
  rpc: {
    key: 'rpc',
    label: 'RPC Certificate',
    tracksExpiry: true,
    columns: {
      filePath: 'rpc_file_path',
      filename: 'rpc_original_filename',
      uploadedAt: 'rpc_uploaded_at',
      issueDate: 'rpc_issue_date',
      expiryDate: 'license_expiry_date',
    },
  },
  medical: {
    key: 'medical',
    label: 'Medical Certificate',
    tracksExpiry: true,
    columns: {
      filePath: 'medical_file_path',
      filename: 'medical_original_filename',
      uploadedAt: 'medical_uploaded_at',
      issueDate: 'medical_issue_date',
      expiryDate: 'medical_expiry_date',
    },
  },
  'sa-id': {
    key: 'sa-id',
    label: 'SA ID Document',
    tracksExpiry: false,
    columns: {
      filePath: 'sa_id_file_path',
      filename: 'sa_id_original_filename',
      uploadedAt: 'sa_id_uploaded_at',
    },
  },
};

module.exports = { expiryStatus, PERSONNEL_DOC_KINDS };
