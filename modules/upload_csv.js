const express = require('express');
const multer = require('multer');
const { parse } = require('csv-parse/sync');
const pool = require('../db');

// Error with an HTTP status, so routes can return 400 instead of 500.
class UploadError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

// ---------------------------------------------------------------------
// Report formats
// ---------------------------------------------------------------------
// Each format lists its CSV fields: the CSV header (also used in error
// messages), the table column, and a kind that decides how the value is
// checked and stored:
//   text      optional text, at most `max` characters
//   required  required text, at most `max` characters
//   user      required user name, stored lower-case; must be an active
//             employee in employee_details (exactly one per format)
//   count     whole number >= 0; blank means 0
//   date      required date (see csvDate)
// `key` lists the fields that make up the table's primary key.
// center_code is not in the CSV; it comes from the request.
//
// Headers are matched case-insensitively, ignoring spaces, '_' and '-',
// so 'Current Status', 'current_status' and 'CurrentStatus' all match.
const DBS_FORMAT = {
  fields: [
    { name: 'lot',    header: 'Lot',            column: 'lot',       kind: 'text',     max: 50 },
    { name: 'box',    header: 'Box',            column: 'box',       kind: 'text',     max: 50 },
    { name: 'file',   header: 'File',           column: 'file',      kind: 'required', max: 255 },
    { name: 'status', header: 'Current Status', column: 'status',    kind: 'text',     max: 50 },
    { name: 'images', header: 'Index Images',   column: 'images',    kind: 'count' },
    { name: 'user',   header: 'Index User',     column: 'user_name', kind: 'user' },
    { name: 'ip',     header: 'Index IP',       column: 'ip',        kind: 'text',     max: 45 },
    { name: 'date',   header: 'Date',           column: 'date',      kind: 'date' },
  ],
  key: ['date', 'user', 'file'],
};

const QA_FORMAT = {
  fields: [
    { name: 'lot',    header: 'Lot',            column: 'lot',            kind: 'text',     max: 50 },
    { name: 'box',    header: 'Box',            column: 'box',            kind: 'text',     max: 50 },
    { name: 'file',   header: 'File',           column: 'file',           kind: 'required', max: 255 },
    { name: 'status', header: 'Current Status', column: 'current_status', kind: 'text',     max: 50 },
    { name: 'images', header: 'CBSLQA Images',  column: 'cbslqa_images',  kind: 'count' },
    { name: 'user',   header: 'CBSLQA User',    column: 'cbslqa_user',    kind: 'user' },
    { name: 'ip',     header: 'CBSL QA IP',     column: 'cbsl_qa_ip',     kind: 'text',     max: 45 },
    { name: 'date',   header: 'Date',           column: 'date',           kind: 'date' },
  ],
  key: ['file', 'user', 'date'],
};

// OPT entry reports: same layout, only the first count column differs.
const optEntryFormat = (countName, countHeader, countColumn) => ({
  fields: [
    { name: 'location', header: 'Location Name', column: 'location_name', kind: 'text', max: 150 },
    { name: 'date',     header: 'Date',          column: 'date',          kind: 'date' },
    { name: 'type',     header: 'Indexing Type', column: 'indexing_type', kind: 'text', max: 50 },
    { name: 'user',     header: 'User Name',     column: 'user_name',     kind: 'user' },
    { name: countName,  header: countHeader,     column: countColumn,     kind: 'count' },
    { name: 'pages',    header: 'Total Pages',   column: 'total_pages',   kind: 'count' },
    { name: 'owners',   header: 'Owner Count',   column: 'owner_count',   kind: 'count' },
  ],
  key: ['date', 'user'],
});

// Report tables a CSV can be imported into.
// The table name is only ever taken from this list, never from the request.
const REPORTS = {
  adminDbs1: { table: 'admin_dbs_1_report', label: 'ADMIN DBS 1', ...DBS_FORMAT },
  adminDbs2: { table: 'admin_dbs_2_report', label: 'ADMIN DBS 2', ...DBS_FORMAT },
  adminQa1:  { table: 'admin_qa_1_report',  label: 'ADMIN QA 1',  ...QA_FORMAT },
  adminQa2:  { table: 'admin_qa_2_report',  label: 'ADMIN QA 2',  ...QA_FORMAT },
  optEntryKhasra: {
    table: 'opt_entry_report_khasra', label: 'OPT ENTRY KHASRA',
    ...optEntryFormat('khasra', 'Khasra Count', 'khasra_count'),
  },
  optEntryNamantaran: {
    table: 'opt_entry_report_namantaran', label: 'OPT ENTRY NAMANTARAN',
    ...optEntryFormat('mutation', 'Mutation Count', 'mutation_count'),
  },
};

// Postgres array type used with unnest() for each field kind.
const PG_TYPE = { text: 'varchar', required: 'varchar', user: 'varchar', count: 'int', date: 'date' };

const MAX_ERRORS_REPORTED = 50;

// ---------------------------------------------------------------------
// Input helpers
// ---------------------------------------------------------------------
const normaliseHeader = (h) => String(h).replace(/[\s_-]+/g, '').toLowerCase();
const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

function optional(value, field, max) {
  const v = text(value);
  if (v && v.length > max) throw new Error(`${field} must be at most ${max} characters`);
  return v;
}

function required(value, field, max) {
  const v = optional(value, field, max);
  if (!v) throw new Error(`${field} is required`);
  return v;
}

// Whole number >= 0; blank means 0.
function imageCount(value, field) {
  const v = text(value);
  if (!v) return 0;
  if (!/^\d+$/.test(v)) throw new Error(`${field} must be a whole number (got '${v}')`);
  return Number(v);
}

// Accepts YYYY-MM-DD, DD-MM-YYYY or DD/MM/YYYY, optionally followed by a time
// (which is ignored). Returns 'YYYY-MM-DD'; rejects impossible dates like 30-02-2026.
function csvDate(value) {
  const v = text(value);
  if (!v) throw new Error('Date is required');
  const datePart = v.split(/[ T]/)[0];
  let y, m, d;
  let match;
  if ((match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(datePart))) {
    [, y, m, d] = match.map(Number);
  } else if ((match = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(datePart))) {
    [, d, m, y] = match.map(Number);
  } else {
    throw new Error(`Date must be YYYY-MM-DD or DD-MM-YYYY (got '${v}')`);
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new Error(`Date '${v}' is not a valid date`);
  }
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

// One field's raw CSV value -> stored value. Throws with a readable message.
function parseField(value, { kind, header, max }) {
  switch (kind) {
    case 'text':     return optional(value, header, max);
    case 'required': return required(value, header, max);
    // User names are stored lower-case, same as employee_details.
    case 'user':     return required(value, header, 50).toLowerCase();
    case 'count':    return imageCount(value, header);
    case 'date':     return csvDate(value);
    default:         throw new Error(`Unknown field kind '${kind}'`);
  }
}

// One CSV record (keyed by field name) -> row values. Throws with a readable message.
function toReportRow(record, centerCode, fields) {
  const row = { center_code: centerCode };
  for (const f of fields) row[f.name] = parseField(record[f.name], f);
  return row;
}

// ---------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------

/**
 * Read a CSV file and save its rows to a report table (one of REPORTS).
 *
 * Expected headers (comma- or tab-separated, any order, case-insensitive):
 *   DBS:        Lot, Box, File, Current Status, Index Images, Index User, Index IP, Date
 *   QA:         Lot, Box, File, Current Status, CBSLQA Images, CBSLQA User, CBSL QA IP, Date
 *   Khasra:     Location Name, Date, Indexing Type, User Name, Khasra Count, Total Pages, Owner Count
 *   Namantaran: Location Name, Date, Indexing Type, User Name, Mutation Count, Total Pages, Owner Count
 *
 * Each row's user (Index User / CBSLQA User / User Name) must exist in
 * employee_details with is_active = true.
 *
 * Only valid rows are saved; invalid rows are skipped and returned with the
 * reason (first MAX_ERRORS_REPORTED listed). If no row is valid, nothing is
 * saved and a 400 is thrown. A row whose primary key (report.key) already
 * exists is updated. If the same key appears more than once in the file, the
 * last valid row wins.
 *
 * @param {object}        report      one of REPORTS' values
 * @param {Buffer|string} csvContent  the uploaded file's contents
 * @param {string}        centerCode  saved as center_code on every row; must exist in centers
 * @returns {Promise<{total:number, inserted:number, updated:number, duplicatesInFile:number,
 *                    skipped:number, skippedRows:{line:number, error:string}[]}>}
 */
async function importReportCsv(report, csvContent, centerCode) {
  if (!Object.values(REPORTS).includes(report)) {
    throw new Error('Unknown report');
  }
  const { table, fields, key } = report;
  const userField = fields.find((f) => f.kind === 'user');

  const center = text(centerCode);
  if (!center) throw new UploadError(400, 'center_code is required');
  const centerKey = center.toUpperCase();
  if (centerKey.length > 30) throw new UploadError(400, 'center_code must be at most 30 characters');

  const { rowCount: centerExists } = await pool.query(
    'SELECT 1 FROM centers WHERE center_code = $1',
    [centerKey]
  );
  if (!centerExists) throw new UploadError(400, `center_code '${centerKey}' does not exist`);

  // Parse.
  const fieldByHeader = new Map(fields.map((f) => [normaliseHeader(f.header), f.name]));
  let records;
  try {
    records = parse(csvContent, {
      bom: true,                 // files saved from Excel start with a BOM
      delimiter: [',', '\t'],
      columns: (csvHeaders) => {
        const found = csvHeaders.map(normaliseHeader);
        const missing = fields
          .map((f) => f.header)
          .filter((h) => !found.includes(normaliseHeader(h)));
        if (missing.length) {
          throw new UploadError(400, `CSV is missing column(s): ${missing.join(', ')}`);
        }
        // Unknown columns are ignored (mapped to false).
        return found.map((h) => fieldByHeader.get(h) || false);
      },
      skip_empty_lines: true,
      relax_column_count: true,
    });
  } catch (err) {
    if (err instanceof UploadError) throw err;
    throw new UploadError(400, `Could not read CSV: ${err.message}`);
  }
  if (!records.length) throw new UploadError(400, 'CSV has no data rows');

  // Validate every row; line 1 is the header, so data row i is on line i + 2.
  const checked = records.map((record, i) => {
    try {
      return { line: i + 2, row: toReportRow(record, centerKey, fields) };
    } catch (err) {
      return { line: i + 2, error: err.message };
    }
  });

  // The user must be an active employee in employee_details
  // (one query for all distinct users in the file).
  const userNames = [...new Set(checked.filter((c) => c.row).map((c) => c.row[userField.name]))];
  const { rows: employees } = await pool.query(
    'SELECT user_name, is_active FROM employee_details WHERE user_name = ANY($1::varchar[])',
    [userNames]
  );
  const isActiveByUser = new Map(employees.map((e) => [e.user_name, e.is_active]));

  const errors = [];
  const byKey = new Map();
  let validCount = 0;
  for (const { line, row, error } of checked) {
    if (error) {
      errors.push({ line, error });
      continue;
    }
    const user = row[userField.name];
    if (!isActiveByUser.has(user)) {
      errors.push({ line, error: `${userField.header} '${user}' is not in employee details` });
    } else if (!isActiveByUser.get(user)) {
      errors.push({ line, error: `${userField.header} '${user}' is not an active employee` });
    } else {
      validCount++;
      byKey.set(key.map((k) => row[k]).join('|'), row);
    }
  }
  if (!validCount) {
    throw new UploadError(
      400,
      'No valid rows in the CSV; nothing was saved',
      errors.slice(0, MAX_ERRORS_REPORTED)
    );
  }

  // Save all rows in one statement (one array per column).
  // Table and column names come from REPORTS, never from the request.
  const rows = [...byKey.values()];
  const insertFields = [
    ...fields,
    { name: 'center_code', column: 'center_code', kind: 'text' },
  ];
  const columnOf = (name) => insertFields.find((f) => f.name === name).column;
  const insertCols = insertFields.map((f) => f.column).join(', ');
  const arrays = insertFields.map((f, i) => `$${i + 1}::${PG_TYPE[f.kind]}[]`).join(', ');
  const updates = insertFields
    .filter((f) => !key.includes(f.name))
    .map((f) => `${f.column} = EXCLUDED.${f.column}`)
    .join(', ');
  const { rows: result } = await pool.query(
    `INSERT INTO ${table} (${insertCols})
     SELECT * FROM unnest(${arrays})
     ON CONFLICT (${key.map(columnOf).join(', ')}) DO UPDATE SET ${updates}
     RETURNING (xmax = 0) AS inserted`,
    insertFields.map((f) => rows.map((r) => r[f.name]))
  );

  const inserted = result.filter((r) => r.inserted).length;
  return {
    total: records.length,
    inserted,
    updated: result.length - inserted,
    duplicatesInFile: validCount - rows.length,
    skipped: errors.length,
    skippedRows: errors.slice(0, MAX_ERRORS_REPORTED),
  };
}

const importAdminDbs1Csv = (csvContent, centerCode) =>
  importReportCsv(REPORTS.adminDbs1, csvContent, centerCode);

const importAdminDbs2Csv = (csvContent, centerCode) =>
  importReportCsv(REPORTS.adminDbs2, csvContent, centerCode);

const importAdminQa1Csv = (csvContent, centerCode) =>
  importReportCsv(REPORTS.adminQa1, csvContent, centerCode);

const importAdminQa2Csv = (csvContent, centerCode) =>
  importReportCsv(REPORTS.adminQa2, csvContent, centerCode);

const importOptEntryKhasraCsv = (csvContent, centerCode) =>
  importReportCsv(REPORTS.optEntryKhasra, csvContent, centerCode);

const importOptEntryNamantaranCsv = (csvContent, centerCode) =>
  importReportCsv(REPORTS.optEntryNamantaran, csvContent, centerCode);

// ---------------------------------------------------------------------
// Routes (mounted at /upload in index.js)
// ---------------------------------------------------------------------
const router = express.Router();

// Keep the file in memory (no temp files); reject anything over 10 MB or not .csv.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/\.csv$/i.test(file.originalname)) return cb(null, true);
    cb(new UploadError(400, 'Only .csv files are allowed'));
  },
});

function sendError(res, err, action) {
  if (err instanceof UploadError) {
    return res.status(err.status).json({ error: err.message, ...(err.details && { rows: err.details }) });
  }
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'File is larger than 10 MB' : err.message });
  }
  console.error(`Error ${action}:`, err);
  res.status(500).json({ error: 'Internal Server Error' });
}

// Handler that takes the uploaded CSV and passes it to importFn(buffer, centerCode).
function csvUploadHandler(importFn, label) {
  return (req, res) => {
    upload.single('file')(req, res, async (uploadErr) => {
      if (uploadErr) return sendError(res, uploadErr, 'uploading CSV');
      try {
        if (!req.file) throw new UploadError(400, "No file uploaded (form field must be named 'file')");
        const centerCode = (req.body && req.body.center_code) || req.query.center_code;
        res.status(201).json(await importFn(req.file.buffer, centerCode));
      } catch (err) {
        sendError(res, err, `importing ${label} CSV`);
      }
    });
  };
}

// All routes take multipart/form-data: file=<the .csv>, center_code=<code>
router.post('/admin-dbs-1', csvUploadHandler(importAdminDbs1Csv, REPORTS.adminDbs1.label)); // POST /upload/admin-dbs-1
router.post('/admin-dbs-2', csvUploadHandler(importAdminDbs2Csv, REPORTS.adminDbs2.label)); // POST /upload/admin-dbs-2
router.post('/admin-qa-1',  csvUploadHandler(importAdminQa1Csv,  REPORTS.adminQa1.label));  // POST /upload/admin-qa-1
router.post('/admin-qa-2',  csvUploadHandler(importAdminQa2Csv,  REPORTS.adminQa2.label));  // POST /upload/admin-qa-2
router.post('/opt-entry-khasra',     csvUploadHandler(importOptEntryKhasraCsv,     REPORTS.optEntryKhasra.label));     // POST /upload/opt-entry-khasra
router.post('/opt-entry-namantaran', csvUploadHandler(importOptEntryNamantaranCsv, REPORTS.optEntryNamantaran.label)); // POST /upload/opt-entry-namantaran

module.exports = {
  importAdminDbs1Csv,
  importAdminDbs2Csv,
  importAdminQa1Csv,
  importAdminQa2Csv,
  importOptEntryKhasraCsv,
  importOptEntryNamantaranCsv,
  router,
};
