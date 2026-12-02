const express = require('express');
const pool = require('../db');

// Error with an HTTP status, so routes can return 400 instead of 500.
class DeleteError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Report tables whose rows can be deleted by date.
// The table name is only ever taken from this list, never from the request.
const REPORTS = {
  adminDbs1:          { table: 'admin_dbs_1_report',          label: 'ADMIN DBS 1' },
  adminDbs2:          { table: 'admin_dbs_2_report',          label: 'ADMIN DBS 2' },
  adminQa1:           { table: 'admin_qa_1_report',           label: 'ADMIN QA 1' },
  adminQa2:           { table: 'admin_qa_2_report',           label: 'ADMIN QA 2' },
  optEntryKhasra:     { table: 'opt_entry_report_khasra',     label: 'OPT ENTRY KHASRA' },
  optEntryNamantaran: { table: 'opt_entry_report_namantaran', label: 'OPT ENTRY NAMANTARAN' },
};

// ---------------------------------------------------------------------
// Input helpers
// ---------------------------------------------------------------------
const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

// Accepts YYYY-MM-DD, DD-MM-YYYY or DD/MM/YYYY. Returns 'YYYY-MM-DD'.
// Required; rejects impossible dates like 30-02-2026.
function parseDate(value) {
  const v = text(value);
  if (!v) throw new DeleteError(400, "'date' is required (YYYY-MM-DD or DD-MM-YYYY)");
  let y, m, d;
  let match;
  if ((match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(v))) {
    [, y, m, d] = match.map(Number);
  } else if ((match = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(v))) {
    [, d, m, y] = match.map(Number);
  } else {
    throw new DeleteError(400, `date must be YYYY-MM-DD or DD-MM-YYYY (got '${v}')`);
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new DeleteError(400, `date '${v}' is not a valid date`);
  }
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------

/**
 * Delete every row of a report table (one of REPORTS) for one date.
 *
 * @param {object} report                one of REPORTS' values
 * @param {object} params
 * @param {string} params.date           the day to delete (required)
 * @param {string} [params.center_code]  optional, only delete rows for this center
 * @returns {Promise<{report:string, date:string, center_code:string|null, deleted:number}>}
 */
async function deleteReportByDate(report, params = {}) {
  if (!Object.values(REPORTS).includes(report)) {
    throw new Error('Unknown report');
  }

  const date = parseDate(params.date);
  const conditions = ['date = $1'];
  const values = [date];

  const center = text(params.center_code);
  const centerKey = center ? center.toUpperCase() : null;
  if (centerKey) {
    values.push(centerKey);
    conditions.push(`center_code = $${values.length}`);
  }

  // Table name comes from REPORTS, never from the request.
  const { rowCount } = await pool.query(
    `DELETE FROM ${report.table} WHERE ${conditions.join(' AND ')}`,
    values
  );

  return { report: report.label, date, center_code: centerKey, deleted: rowCount };
}

const deleteAdminDbs1ByDate = (params) => deleteReportByDate(REPORTS.adminDbs1, params);
const deleteAdminDbs2ByDate = (params) => deleteReportByDate(REPORTS.adminDbs2, params);
const deleteAdminQa1ByDate = (params) => deleteReportByDate(REPORTS.adminQa1, params);
const deleteAdminQa2ByDate = (params) => deleteReportByDate(REPORTS.adminQa2, params);
const deleteOptEntryKhasraByDate = (params) => deleteReportByDate(REPORTS.optEntryKhasra, params);
const deleteOptEntryNamantaranByDate = (params) => deleteReportByDate(REPORTS.optEntryNamantaran, params);

// ---------------------------------------------------------------------
// Routes (mounted at /delete-report in index.js)
// ---------------------------------------------------------------------
const router = express.Router();

function deleteHandler(deleteFn, label) {
  return async (req, res) => {
    try {
      // Values may come from the query string or a JSON body; query wins.
      const body = req.body || {};
      const params = {
        date: req.query.date ?? body.date,
        center_code: req.query.center_code ?? body.center_code,
      };
      res.json(await deleteFn(params));
    } catch (err) {
      if (err instanceof DeleteError) {
        return res.status(err.status).json({ error: err.message });
      }
      console.error(`Error deleting ${label} report data:`, err);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  };
}

// Query: ?date=YYYY-MM-DD  (or DD-MM-YYYY), optional &center_code=XXX
router.delete('/admin-dbs-1', deleteHandler(deleteAdminDbs1ByDate, REPORTS.adminDbs1.label)); // DELETE /delete-report/admin-dbs-1
router.delete('/admin-dbs-2', deleteHandler(deleteAdminDbs2ByDate, REPORTS.adminDbs2.label)); // DELETE /delete-report/admin-dbs-2
router.delete('/admin-qa-1',  deleteHandler(deleteAdminQa1ByDate,  REPORTS.adminQa1.label));  // DELETE /delete-report/admin-qa-1
router.delete('/admin-qa-2',  deleteHandler(deleteAdminQa2ByDate,  REPORTS.adminQa2.label));  // DELETE /delete-report/admin-qa-2
router.delete('/opt-entry-khasra',     deleteHandler(deleteOptEntryKhasraByDate,     REPORTS.optEntryKhasra.label));     // DELETE /delete-report/opt-entry-khasra
router.delete('/opt-entry-namantaran', deleteHandler(deleteOptEntryNamantaranByDate, REPORTS.optEntryNamantaran.label)); // DELETE /delete-report/opt-entry-namantaran

module.exports = {
  deleteAdminDbs1ByDate,
  deleteAdminDbs2ByDate,
  deleteAdminQa1ByDate,
  deleteAdminQa2ByDate,
  deleteOptEntryKhasraByDate,
  deleteOptEntryNamantaranByDate,
  router,
};
