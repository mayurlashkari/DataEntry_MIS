const express = require('express');
const pool = require('../db');

// Error with an HTTP status, so routes can return 400 instead of 500.
class SummaryError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------------
// Input helpers
// ---------------------------------------------------------------------
const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

// Accepts YYYY-MM-DD, DD-MM-YYYY or DD/MM/YYYY. Returns 'YYYY-MM-DD'.
// Required; rejects impossible dates like 30-02-2026.
function parseDate(value) {
  const v = text(value);
  if (!v) throw new SummaryError(400, "'date' is required (YYYY-MM-DD or DD-MM-YYYY)");
  let y, m, d;
  let match;
  if ((match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(v))) {
    [, y, m, d] = match.map(Number);
  } else if ((match = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(v))) {
    [, d, m, y] = match.map(Number);
  } else {
    throw new SummaryError(400, `date must be YYYY-MM-DD or DD-MM-YYYY (got '${v}')`);
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new SummaryError(400, `date '${v}' is not a valid date`);
  }
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------

/**
 * User-wise total_pages from opt_entry_report_khasra and from
 * opt_entry_report_namantaran for one date.
 *
 * A user who has an entry in only one of the two tables is still listed,
 * with 0 for the other value.
 *
 * @param {object} query
 * @param {string} query.date           the day (required)
 * @param {string} [query.center_code]  optional, only rows for this center
 * @returns {Promise<{date:string, center_code:string|null, total_users:number,
 *                    totals:{khasra_total_pages:number, namantaran_total_pages:number},
 *                    rows:{user_name:string, khasra_total_pages:number,
 *                          namantaran_total_pages:number}[]}>}
 */
async function getUserWiseSummaryByDate(query = {}) {
  const date = parseDate(query.date);
  const center = text(query.center_code);
  const centerKey = center ? center.toUpperCase() : null;

  // $2 is NULL when no center is given, which disables the center filter.
  const { rows } = await pool.query(
    `WITH k AS (
       SELECT user_name, SUM(total_pages)::int AS total_pages
       FROM opt_entry_report_khasra
       WHERE date = $1 AND ($2::varchar IS NULL OR center_code = $2)
       GROUP BY user_name
     ),
     n AS (
       SELECT user_name, SUM(total_pages)::int AS total_pages
       FROM opt_entry_report_namantaran
       WHERE date = $1 AND ($2::varchar IS NULL OR center_code = $2)
       GROUP BY user_name
     )
     SELECT COALESCE(k.user_name, n.user_name) AS user_name,
            COALESCE(k.total_pages, 0)         AS khasra_total_pages,
            COALESCE(n.total_pages, 0)         AS namantaran_total_pages
     FROM k
     FULL OUTER JOIN n ON n.user_name = k.user_name
     ORDER BY 1`,
    [date, centerKey]
  );

  const totals = rows.reduce(
    (t, r) => ({
      khasra_total_pages: t.khasra_total_pages + r.khasra_total_pages,
      namantaran_total_pages: t.namantaran_total_pages + r.namantaran_total_pages,
    }),
    { khasra_total_pages: 0, namantaran_total_pages: 0 }
  );

  return { date, center_code: centerKey, total_users: rows.length, totals, rows };
}

// ---------------------------------------------------------------------
// Routes (mounted at /opt-entry/summary in index.js)
// ---------------------------------------------------------------------
const router = express.Router();

// GET /opt-entry/summary?date=2026-12-01
//     optional &center_code=XXX
router.get('/', async (req, res) => {
  try {
    res.json(await getUserWiseSummaryByDate(req.query));
  } catch (err) {
    if (err instanceof SummaryError) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error('Error fetching OPT ENTRY user-wise summary:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

module.exports = {
  getUserWiseSummaryByDate,
  router,
};
