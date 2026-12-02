const express = require('express');
const pool = require('../db');

// Error with an HTTP status, so routes can return 400 instead of 500.
class ReportError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Report tables that can be searched.
// The table name is only ever taken from this list, never from the request.
// `userColumn` is the column the `user` search filters on (DBS and QA tables name it differently).
const REPORTS = {
  adminDbs1: { table: 'admin_dbs_1_report', label: 'ADMIN DBS 1', userColumn: 'user_name' },
  adminDbs2: { table: 'admin_dbs_2_report', label: 'ADMIN DBS 2', userColumn: 'user_name' },
  adminQa1:  { table: 'admin_qa_1_report',  label: 'ADMIN QA 1',  userColumn: 'cbslqa_user' },
  adminQa2:  { table: 'admin_qa_2_report',  label: 'ADMIN QA 2',  userColumn: 'cbslqa_user' },
};

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 5000;

// ---------------------------------------------------------------------
// Input helpers
// ---------------------------------------------------------------------
const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

// Accepts YYYY-MM-DD, DD-MM-YYYY or DD/MM/YYYY. Returns 'YYYY-MM-DD', or null
// if the value is blank. Rejects impossible dates like 30-02-2026.
function parseDate(value, param) {
  const v = text(value);
  if (!v) return null;
  let y, m, d;
  let match;
  if ((match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(v))) {
    [, y, m, d] = match.map(Number);
  } else if ((match = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(v))) {
    [, d, m, y] = match.map(Number);
  } else {
    throw new ReportError(400, `${param} must be YYYY-MM-DD or DD-MM-YYYY (got '${v}')`);
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new ReportError(400, `${param} '${v}' is not a valid date`);
  }
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

// Whole number within [min, max]; blank means `fallback`.
function parseInt0(value, param, fallback, min, max) {
  const v = text(value);
  if (!v) return fallback;
  if (!/^\d+$/.test(v)) throw new ReportError(400, `${param} must be a whole number (got '${v}')`);
  const n = Number(v);
  if (n < min || n > max) throw new ReportError(400, `${param} must be between ${min} and ${max}`);
  return n;
}

// ---------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------

/**
 * Search a report table (one of REPORTS) by date.
 *
 * Either a single day (`date`) or a range (`from` and/or `to`, inclusive)
 * is required. `date` cannot be combined with `from`/`to`.
 *
 * @param {object} report               one of REPORTS' values
 * @param {object} query
 * @param {string} [query.date]         exact day
 * @param {string} [query.from]         first day (inclusive)
 * @param {string} [query.to]           last day (inclusive)
 * @param {string} [query.center_code]  optional, only rows for this center
 * @param {string} [query.user]         optional, case-insensitive partial match on the
 *                                      report's user column (user_name / cbslqa_user)
 * @param {string} [query.limit]        rows per page (default 500, max 5000)
 * @param {string} [query.offset]       rows to skip (default 0)
 * @returns {Promise<{report:string, from:string|null, to:string|null, total:number,
 *                    limit:number, offset:number, rows:object[]}>}
 */
async function searchReportByDate(report, query = {}) {
  if (!Object.values(REPORTS).includes(report)) {
    throw new Error('Unknown report');
  }

  const date = parseDate(query.date, 'date');
  let from = parseDate(query.from, 'from');
  let to = parseDate(query.to, 'to');

  if (date && (from || to)) {
    throw new ReportError(400, "Use either 'date' or 'from'/'to', not both");
  }
  if (date) from = to = date;
  if (!from && !to) {
    throw new ReportError(400, "A 'date', or a 'from' and/or 'to' date, is required");
  }
  if (from && to && from > to) {
    throw new ReportError(400, `'from' (${from}) must be on or before 'to' (${to})`);
  }

  const limit = parseInt0(query.limit, 'limit', DEFAULT_LIMIT, 1, MAX_LIMIT);
  const offset = parseInt0(query.offset, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);

  const conditions = [];
  const params = [];
  if (from) {
    params.push(from);
    conditions.push(`date >= $${params.length}`);
  }
  if (to) {
    params.push(to);
    conditions.push(`date <= $${params.length}`);
  }
  const center = text(query.center_code);
  if (center) {
    params.push(center.toUpperCase());
    conditions.push(`center_code = $${params.length}`);
  }
  const user = text(query.user);
  if (user) {
    // Escape LIKE wildcards so the search is a plain "contains" match.
    params.push(`%${user.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    // Column name comes from REPORTS, never from the request.
    conditions.push(`${report.userColumn} ILIKE $${params.length}`);
  }
  const where = conditions.join(' AND ');

  // Table name comes from REPORTS, never from the request.
  const { rows } = await pool.query(
    `SELECT *, COUNT(*) OVER () AS total_count
     FROM ${report.table}
     WHERE ${where}
     ORDER BY date, id
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset]
  );

  // COUNT(*) OVER () is missing when the page is empty (e.g. offset past the end).
  let total = rows.length ? Number(rows[0].total_count) : 0;
  if (!rows.length && offset > 0) {
    const { rows: c } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM ${report.table} WHERE ${where}`,
      params
    );
    total = c[0].n;
  }

  return {
    report: report.label,
    from,
    to,
    total,
    limit,
    offset,
    rows: rows.map(({ total_count, ...r }) => r),
  };
}

const searchAdminDbs1 = (query) => searchReportByDate(REPORTS.adminDbs1, query);
const searchAdminDbs2 = (query) => searchReportByDate(REPORTS.adminDbs2, query);
const searchAdminQa1 = (query) => searchReportByDate(REPORTS.adminQa1, query);
const searchAdminQa2 = (query) => searchReportByDate(REPORTS.adminQa2, query);

// ---------------------------------------------------------------------
// Routes (mounted at /reports in index.js)
// ---------------------------------------------------------------------
const router = express.Router();

function searchHandler(searchFn, label) {
  return async (req, res) => {
    try {
      res.json(await searchFn(req.query));
    } catch (err) {
      if (err instanceof ReportError) {
        return res.status(err.status).json({ error: err.message });
      }
      console.error(`Error searching ${label} report:`, err);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  };
}

// Query: ?date=YYYY-MM-DD  or  ?from=YYYY-MM-DD&to=YYYY-MM-DD
//        optional &center_code=XXX&user=name&limit=500&offset=0
router.get('/admin-dbs-1', searchHandler(searchAdminDbs1, REPORTS.adminDbs1.label)); // GET /reports/admin-dbs-1
router.get('/admin-dbs-2', searchHandler(searchAdminDbs2, REPORTS.adminDbs2.label)); // GET /reports/admin-dbs-2
router.get('/admin-qa-1',  searchHandler(searchAdminQa1,  REPORTS.adminQa1.label));  // GET /reports/admin-qa-1
router.get('/admin-qa-2',  searchHandler(searchAdminQa2,  REPORTS.adminQa2.label));  // GET /reports/admin-qa-2

module.exports = {
  searchAdminDbs1,
  searchAdminDbs2,
  searchAdminQa1,
  searchAdminQa2,
  router,
};
