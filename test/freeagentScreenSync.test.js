// A FreeAgent client added through the practice login ("fas-<id>") is synced from the copy the extension saved:
// its checks run on the stored documents and FreeAgent's API is never called; an API client is unchanged.
const test = require('node:test');
const assert = require('node:assert/strict');

const stub = (relative, exports) => {
  const resolved = require.resolve(relative);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
const apiCalls = [];
const stored = { invoice: [{ invoiceID: '1', type: 'ACCREC' }], contact: [], credit_note: [] };
let hasRead = true;
stub('../src/db/xeroCacheStore', { hydrateOrgIfEmpty: async () => {}, drain: async () => {} });
stub('../src/services/freeagentAdapter', new Proxy({}, { get: (target, name) => async () => { apiCalls.push(name); return []; } }));
stub('../src/db/freeagentScreenReads', { getLatestScreenRead: async () => (hasRead ? { lockDate: '2023-01-29' } : null) });
stub('../src/db/queries', {
  getOrganisationByFreeAgentCompanyId: async id => ({ id: 3, name: 'Made Up Ltd', freeagent_company_id: id, financial_year_end_day: 29, financial_year_end_month: 1 }),
  upsertFreeAgentOrganisation: async () => {},
  mergeEntityCacheAsync: async () => { apiCalls.push('merge'); },
  getCachedEntitiesAsync: async (orgId, type) => stored[type],
  getEntityCacheWatermark: () => null,
  createSyncRun: async () => 1, finishSyncRun: async () => {},
});
const seen = [];
stub('../src/services/ledgerChecks', { runLedgerChecks: async args => { seen.push(args); return { ok: true }; } });

const { syncFreeAgentOrganisation } = require('../src/services/freeagentSync');

test('a practice-login client runs its checks on the saved read, with no FreeAgent call', async () => {
  await syncFreeAgentOrganisation('fas-175741', null, { period: { type: 'last_12_months' } });
  assert.deepEqual(apiCalls, []);
  assert.deepEqual(seen[0].invoices, stored.invoice);
  assert.deepEqual(seen[0].credits, [], 'no credit notes is a real answer, not missing data');
  assert.equal(seen[0].ledger.exchangeRates, true, 'foreign documents are counted at FreeAgent\'s converted figure');
  assert.equal(seen[0].baseCurrency, 'GBP');
  // The lock date read from FreeAgent's Account Locking page starts "Since lock date", as for Xero and Zoho.
  assert.equal(seen[0].lockDate, '2023-01-29');
  assert.equal(seen[0].period.start, '2023-01-29');
});

test('a practice-login client never read yet says how to read it', async () => {
  hasRead = false;
  await assert.rejects(syncFreeAgentOrganisation('fas-175742', null, {}), /Read from FreeAgent/);
  hasRead = true;
});

test('an API-connected FreeAgent client still reads FreeAgent as before', async () => {
  apiCalls.length = 0;
  await syncFreeAgentOrganisation('35963', null, {});
  assert.ok(apiCalls.includes('fetchAllInvoices') && apiCalls.includes('merge'));
  assert.equal(seen[seen.length - 1].ledger.exchangeRates, undefined, 'an API client is unchanged');
  assert.equal(seen[seen.length - 1].lockDate, null, 'an API client still has no lock date');
});
