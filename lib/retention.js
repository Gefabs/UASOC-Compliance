'use strict';

/**
 * Five-year retention anchor from today (ISO calendar date YYYY-MM-DD).
 * Used when personnel or fleet status is set to Inactive or Suspended.
 */
function retentionUntilFiveYearsFromToday() {
  const d = new Date();
  d.setFullYear(d.getFullYear() + 5);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function retentionUntilForOperationalStatus(status) {
  if (status === 'Inactive' || status === 'Suspended') {
    return retentionUntilFiveYearsFromToday();
  }
  return null;
}

module.exports = {
  retentionUntilFiveYearsFromToday,
  retentionUntilForOperationalStatus,
};
