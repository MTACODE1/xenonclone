// FreeAgent clients read through the practice login by the Akrio Verify browser extension, for practices whose
// FreeAgent login cannot approve an API app (FreeAgent refuses accountant logins on a non-practice app). Mounted
// behind the staff login at /api/bank-screen/freeagent, beside the Zoho and Xero bank-screen routes, which it does
// not touch. The same protections as those: the form token on every save, the staff member must have access to the
// client, and the client is worked out on the server from its own id ("fas-<practice client id>"), never from
// anything else the page says. A client's documents go to the entity cache a FreeAgent API sync would fill, and the
// usual FreeAgent checks then run on them (freeagentSync.js, which never calls FreeAgent for these clients).
const express = require('express');
const { isStaffManager, staffAllowsLedger } = require('../services/staffPermissions');
const { ReadingError } = require('../services/bankScreenReading');
const { validateFreeAgentReading, validateClientsToAdd, STALE_AFTER_DAYS } = require('../services/freeagentScreenReading');
const { SCREEN_PREFIX } = require('../services/freeagentSync');
const { sameName } = require('../../extension/freeagent-parser');

const IDENTIFIER = /^fas-(\d{1,12})$/;
const clientIdOf = org => {
  if (!org || org.xero_tenant_id) return null;
  const match = String(org.freeagent_company_id || '').match(IDENTIFIER);
  return match ? match[1] : null;
};

function createFreeAgentScreenRouter(deps) {
  const {
    getOrganisationByTenantId, getOrganisationByFreeAgentCompanyId, upsertFreeAgentOrganisation,
    staffHasOrgAccess, toggleStaffOrgAccess, mergeEntityCacheAsync, drainCacheSaves,
    rememberScreenClient, getScreenClients, getScreenClientOrgs, getScreenClient, setClientHost, saveScreenRead, getLatestScreenRead,
    startChecks, defaultPracticeHost, updateOrganisationAccountingSettings, getStaffById,
  } = deps;
  const router = express.Router();
  const canAccess = async (req, orgId) =>
    isStaffManager(req.session.staffRole) || await staffHasOrgAccess(req.session.staffId, orgId);
  function verifyAjaxCsrf(req, res, next) {
    if (!req.session.csrfToken || req.get('x-csrf-token') !== req.session.csrfToken) {
      return res.status(403).json({ error: 'Invalid request token' });
    }
    next();
  }
  const refuse = (res, error, next) => (error instanceof ReadingError ? res.status(400).json({ error: error.message }) : next(error));

  // The practice address to open by default, and which of its clients are already in Verify.
  router.get('/practice', async (req, res, next) => {
    try {
      const clients = await getScreenClients();
      res.json({ practiceHost: defaultPracticeHost(), added: [...clients.values()].map(row => row.client_id) });
    } catch (error) { next(error); }
  });

  // Adds the clients a staff member picked from the practice's list (read by the extension from the dashboard).
  router.post('/clients', express.json({ limit: '200kb' }), verifyAjaxCsrf, async (req, res, next) => {
    try {
      // A staff member whose ledgers leave out FreeAgent cannot add FreeAgent clients: they would not see them.
      if (!isStaffManager(req.session.staffRole) && getStaffById
        && !staffAllowsLedger(await getStaffById(req.session.staffId), 'freeagent')) {
        return res.status(403).json({ error: 'FreeAgent is not one of your ledgers. Ask an admin to add it in MTA KPI, Manage Staff Members.' });
      }
      const { practiceHost, clients } = validateClientsToAdd(req.body);
      const added = [];
      for (const client of clients) {
        const identifier = SCREEN_PREFIX + client.id;
        const existing = await getOrganisationByFreeAgentCompanyId(identifier);
        await upsertFreeAgentOrganisation({
          freeagent_company_id: identifier, name: existing ? existing.name : client.name,
          client_ref: existing ? existing.client_ref : null, tag: existing ? existing.tag : null,
          connection_status: 'connected', last_synced_at: null,
        });
        const org = await getOrganisationByFreeAgentCompanyId(identifier);
        await rememberScreenClient(org.id, { clientId: client.id, practiceHost, staffId: req.session.staffId ?? null });
        // As when a client is connected: a staff member who adds one can see it (managers see every client).
        if (!isStaffManager(req.session.staffRole) && req.session.staffId) await toggleStaffOrgAccess(req.session.staffId, org.id, true);
        added.push({ tenantId: identifier, name: org.name, existed: Boolean(existing) });
      }
      res.json({ ok: true, added });
    } catch (error) { refuse(res, error, next); }
  });

  // The FreeAgent clients this staff member may read, with what the extension needs to open each one.
  router.get('/organisations', async (req, res, next) => {
    try {
      const manager = isStaffManager(req.session.staffRole);
      const organisations = [];
      for (const row of await getScreenClientOrgs()) {
        const clientId = clientIdOf(row);
        if (!clientId || row.connection_status !== 'connected') continue;
        if (!manager && !(await staffHasOrgAccess(req.session.staffId, row.id))) continue;
        organisations.push({
          tenantId: row.freeagent_company_id, name: row.name, clientId, practiceHost: row.practice_host, clientHost: row.client_host,
          lastReadAt: row.last_read_at ? new Date(row.last_read_at).toISOString() : null,
          lastReadComplete: Boolean(Number(row.last_read_complete)),
        });
      }
      res.json({ organisations, staleAfterDays: STALE_AFTER_DAYS });
    } catch (error) { next(error); }
  });

  router.get('/latest/:tenantId', async (req, res, next) => {
    try {
      const org = await getOrganisationByTenantId(req.params.tenantId);
      const clientId = clientIdOf(org);
      if (!clientId) return res.status(404).json({ error: 'FreeAgent client not found' });
      if (!(await canAccess(req, org.id))) return res.status(403).json({ error: 'You do not have access to this client' });
      const row = await getScreenClient(org.id);
      if (!row) return res.status(404).json({ error: 'This client was not added through the FreeAgent practice login' });
      const latest = await getLatestScreenRead(org.id);
      res.json({
        tenantId: org.freeagent_company_id, name: org.name, clientId, practiceHost: row.practice_host, clientHost: row.client_host,
        staleAfterDays: STALE_AFTER_DAYS,
        latest: latest && { ...latest, readAt: new Date(latest.readAt).toISOString() },
      });
    } catch (error) { next(error); }
  });

  // One client's read. Saved only when it is this client: same id, same practice, the FreeAgent address it was
  // first read at, and the name FreeAgent showed matching the client's name in Verify.
  router.post('/readings', express.json({ limit: '25mb' }), verifyAjaxCsrf, async (req, res, next) => {
    try {
      let reading;
      try { reading = validateFreeAgentReading(req.body); } catch (error) { return refuse(res, error, next); }
      const identifier = SCREEN_PREFIX + reading.clientId;
      const org = await getOrganisationByFreeAgentCompanyId(identifier);
      if (!org || !clientIdOf(org)) return res.status(404).json({ error: 'No client in Akrio Verify matches this FreeAgent client' });
      if (!(await canAccess(req, org.id))) return res.status(403).json({ error: 'You do not have access to this client' });
      if (req.body.tenantId != null && req.body.tenantId !== identifier) {
        return res.status(409).json({ error: 'The FreeAgent read does not belong to this client' });
      }
      const row = await getScreenClient(org.id);
      if (!row || row.practice_host !== reading.practiceHost) return res.status(409).json({ error: 'This client was added from a different FreeAgent practice' });
      if (row.client_host && row.client_host !== reading.clientHost) {
        return res.status(409).json({ error: 'FreeAgent opened a different client than the one read before. Nothing was saved.' });
      }
      if (!sameName(reading.viewing, org.name)) {
        return res.status(409).json({ error: `FreeAgent showed "${reading.viewing}", not "${org.name}". Nothing was saved.` });
      }
      // The documents replace the client's stored copy in full (a document deleted in FreeAgent disappears).
      await mergeEntityCacheAsync(org.id, 'invoice', [...reading.invoices, ...reading.bills], { fullRefresh: true });
      await mergeEntityCacheAsync(org.id, 'contact', reading.contacts, { fullRefresh: true });
      await mergeEntityCacheAsync(org.id, 'credit_note', reading.creditNotes, { fullRefresh: true });
      await drainCacheSaves();
      if (!row.client_host) await setClientHost(org.id, reading.clientHost);
      const readId = await saveScreenRead(org.id, reading, { id: req.session.staffId ?? null, name: req.session.staffName ?? null });
      // The year end from FreeAgent's accounting periods, saved on the client the way the Xero and Zoho syncs save it,
      // so the period menu offers this client's own years. No year end read leaves the stored one alone.
      if (reading.yearEnd) {
        await updateOrganisationAccountingSettings(org.id, { financialYearEndDay: reading.yearEnd.day, financialYearEndMonth: reading.yearEnd.month });
      }
      // The checks are worked out again from what was just saved, as a normal sync job (shown on the client's page).
      let checks = 'started';
      try { await startChecks(org); } catch (error) {
        checks = 'not_started';
        console.error(`[freeagentScreen] checks not started for organisation ${org.id}: ${error.message}`);
      }
      res.json({
        ok: true, readId, name: org.name, checks,
        lockDate: reading.lockDate, yearEnd: reading.yearEnd,
        counts: { invoices: reading.invoices.length, bills: reading.bills.length, creditNotes: reading.creditNotes.length, contacts: reading.contacts.length, bankAccounts: reading.bankAccounts.length },
      });
    } catch (error) { next(error); }
  });

  return router;
}

module.exports = { createFreeAgentScreenRouter, clientIdOf };
