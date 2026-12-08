// Ledger access: which accounting systems a staff member sees clients in (set on MTA KPI's Manage Staff
// Members page, saved in akrio_staff_users.ledger_access). It only narrows the per-client assignments;
// NULL means no limit; admins are never limited. MySQL is replaced by a stand-in. Made-up data.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'akrio-ledger-access-'));
process.env.XERO_DASHBOARD_DB_PATH = path.join(dir, 'test.db');

// A stand-in pool that records every query; `columnPresent` decides what the information_schema check sees.
const pool = {
  calls: [], columnPresent: true, alterFails: null, rows: [],
  async query(sql, params) {
    this.calls.push({ sql, params });
    if (/information_schema\.COLUMNS/.test(sql)) return [this.columnPresent ? [{ 1: 1 }] : [], []];
    if (/ALTER TABLE akrio_staff_users/.test(sql)) {
      if (this.alterFails) throw this.alterFails;
      this.columnPresent = true;
      return [{}, []];
    }
    return [this.rows, []];
  },
  async getConnection() {
    return { query: (sql, params) => this.query(sql, params), release: () => {} };
  },
};
const poolPath = require.resolve('../src/db/mysqlPool');
require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: { getPool: () => pool } };

const { LEDGER_KEYS, parseLedgerAccess, staffAllowsLedger } = require('../src/services/staffPermissions');
const { requireStaffLedger } = require('../src/middleware/ledgerAccess');
const { ledgerOf } = require('../src/services/ledgers');

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

// Each test gets a fresh copy of queries.js, so the cached column check starts again.
function freshQueries() {
  delete require.cache[require.resolve('../src/db/queries')];
  return require('../src/db/queries');
}

test('the ledger setting is read the same way everywhere: NULL is no limit, words are kept in a fixed order', () => {
  assert.deepEqual(LEDGER_KEYS, ['xero', 'freeagent', 'quickbooks', 'zoho']);
  assert.equal(parseLedgerAccess(null), null);
  assert.equal(parseLedgerAccess(undefined), null);
  assert.deepEqual(parseLedgerAccess('zoho'), ['zoho']);
  assert.deepEqual(parseLedgerAccess(' Zoho , XERO,sage '), ['xero', 'zoho']);
  assert.deepEqual(parseLedgerAccess(''), []);
});

test('staffAllowsLedger: no row or no limit allows every ledger; a list allows only its ledgers', () => {
  for (const key of LEDGER_KEYS) {
    assert.equal(staffAllowsLedger(null, key), true);
    assert.equal(staffAllowsLedger({ ledger_access: null }, key), true);
  }
  const uae = { ledger_access: 'zoho' };
  assert.equal(staffAllowsLedger(uae, 'zoho'), true);
  assert.equal(staffAllowsLedger(uae, 'xero'), false);
  assert.equal(staffAllowsLedger({ ledger_access: '' }, 'xero'), false);
});

test('the SQL ledger rule matches ledgerOf for every kind of client id', () => {
  // The CASE in queries.js, written out the same way in JS: keep the two in step.
  const sqlRule = org => {
    if (org.xero_tenant_id) return 'xero';
    const id = org.freeagent_company_id || '';
    if (id.toLowerCase().startsWith('qbo-')) return 'quickbooks';
    if (id.toLowerCase().startsWith('zoho-')) return 'zoho';
    if (id) return 'freeagent';
    return null;
  };
  const orgs = [
    { xero_tenant_id: 'aaaa-bbbb', freeagent_company_id: null },
    { xero_tenant_id: null, freeagent_company_id: '35963' },
    { xero_tenant_id: null, freeagent_company_id: 'fas-1234' },
    { xero_tenant_id: null, freeagent_company_id: 'qbo-9130354851' },
    { xero_tenant_id: null, freeagent_company_id: 'zoho-60012345678' },
    { xero_tenant_id: null, freeagent_company_id: null },
    { xero_tenant_id: '', freeagent_company_id: '' },
  ];
  for (const org of orgs) assert.equal(sqlRule(org), ledgerOf(org), JSON.stringify(org));
  const source = fs.readFileSync(path.join(__dirname, '../src/db/queries.js'), 'utf8');
  assert.match(source, /WHEN o\.xero_tenant_id IS NOT NULL AND o\.xero_tenant_id <> '' THEN 'xero'/);
  assert.match(source, /WHEN o\.freeagent_company_id LIKE 'qbo-%' THEN 'quickbooks'/);
  assert.match(source, /WHEN o\.freeagent_company_id LIKE 'zoho-%' THEN 'zoho'/);
  assert.match(source, /WHEN o\.freeagent_company_id IS NOT NULL AND o\.freeagent_company_id <> '' THEN 'freeagent'/);
});

test('staffHasOrgAccess and getOrgIdsForStaff need the assignment AND the ledger once the column exists', async () => {
  pool.calls = []; pool.columnPresent = true; pool.alterFails = null; pool.rows = [{ org_id: 7 }];
  const queries = freshQueries();
  assert.equal(await queries.staffHasOrgAccess(3, 7), true);
  assert.deepEqual(await queries.getOrgIdsForStaff(3), [7]);
  const reads = pool.calls.filter(call => /akrio_staff_org_access/.test(call.sql));
  assert.equal(reads.length, 2);
  for (const call of reads) {
    assert.match(call.sql, /JOIN akrio_staff_users su ON su\.id = soa\.staff_id/);
    assert.match(call.sql, /JOIN akrio_organisations o ON o\.id = soa\.org_id/);
    assert.match(call.sql, /su\.ledger_access IS NULL OR FIND_IN_SET\(CASE/);
  }
  assert.deepEqual(reads[0].params, [3, 7]);
  assert.deepEqual(reads[1].params, [3]);
  // The column is checked once, not on every request.
  assert.equal(pool.calls.filter(call => /information_schema/.test(call.sql)).length, 1);
});

test('getAssignedOrgIdsForStaff (admin screens) ignores the ledger, so saving assignments keeps hidden clients', async () => {
  pool.calls = []; pool.columnPresent = true; pool.rows = [{ org_id: 1 }, { org_id: 2 }];
  const queries = freshQueries();
  assert.deepEqual(await queries.getAssignedOrgIdsForStaff(3), [1, 2]);
  const [read] = pool.calls.filter(call => /akrio_staff_org_access/.test(call.sql));
  assert.doesNotMatch(read.sql, /ledger_access/);
});

test('a missing column is added; if that fails, access falls back to the assignments (nobody is locked out)', async () => {
  pool.calls = []; pool.columnPresent = false; pool.alterFails = null; pool.rows = [{ 1: 1 }];
  let queries = freshQueries();
  assert.equal(await queries.staffHasOrgAccess(3, 7), true);
  assert.ok(pool.calls.some(call => /ALTER TABLE akrio_staff_users ADD COLUMN ledger_access VARCHAR\(64\) NULL/.test(call.sql)));
  // The ALTER waits at most 5 s for the table, and the pooled connection is put back to normal.
  const sqls = pool.calls.map(call => call.sql);
  const alterAt = sqls.findIndex(sql => /ALTER TABLE/.test(sql));
  assert.equal(sqls[alterAt - 1], 'SET SESSION lock_wait_timeout = 5');
  assert.equal(sqls[alterAt + 1], 'SET SESSION lock_wait_timeout = DEFAULT');
  assert.match(pool.calls.at(-1).sql, /FIND_IN_SET/);

  // Added at the same moment by MTA KPI: the duplicate-column error counts as present.
  pool.calls = []; pool.columnPresent = false; pool.alterFails = Object.assign(new Error('Duplicate column'), { errno: 1060 });
  queries = freshQueries();
  assert.equal(await queries.staffLedgerColumnReady(), true);

  pool.calls = []; pool.columnPresent = false; pool.alterFails = Object.assign(new Error('ALTER command denied'), { errno: 1142 });
  queries = freshQueries();
  const originalError = console.error;
  console.error = () => {};
  try {
    assert.equal(await queries.staffHasOrgAccess(3, 7), true);
    assert.deepEqual(await queries.getOrgIdsForStaff(3), [undefined]);
  } finally {
    console.error = originalError;
  }
  const reads = pool.calls.filter(call => /akrio_staff_org_access/.test(call.sql));
  assert.equal(reads.length, 2);
  for (const call of reads) assert.doesNotMatch(call.sql, /ledger_access/);
  // Not retried on every request after a failure.
  assert.equal(pool.calls.filter(call => /information_schema/.test(call.sql)).length, 1);
  pool.alterFails = null; pool.columnPresent = true;
});

async function request(app, url) {
  const server = app.listen(0);
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}${url}`);
    return { status: res.status, text: await res.text() };
  } finally {
    server.close();
  }
}

test('connect routes: staff without the ledger are refused; admins, unlimited staff and allowed staff go through', async () => {
  const staffRows = { 1: { id: 1, ledger_access: 'zoho' }, 2: { id: 2, ledger_access: null }, 3: { id: 3, ledger_access: 'xero,zoho' } };
  const cases = [
    { session: { staffId: 1, staffRole: 'staff' }, ledger: 'xero', status: 403 },
    { session: { staffId: 1, staffRole: 'staff' }, ledger: 'zoho', status: 200 },
    { session: { staffId: 2, staffRole: 'staff' }, ledger: 'quickbooks', status: 200 },
    { session: { staffId: 3, staffRole: 'staff' }, ledger: 'xero', status: 200 },
    { session: { staffId: 3, staffRole: 'staff' }, ledger: 'freeagent', status: 403 },
    { session: { staffId: 1, staffRole: 'admin' }, ledger: 'xero', status: 200 },
    { session: { staffId: 1, staffRole: 'super_admin' }, ledger: 'freeagent', status: 200 },
  ];
  for (const { session, ledger, status } of cases) {
    const app = express();
    app.use((req, res, next) => { req.session = session; next(); });
    app.get('/connect', requireStaffLedger(ledger, { getStaffById: async id => staffRows[id] || null }), (req, res) => res.send('ok'));
    const res = await request(app, '/connect');
    assert.equal(res.status, status, `${JSON.stringify(session)} ${ledger}`);
    if (status === 403) assert.match(res.text, /is not one of your ledgers/);
  }
});

test('a column check that hangs never holds staff pages: after 3 s access uses the assignments alone', async () => {
  pool.calls = []; pool.columnPresent = true; pool.rows = [{ org_id: 5 }];
  const queries = freshQueries();
  const hang = new Promise(() => {});
  const realQuery = pool.query;
  pool.query = async function (sql, params) {
    if (/information_schema/.test(sql)) { this.calls.push({ sql, params }); return hang; }
    return realQuery.call(this, sql, params);
  };
  try {
    const started = Date.now();
    assert.deepEqual(await queries.getOrgIdsForStaff(3), [5]);
    const waited = Date.now() - started;
    assert.ok(waited >= 2900 && waited < 4500, `waited ${waited} ms`);
    const read = pool.calls.find(call => /akrio_staff_org_access/.test(call.sql));
    assert.doesNotMatch(read.sql, /ledger_access/);
  } finally {
    pool.query = realQuery;
  }
});
