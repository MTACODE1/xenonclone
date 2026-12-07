// FreeAgent clients added through the practice login and read by the Akrio Verify browser extension
// (routes/freeagentScreen.js). Their own tables, created on first use like the Zoho bank-screen tables, so nothing
// the Xero, Zoho or FreeAgent-API clients use is changed.
//   akrio_freeagent_screen_clients: which practice each client was added from, and the FreeAgent address it was
//     first read at (a later read must land on the same one).
//   akrio_freeagent_screen_reads: one row per read: when, by whom, how many documents, and the bank accounts summary.
// The documents themselves go to the same entity cache a FreeAgent API sync fills, so the checks run unchanged.
const { getPool } = require('./mysqlPool');

let tableReady = null;
function ensureTables(pool = getPool()) {
  if (!tableReady) {
    tableReady = (async () => {
      await pool.query(`CREATE TABLE IF NOT EXISTS akrio_freeagent_screen_clients (
        org_id INT NOT NULL PRIMARY KEY,
        client_id VARCHAR(12) NOT NULL,
        practice_host VARCHAR(80) NOT NULL,
        client_host VARCHAR(80) NULL,
        added_by_staff_id INT NULL,
        added_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uq_freeagent_screen_client (practice_host, client_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await pool.query(`CREATE TABLE IF NOT EXISTS akrio_freeagent_screen_reads (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        org_id INT NOT NULL,
        client_host VARCHAR(80) NOT NULL,
        invoice_count INT NOT NULL,
        bill_count INT NOT NULL,
        credit_note_count INT NOT NULL,
        contact_count INT NOT NULL,
        bank_json MEDIUMTEXT NOT NULL,
        read_by_staff_id INT NULL,
        read_by_name VARCHAR(255) NULL,
        read_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_freeagent_screen_reads_org (org_id, id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      // Added 7 Dec 2026 (lock date and year end); the table may already exist without them.
      for (const [column, type] of [['lock_date', 'DATE NULL'], ['year_end_day', 'TINYINT NULL'], ['year_end_month', 'TINYINT NULL']]) {
        const [present] = await pool.query(
          `SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'akrio_freeagent_screen_reads' AND COLUMN_NAME = ?`, [column]);
        if (!present.length) await pool.query(`ALTER TABLE akrio_freeagent_screen_reads ADD COLUMN ${column} ${type}`);
      }
    })().catch(error => { tableReady = null; throw error; });
  }
  return tableReady;
}

async function rememberScreenClient(orgId, { clientId, practiceHost, staffId = null }, { pool = getPool() } = {}) {
  await ensureTables(pool);
  await pool.query(
    `INSERT INTO akrio_freeagent_screen_clients (org_id, client_id, practice_host, added_by_staff_id) VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE practice_host = VALUES(practice_host)`,
    [orgId, clientId, practiceHost, staffId]
  );
}

async function getScreenClients({ pool = getPool() } = {}) {
  await ensureTables(pool);
  const [rows] = await pool.query(`
    SELECT c.org_id, c.client_id, c.practice_host, c.client_host,
           (SELECT MAX(r.read_at) FROM akrio_freeagent_screen_reads r WHERE r.org_id = c.org_id) AS last_read_at,
           -- A read from before 7 Dec 2026's lock date and year end change has no year end: it is read again.
           (SELECT r.year_end_month IS NOT NULL FROM akrio_freeagent_screen_reads r WHERE r.org_id = c.org_id ORDER BY r.id DESC LIMIT 1) AS last_read_complete
    FROM akrio_freeagent_screen_clients c`);
  return new Map(rows.map(row => [row.org_id, row]));
}

// The practice-login clients with what the extension needs to read each, in one query: only these clients and
// their latest read, not every Verify client with its health score (that took about 33 s, near the 60 s limit).
async function getScreenClientOrgs({ pool = getPool() } = {}) {
  await ensureTables(pool);
  const [rows] = await pool.query(`
    SELECT o.id, o.name, o.freeagent_company_id, o.xero_tenant_id, o.connection_status,
           c.client_id, c.practice_host, c.client_host,
           r.read_at AS last_read_at, (r.year_end_month IS NOT NULL) AS last_read_complete
    FROM akrio_freeagent_screen_clients c
    JOIN akrio_organisations o ON o.id = c.org_id
    LEFT JOIN (SELECT org_id, MAX(id) AS id FROM akrio_freeagent_screen_reads GROUP BY org_id) latest ON latest.org_id = c.org_id
    LEFT JOIN akrio_freeagent_screen_reads r ON r.id = latest.id
    ORDER BY o.name`);
  return rows;
}

async function getScreenClient(orgId, { pool = getPool() } = {}) {
  return (await getScreenClients({ pool })).get(orgId) || null;
}

// The FreeAgent address a client is read at is kept from its first read on.
async function setClientHost(orgId, clientHost, { pool = getPool() } = {}) {
  await ensureTables(pool);
  await pool.query(`UPDATE akrio_freeagent_screen_clients SET client_host = ? WHERE org_id = ? AND client_host IS NULL`, [clientHost, orgId]);
}

async function saveScreenRead(orgId, reading, staff = {}, { pool = getPool() } = {}) {
  await ensureTables(pool);
  const [result] = await pool.query(
    `INSERT INTO akrio_freeagent_screen_reads (org_id, client_host, invoice_count, bill_count, credit_note_count, contact_count,
       bank_json, read_by_staff_id, read_by_name, lock_date, year_end_day, year_end_month) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [orgId, reading.clientHost, reading.invoices.length, reading.bills.length, reading.creditNotes.length, reading.contacts.length,
      JSON.stringify(reading.bankAccounts), staff.id ?? null, staff.name ?? null,
      reading.lockDate || null, reading.yearEnd ? reading.yearEnd.day : null, reading.yearEnd ? reading.yearEnd.month : null]
  );
  return result.insertId;
}

async function getLatestScreenRead(orgId, { pool = getPool() } = {}) {
  await ensureTables(pool);
  const [rows] = await pool.query(`SELECT *, DATE_FORMAT(lock_date, '%Y-%m-%d') AS lock_date_text
    FROM akrio_freeagent_screen_reads WHERE org_id = ? ORDER BY id DESC LIMIT 1`, [orgId]);
  if (!rows.length) return null;
  const row = rows[0];
  let bankAccounts = [];
  try { bankAccounts = JSON.parse(row.bank_json); } catch (error) { bankAccounts = []; }
  return {
    id: row.id, clientHost: row.client_host, readAt: row.read_at, readBy: row.read_by_name,
    counts: { invoices: row.invoice_count, bills: row.bill_count, creditNotes: row.credit_note_count, contacts: row.contact_count },
    bankAccounts,
    lockDate: row.lock_date_text || null,
    yearEnd: row.year_end_day && row.year_end_month ? { day: row.year_end_day, month: row.year_end_month } : null,
  };
}

async function hasScreenRead(orgId, { pool = getPool() } = {}) {
  await ensureTables(pool);
  const [rows] = await pool.query(`SELECT 1 FROM akrio_freeagent_screen_reads WHERE org_id = ? LIMIT 1`, [orgId]);
  return rows.length > 0;
}

module.exports = {
  ensureTables, rememberScreenClient, getScreenClients, getScreenClientOrgs, getScreenClient, setClientHost, saveScreenRead, getLatestScreenRead, hasScreenRead,
};
