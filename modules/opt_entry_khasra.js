const express = require('express');
const pool = require('../db');

// Error with an HTTP status, so routes can return 400 instead of 500.
class KhasraError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const TABLE = 'opt_entry_report_khasra';

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 5000;

// ---------------------------------------------------------------------
// Input helpers
// ---------------------------------------------------------------------
const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

// Accepts YYYY-MM, YYYY/MM, MM-YYYY or MM/YYYY (e.g. 2026-11, 11-2026).
// Returns { month: 'YYYY-MM', from: 'YYYY-MM-01', toExclusive: first day of next month }.
function parseMonth(value) {
  const v = text(value);
  if (!v) throw new KhasraError(400, "'month' is required (YYYY-MM or MM-YYYY)");
  let y, m, match;
  if ((match = /^(\d{4})[-/.](\d{1,2})$/.exec(v))) {
    [, y, m] = match.map(Number);
  } else if ((match = /^(\d{1,2})[-/.](\d{4})$/.exec(v))) {
    [, m, y] = match.map(Number);
  } else {
    throw new KhasraError(400, `'month' must be YYYY-MM or MM-YYYY (got '${v}')`);
  }
  if (m < 1 || m > 12) throw new KhasraError(400, `'month' '${v}' has an invalid month number`);

  const pad = (n) => String(n).padStart(2, '0');
  const nextY = m === 12 ? y + 1 : y;
  const nextM = m === 12 ? 1 : m + 1;
  return {
    month: `${y}-${pad(m)}`,
    from: `${y}-${pad(m)}-01`,
    toExclusive: `${nextY}-${pad(nextM)}-01`,
  };
}

// Whole number within [min, max]; blank means `fallback`.
function parseInt0(value, param, fallback, min, max) {
  const v = text(value);
  if (!v) return fallback;
  if (!/^\d+$/.test(v)) throw new KhasraError(400, `${param} must be a whole number (got '${v}')`);
  const n = Number(v);
  if (n < min || n > max) throw new KhasraError(400, `${param} must be between ${min} and ${max}`);
  return n;
}

// ---------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------

/**
 * Fetch OPT entry (Khasra) rows for one calendar month.
 *
 * @param {object} query
 * @param {string} query.month          required, YYYY-MM or MM-YYYY
 * @param {string} [query.center_code]  optional, only rows for this center
 * @param {string} [query.user]         optional, case-insensitive partial match on user_name
 * @param {string} [query.limit]        rows per page (default 500, max 5000)
 * @param {string} [query.offset]       rows to skip (default 0)
 * @returns {Promise<{report:string, month:string, from:string, to:string, total:number,
 *                    limit:number, offset:number, rows:object[]}>}
 */
async function getKhasraByMonth(query = {}) {
  const { month, from, toExclusive } = parseMonth(query.month);
  const limit = parseInt0(query.limit, 'limit', DEFAULT_LIMIT, 1, MAX_LIMIT);
  const offset = parseInt0(query.offset, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);

  // Half-open range [first of month, first of next month) so the date index is usable.
  const params = [from, toExclusive];
  const conditions = ['date >= $1', 'date < $2'];

  const center = text(query.center_code);
  if (center) {
    params.push(center.toUpperCase());
    conditions.push(`center_code = $${params.length}`);
  }
  const user = text(query.user);
  if (user) {
    // Escape LIKE wildcards so the search is a plain "contains" match.
    params.push(`%${user.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    conditions.push(`user_name ILIKE $${params.length}`);
  }
  const where = conditions.join(' AND ');

  const { rows } = await pool.query(
    `SELECT *, COUNT(*) OVER () AS total_count
     FROM ${TABLE}
     WHERE ${where}
     ORDER BY date, user_name
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset]
  );

  // COUNT(*) OVER () is missing when the page is empty (e.g. offset past the end).
  let total = rows.length ? Number(rows[0].total_count) : 0;
  if (!rows.length && offset > 0) {
    const { rows: c } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM ${TABLE} WHERE ${where}`,
      params
    );
    total = c[0].n;
  }

  // Last day of the month, for display.
  const last = new Date(`${toExclusive}T00:00:00Z`);
  last.setUTCDate(0);

  return {
    report: 'OPT ENTRY KHASRA',
    month,
    from,
    to: last.toISOString().slice(0, 10),
    total,
    limit,
    offset,
    rows: rows.map(({ total_count, ...r }) => r),
  };
}

// Per-date values shown under each date heading, in display order.
const PIVOT_COLUMNS = [
  { key: 'location_name', label: 'Location Name' },
  { key: 'khasra_count',  label: 'Khasra Count' },
  { key: 'total_pages',   label: 'Total Pages' },
  { key: 'owner_count',   label: 'Owner Count' },
];

// Counts summed into each user's last "Total" column group.
const TOTAL_COLUMNS = ['khasra_count', 'total_pages', 'owner_count'];

/**
 * Month report in sheet layout: one row per user, and for each date a
 * group of columns (Location Name, Khasra Count, Total Pages, Owner Count).
 *
 *   User Name   | 25-11-2026                          | 26-11-2026 ...
 *               | Location  | Khasra | Pages | Owners | ...
 *   Preeti      | Bhopal    |   3    |   1   |   18   | ...
 *
 * Every day of the month is a column. A user with no entry on a day gets
 * 0 for the counts and '' for the location on that day.
 *
 * The last column group, `total`, is each user's month sum of
 * Khasra Count, Total Pages and Owner Count.
 *
 * @param {object} query
 * @param {string} query.month          required, YYYY-MM or MM-YYYY
 * @param {string} [query.center_code]  optional, only rows for this center
 * @param {string} [query.user]         optional, case-insensitive partial match on user_name
 */
async function getKhasraMonthSheet(query = {}) {
  const { month, from, toExclusive } = parseMonth(query.month);

  const params = [from, toExclusive];
  const conditions = ['date >= $1', 'date < $2'];
  const center = text(query.center_code);
  if (center) {
    params.push(center.toUpperCase());
    conditions.push(`center_code = $${params.length}`);
  }
  const user = text(query.user);
  if (user) {
    params.push(`%${user.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    conditions.push(`user_name ILIKE $${params.length}`);
  }

  // Format the date in SQL so the server's timezone can't shift it a day.
  const { rows } = await pool.query(
    `SELECT user_name,
            to_char(date, 'DD-MM-YYYY') AS day,
            khasra_count, total_pages, owner_count, location_name
     FROM ${TABLE}
     WHERE ${conditions.join(' AND ')}
     ORDER BY date, user_name`,
    params
  );

  const last = new Date(`${toExclusive}T00:00:00Z`);
  last.setUTCDate(0);

  // Every day of the month is a column, as DD-MM-YYYY.
  const [yyyy, mm] = month.split('-');
  const dates = Array.from(
    { length: last.getUTCDate() },
    (_, i) => `${String(i + 1).padStart(2, '0')}-${mm}-${yyyy}`
  );

  const users = new Map();     // user_name -> { day -> values }
  for (const r of rows) {
    if (!users.has(r.user_name)) users.set(r.user_name, {});
    users.get(r.user_name)[r.day] = {
      khasra_count: r.khasra_count ?? 0,
      total_pages: r.total_pages ?? 0,
      owner_count: r.owner_count ?? 0,
      location_name: r.location_name ?? '',
    };
  }

  // Shown on days the user has no entry.
  const EMPTY_DAY = { khasra_count: 0, total_pages: 0, owner_count: 0, location_name: '' };

  const sheetRows = [...users.keys()]
    .sort((a, b) => a.localeCompare(b))
    .map((name) => {
      const byDay = users.get(name);
      const total = { khasra_count: 0, total_pages: 0, owner_count: 0 };
      for (const v of Object.values(byDay)) {
        for (const k of TOTAL_COLUMNS) total[k] += v[k];
      }
      return {
        user_name: name,
        dates: Object.fromEntries(dates.map((d) => [d, byDay[d] || { ...EMPTY_DAY }])),
        total,
      };
    });

  return {
    report: 'OPT ENTRY KHASRA',
    month,
    from,
    to: last.toISOString().slice(0, 10),
    dates,
    columns: PIVOT_COLUMNS,
    total_columns: PIVOT_COLUMNS.filter((c) => TOTAL_COLUMNS.includes(c.key)),
    rows: sheetRows,
  };
}

// ---------------------------------------------------------------------
// Routes (mounted at /opt-entry/khasra in index.js)
// ---------------------------------------------------------------------
const router = express.Router();

// GET /opt-entry/khasra/sheet?month=2026-11
//     optional &center_code=XXX&user=name
router.get('/sheet', async (req, res) => {
  try {
    res.json(await getKhasraMonthSheet(req.query));
  } catch (err) {
    if (err instanceof KhasraError) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error('Error building OPT ENTRY KHASRA sheet:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /opt-entry/khasra?month=2026-11
//     optional &center_code=XXX&user=name&limit=500&offset=0
router.get('/', async (req, res) => {
  try {
    res.json(await getKhasraByMonth(req.query));
  } catch (err) {
    if (err instanceof KhasraError) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error('Error fetching OPT ENTRY KHASRA report:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

module.exports = {
  getKhasraByMonth,
  getKhasraMonthSheet,
  router,
};
