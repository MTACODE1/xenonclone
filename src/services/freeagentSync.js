const { hydrateOrgIfEmpty, drain: drainXeroCacheSaves } = require('../db/xeroCacheStore');
const {
  fetchAllInvoices, fetchAllBills, fetchAllContacts, fetchAllCreditNotes, fetchContactsById,
} = require('./freeagentAdapter');
const {
  getOrganisationByFreeAgentCompanyId, upsertFreeAgentOrganisation,
  mergeEntityCacheAsync, getCachedEntitiesAsync, getEntityCacheWatermark,
  createSyncRun, finishSyncRun,
} = require('../db/queries');
const { resolvePeriod } = require('./periodResolver');
const { runLedgerChecks } = require('./ledgerChecks');

// FreeAgent sync — deliberately NOT the same code path as runSync (xeroSync.js). Xero's runSync
// unconditionally calls ~8 Xero-only endpoints before it ever reaches scoring (org settings, bank
// transactions, payments, tax rates, journals, chart of accounts, Companies House) — none of those
// have a FreeAgent equivalent yet. Bolting a provider-branch into that 2000-line function to reach
// a handful of checks would touch code every live Xero client depends on today. This runs its own
// fetches through the same entity cache (mergeEntityCache/getCachedEntities — already
// provider-agnostic) and computes only the checks that need invoices/bills/credit notes/contacts.
// Every other check simply has no issue row for this run, which is the same "will show as Not
// synced" state a failed Xero check already leaves behind — see the try/catch convention around
// each check in runSync. Two checks (old_purchase_credits, contact_defaults) have no FreeAgent
// equivalent at all — see the not_applicable_freeagent block below — and are marked "Not
// applicable" rather than left on "Not synced" forever. A later stage will add bank
// transactions/explanations + chart of accounts (categories) + tax rates to unlock the remaining
// ~14 checks.

// Every FreeAgent sync reads the whole list (since 24 Nov 2026). A full read is what removes a
// document deleted in FreeAgent from the cache, and it replaced the caches built while paging was
// broken (first 25 rows only). FreeAgent clients are few; set FREEAGENT_INCREMENTAL=1 to go back
// to reading only what changed since the last sync.
function incrementalSince(orgId, entityType, options) {
  if (options.cacheOnly || options.forceFullRefresh) return undefined;
  if (process.env.FREEAGENT_INCREMENTAL !== '1') return undefined;
  const watermark = getEntityCacheWatermark(orgId, entityType);
  if (!watermark) return undefined;
  return new Date(new Date(watermark).getTime() - 5 * 60 * 1000);
}

// A client added through the practice login and read by the browser extension ("fas-<practice client id>",
// routes/freeagentScreen.js) has no API connection: its documents are whatever the last extension read saved, so
// every sync of it, the nightly one included, works the checks out again from that saved copy and never calls
// FreeAgent. An empty list is a real answer there (a client with no credit notes), not missing data.
const SCREEN_PREFIX = 'fas-';
const isScreenClient = companyId => String(companyId || '').startsWith(SCREEN_PREFIX);

async function refreshCachedEntities(orgId, runId, entityType, fetcher, options) {
  await hydrateOrgIfEmpty(orgId);
  if (options.screenRead) return getCachedEntitiesAsync(orgId, entityType);
  if (options.cacheOnly) {
    const cached = await getCachedEntitiesAsync(orgId, entityType);
    if (!cached.length) throw new Error(`No cached ${entityType} data is available`);
    return cached;
  }
  const since = incrementalSince(orgId, entityType, options);
  const fetched = await fetcher(since);
  // Written and read in steps, so a large client does not hold the server (queries.js).
  await mergeEntityCacheAsync(orgId, entityType, fetched, { runId, fullRefresh: !since });
  await drainXeroCacheSaves();
  return getCachedEntitiesAsync(orgId, entityType);
}

const syncsInProgress = new Set();

async function syncFreeAgentOrganisation(companyId, progressCallback, options = {}) {
  if (syncsInProgress.has(companyId)) {
    throw new Error('A sync is already in progress for this organisation — please wait for it to finish.');
  }
  syncsInProgress.add(companyId);
  const existing = await getOrganisationByFreeAgentCompanyId(companyId);
  if (!existing) {
    syncsInProgress.delete(companyId);
    throw new Error('Organisation not found');
  }
  const runId = await createSyncRun(existing.id, options.checkType ? `check:${options.checkType}` : 'full');
  try {
    return await runFreeAgentSync(companyId, progressCallback, { ...options, runId });
  } catch (error) {
    await finishSyncRun(runId, 'failed', error.message);
    throw error;
  } finally {
    syncsInProgress.delete(companyId);
  }
}

async function runFreeAgentSync(companyId, progressCallback, options = {}) {
  const emit = progressCallback || (() => {});
  emit({ step: 'start', message: 'Starting sync...' });

  const org = await getOrganisationByFreeAgentCompanyId(companyId);
  if (!org) throw new Error('Organisation not found');
  const orgId = org.id;
  const runId = options.runId;
  let lockDate = null;
  if (isScreenClient(companyId)) {
    await hydrateOrgIfEmpty(orgId);
    const latest = await require('../db/freeagentScreenReads').getLatestScreenRead(orgId);
    if (!latest) {
      throw new Error('This FreeAgent client has not been read yet. Click "Read from FreeAgent" on its page (the Akrio Verify extension and the practice login are needed).');
    }
    options = { ...options, screenRead: true };
    // A practice-login client: the lock date from FreeAgent's Account Locking page at the last read, and the year end
    // saved on the client from its accounting periods (routes/freeagentScreen.js), as Xero and Zoho clients have.
    lockDate = latest.lockDate || null;
  }

  // An API client still has no lock date or year end wired up (Stage 2): resolved with no lock-date override, as
  // before. A practice-login client uses the lock date and year end read from FreeAgent's settings pages.
  const period = resolvePeriod(options.period || {}, {
    lockDate, ledgerName: 'FreeAgent', asOf: options.asOf,
    ...(options.screenRead ? {
      financialYearEndDay: org.financial_year_end_day ?? undefined, financialYearEndMonth: org.financial_year_end_month ?? undefined,
    } : {}),
  });

  // Contacts are read once and shared by the invoice, bill and credit note reads (they used to be
  // read four times per sync).
  let contactsByUrl = null;
  const contactMap = async () => (contactsByUrl = contactsByUrl || await fetchContactsById(companyId));

  emit({ step: 'fetch_invoices', message: 'Refreshing invoice and bill cache...' });
  const invoices = await refreshCachedEntities(
    orgId, runId, 'invoice',
    async since => [
      ...(await fetchAllInvoices(companyId, since, await contactMap())),
      ...(await fetchAllBills(companyId, since, await contactMap())),
    ],
    options
  );

  emit({ step: 'fetch_contacts', message: 'Refreshing contact cache...' });
  const contacts = await refreshCachedEntities(
    orgId, runId, 'contact', since => fetchAllContacts(companyId, since), options
  );

  emit({ step: 'fetch_credits', message: 'Refreshing credit note cache...' });
  const allCredits = await refreshCachedEntities(
    orgId, runId, 'credit_note', async since => fetchAllCreditNotes(companyId, since, await contactMap()), options
  );
  return runLedgerChecks({
    org, runId, period, invoices, contacts, credits: allCredits, options, emit, lockDate,
    // A practice-login client's foreign documents carry FreeAgent's own conversion to pounds (its "Currently equivalent
    // to £..." figure), so they are counted in pounds like Zoho's and QuickBooks'. An API client is unchanged.
    ...(options.screenRead
      ? { ledger: { key: 'freeagent', purchaseCredits: false, drafts: true, exchangeRates: true }, baseCurrency: 'GBP' }
      : { ledger: { key: 'freeagent', purchaseCredits: false, drafts: true } }),
    saveOrganisation: () => upsertFreeAgentOrganisation({
      freeagent_company_id: companyId, name: org.name, client_ref: org.client_ref, tag: org.tag,
      connection_status: 'connected', last_synced_at: null,
    }),
  });
}

module.exports = { syncFreeAgentOrganisation, isScreenClient, SCREEN_PREFIX };
