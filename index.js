const express = require('express')
 
const app = express();
app.use(express.json());
const pool = require('./db');
const initDb = require('./db/initDb');
const centerOpt = require('./modules/center_opt');
const masterData = require('./modules/master_data');
const employeeOpt = require('./modules/employee_opt');
const uploadCsv = require('./modules/upload_csv');
const reportData = require('./modules/report_data');
const optEntryKhasra = require('./modules/opt_entry_khasra');
const optEntryNamantaran = require('./modules/opt_entry_namantaran');
const deleteReport = require('./modules/delete_report');
const optEntrySummary = require('./modules/opt_entry_summary');
const _app_Port = 5025;

app.use('/centers', centerOpt.router);
app.use('/master', masterData.router);
app.use('/employees', employeeOpt.router);
app.use('/upload', uploadCsv.router);
app.use('/reports', reportData.router);
app.use('/opt-entry/khasra', optEntryKhasra.router);
app.use('/opt-entry/namantaran', optEntryNamantaran.router);
app.use('/opt-entry/summary', optEntrySummary.router);
app.use('/delete-report', deleteReport.router);

app.get('/users', async (req, res) => {
  try {
    const users = await getUsers();
    res.json(users);
  } catch (error) {
    console.error('Error retrieving users:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

async function getUsers() {
  const { rows } = await pool.query('SELECT * FROM users;');
  console.log('Retrieved users:', rows);
  return rows;
}



// Create tables / insert master data first, then start accepting requests.
initDb()
  .then(() => {
    app.listen(_app_Port, () => {
      console.log("listening on " + _app_Port + " ");
    });
  })
  .catch((err) => {
    // Log the whole error: some (e.g. ECONNREFUSED AggregateError) have an empty message.
    console.error(
      `Database initialisation failed (host=${process.env.PGHOST || '<not set>'}, ` +
        `port=${process.env.PGPORT || '<not set>'}, db=${process.env.PGDATABASE || '<not set>'}):`,
      err
    );
    process.exit(1);
  });