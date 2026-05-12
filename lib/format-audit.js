'use strict';

/**
 * Render an audit-log `details` payload as a human-readable sentence.
 *
 * Rules are matched on `entity` + `action` first, so a JSON payload like
 * `{"ip":"::1"}` for a login becomes "Login from local system" rather than
 * raw JSON. Unknown shapes fall back to a "Label: value · Label: value"
 * pretty print. The function never throws.
 */
function formatAuditDetails(raw, entity, action) {
  try {
    if (raw == null || raw === '') return '—';

    let data = raw;
    if (typeof raw === 'string') {
      const s = raw.trim();
      if (!s) return '—';
      if (s.startsWith('{') || s.startsWith('[')) {
        try {
          data = JSON.parse(s);
        } catch (_) {
          return s;
        }
      } else {
        return s;
      }
    }

    if (data == null) return '—';
    if (typeof data !== 'object') return String(data);
    if (Array.isArray(data)) {
      const items = data.filter((v) => v !== null && v !== undefined && v !== '');
      return items.length ? items.join(', ') : '—';
    }

    const ent = String(entity || '').toLowerCase();
    const act = String(action || '').toLowerCase();
    const isLocalIp = (ip) =>
      ip === '::1' || ip === '127.0.0.1' || ip === '::ffff:127.0.0.1';

    if (ent === 'session') {
      if (act === 'login') {
        if (!data.ip) return 'User signed in';
        return isLocalIp(data.ip)
          ? 'Login from local system'
          : `Login from IP: ${data.ip}`;
      }
      if (act === 'logout') return 'User signed out';
    }

    if (ent === 'document_files') {
      const docNo = data.doc_no;
      const version = data.version;
      const filename = data.filename;
      const parts = [];
      if (docNo && version) parts.push(`Document ${docNo} (Version ${version})`);
      else if (docNo) parts.push(`Document ${docNo}`);
      else if (version) parts.push(`Version ${version}`);
      if (filename) parts.push(`file: ${filename}`);
      if (parts.length) return parts.join(' · ');
    }

    const hasFromTo =
      Object.prototype.hasOwnProperty.call(data, 'from') &&
      Object.prototype.hasOwnProperty.call(data, 'to');
    if (act === 'status change' && hasFromTo) {
      const base = `Status changed from ${data.from || '—'} to ${data.to || '—'}`;
      if (ent === 'personnel' && data.reason_to) {
        return `${base} · Reason: ${data.reason_to}`;
      }
      return base;
    }

    const hasStatusChange =
      Object.prototype.hasOwnProperty.call(data, 'status_from') &&
      Object.prototype.hasOwnProperty.call(data, 'status_to') &&
      data.status_from !== data.status_to;
    const hasReasonChange =
      Object.prototype.hasOwnProperty.call(data, 'reason_from') &&
      Object.prototype.hasOwnProperty.call(data, 'reason_to') &&
      data.reason_from !== data.reason_to;

    if (ent === 'personnel') {
      const name = data.full_name;
      if (act === 'create' && name) {
        return data.status_reason
          ? `Added personnel: ${name} · Reason: ${data.status_reason}`
          : `Added personnel: ${name}`;
      }
      if (act === 'delete' && name) return `Removed personnel: ${name}`;
      if (act === 'update' && name) {
        const parts = [`Updated personnel: ${name}`];
        if (hasStatusChange) {
          parts.push(`Status: ${data.status_from} → ${data.status_to}`);
        }
        if (hasReasonChange && data.reason_to) {
          parts.push(`Reason: ${data.reason_to}`);
        } else if (hasReasonChange && !data.reason_to) {
          parts.push('Reason cleared');
        }
        return parts.join(' · ');
      }
    }

    if (ent === 'qms_document') {
      const docId = data.document_id;
      const version = data.version;
      const tail = docId && version ? `${docId} | v${version}` : (docId || '');
      if (act === 'created' && tail) {
        const note = data.legacy_tag ? ' (legacy RPAS)' : '';
        return `Created ${tail}${note}`;
      }
      /* Accept the spec names ('submit', 'approve') and the legacy names
         ('submitted', 'approved') so older audit rows still render. */
      if ((act === 'submit' || act === 'submitted') && tail) {
        return `Submitted for approval: ${tail}`;
      }
      if ((act === 'approve' || act === 'approved') && tail) {
        return `Approved ${tail}`;
      }
      if ((act === 'reject' || act === 'rejected') && tail) {
        return data.reason
          ? `Rejected ${tail} · Reason: ${data.reason}`
          : `Rejected ${tail}`;
      }
      if (act === 'obsolete' && tail) {
        return data.reason
          ? `Marked ${tail} Obsolete · Reason: ${data.reason}`
          : `Marked ${tail} Obsolete`;
      }
      if (act === 'updated' && tail) {
        return data.previous_version
          ? `New version ${tail} (previous v${data.previous_version} retained)`
          : `Updated ${tail}`;
      }
    }

    if (ent === 'personnel_document') {
      const name = data.full_name;
      const doc = data.document;
      const fname = data.filename;
      const parts = [];
      if (act === 'upload' && name && doc) {
        parts.push(`Uploaded ${doc} for ${name}`);
        if (fname) parts.push(`file: ${fname}`);
        return parts.join(' · ');
      }
      if ((act === 'update' || act === 'date change') && name && doc) {
        parts.push(`${act === 'update' ? 'Updated' : 'Changed dates on'} ${doc} for ${name}`);
        if (fname) parts.push(`file: ${fname}`);
        if (data.issue_date_to !== undefined && data.issue_date_from !== data.issue_date_to) {
          parts.push(`issue: ${data.issue_date_from || '—'} → ${data.issue_date_to || '—'}`);
        }
        if (data.expiry_date_to !== undefined && data.expiry_date_from !== data.expiry_date_to) {
          parts.push(`expiry: ${data.expiry_date_from || '—'} → ${data.expiry_date_to || '—'}`);
        }
        if (data.id_number_to !== undefined && data.id_number_from !== data.id_number_to) {
          parts.push('SA ID number updated');
        }
        return parts.join(' · ');
      }
    }

    if (ent === 'rpas aircraft') {
      const reg = data.registration_number;
      if (act === 'create' && reg) return `Added aircraft: ${reg}`;
      if (act === 'delete' && reg) return `Removed aircraft: ${reg}`;
      if (act === 'update' && reg) {
        return hasStatusChange
          ? `Updated aircraft: ${reg} · Status: ${data.status_from} → ${data.status_to}`
          : `Updated aircraft: ${reg}`;
      }
    }

    if (ent === 'flight log') {
      const d = data.flight_date;
      const inc =
        data.incident_flag === 1 ||
        data.incident_flag === '1' ||
        data.incident_flag === true;
      if (act === 'create' && d)
        return inc ? `Flight logged on ${d} (incident flagged)` : `Flight logged on ${d}`;
      if (act === 'update' && d)
        return inc ? `Flight updated on ${d} (incident flagged)` : `Flight updated on ${d}`;
      if (act === 'delete' && d) return `Flight removed (date ${d})`;
    }

    if (ent === 'incident') {
      if (data.flight_log_id) return `Incident raised from flight log #${data.flight_log_id}`;
    }

    if (data.doc_no) {
      const docNo = data.doc_no;
      if (act === 'create') return `Added ${docNo}`;
      if (act === 'delete') return `Removed ${docNo}`;
      if (act === 'approval') return `Approved ${docNo}`;
      if (act === 'reject') return `Rejected ${docNo}`;
      if (act === 'update') return `Updated ${docNo}`;
      return `Document ${docNo}`;
    }

    const pretty = Object.entries(data)
      .filter(([, v]) => v !== null && v !== undefined && v !== '')
      .map(([k, v]) => {
        const label = String(k).replace(/_/g, ' ');
        const niceLabel = label.charAt(0).toUpperCase() + label.slice(1);
        const value = typeof v === 'object' ? JSON.stringify(v) : String(v);
        return `${niceLabel}: ${value}`;
      })
      .join(' · ');
    return pretty || '—';
  } catch (_) {
    return '—';
  }
}

module.exports = { formatAuditDetails };
