const express = require('express');
const router = express.Router();
const {
  getAllOrganisations, getOrganisationByTenantId, getSetting, getAllTransactionActivity,
  getPanoramaOrganisations, getOrgIdsForStaff, getStaffForOrg, getAllStaff, getReviewFrom,
  staffHasOrgAccess,
} = require('../db/queries');
const { isStaffManager } = require('../services/staffPermissions');
const { parseBankLineFilters, sendBankLinesCsv, bankLinesPageData } = require('./bankLinesShared');
const { syncOrganisation } = require('../services/xeroSync');
const { syncNonXeroOrganisation } = require('../services/ledgers');
const { getOrgCurrencies } = require('../db/orgCurrency');
const {
  periodInput, PERIOD_TYPES, resolvePeriod, shouldUseCacheOnlyForReanalysis,
} = require('../services/periodResolver');
const { cancelJob, getActiveJobsByOrg, getJob, getJobOrgId, startJob, subscribe } = require('../services/syncJobs');

// The clients a staff member may see (assigned to them and in one of their ledgers); null for admins
// and super admins, who see every client. Every all-clients page and action narrows by this.
async function visibleOrgIds(req) {
  if (isStaffManager(req.session.staffRole)) return null;
  return new Set(await getOrgIdsForStaff(req.session.staffId));
}
function onlyVisible(rows, allowed, idOf = row => row.id) {
  return allowed ? rows.filter(row => allowed.has(idOf(row))) : rows;
}
async function canSeeOrg(req, orgId) {
  return isStaffManager(req.session.staffRole) || staffHasOrgAccess(req.session.staffId, orgId);
}
// Sync job routes: a staff member may only follow or cancel a job for a client they can see.
async function canSeeJob(req, jobId) {
  if (isStaffManager(req.session.staffRole)) return true;
  const orgId = await getJobOrgId(jobId);
  return orgId != null && canSeeOrg(req, orgId);
}

// Each client's currency for an all-clients page, from one query. Display only, so if it cannot be
// read every row is shown in GBP, as before, rather than the page failing.
async function currenciesFor(orgIds) {
  try {
    return await getOrgCurrencies(orgIds);
  } catch (error) {
    console.error('[dashboard] client currencies unavailable:', error.message);
    return new Map();
  }
}

// Amounts are not converted, so a total across clients is only meaningful within one currency. GBP
// stays the main figure (what the page always showed); clients kept in another currency are added
// up separately and listed after it, e.g. [{ code: 'AED', amount: 163290 }].
function splitTotalByCurrency(rows, valueOf) {
  let gbp = 0;
  const others = new Map();
  for (const row of rows) {
    const value = valueOf(row) || 0;
    const code = row.currency_code || 'GBP';
    if (code === 'GBP') gbp += value;
    else others.set(code, (others.get(code) || 0) + value);
  }
  return { gbp, others: [...others].sort(([a], [b]) => a.localeCompare(b)).map(([code, amount]) => ({ code, amount })) };
}

function requestedPeriod(query) {
  return periodInput(query, getSetting('default_sync_period') || 'since_lock_date');
}

// No current caller passes checkType here (this route only ever does full syncs today), but this
// mirrors src/routes/client.js's per-check reanalyse route exactly so that if per-check reanalysis
// is ever wired up from the dashboard, it inherits the same fix rather than the bug that fix was
// written for: cacheOnly must only skip the live Xero fetch when reanalysing a genuinely different
// period than the one currently active, not unconditionally.
async function startOrganisationJob(tenantId, query = {}, checkType = null, { priority = false } = {}) {
  const period = requestedPeriod(query);
  const key = `${tenantId}:${checkType || 'all'}:${period.type}:${period.from || ''}:${period.to || ''}`;
  const org = await getOrganisationByTenantId(tenantId);
  let cacheOnly, asOf;
  if (checkType) {
    const reviewFrom = org ? getReviewFrom(org) : { date: null, source: null };
    const resolvedPeriod = resolvePeriod(period, {
      lockDate: reviewFrom.date,
      lockSource: reviewFrom.source,
      financialYearEndDay: org?.financial_year_end_day,
      financialYearEndMonth: org?.financial_year_end_month,
    });
    cacheOnly = shouldUseCacheOnlyForReanalysis(org?.period_key, resolvedPeriod.key);
    asOf = resolvedPeriod.end;
  }
  // getOrganisationByTenantId resolves either a Xero tenant id or a FreeAgent company id (see
  // queries.js) — the same identifier the caller already has. FreeAgent Stage 1 only supports
  // full syncs (no per-check reanalysis yet), which is all this route ever requests anyway.
  const runSync = org?.freeagent_company_id
    ? progress => syncNonXeroOrganisation(tenantId, progress, { period, checkType, cacheOnly, asOf })
    : progress => syncOrganisation(tenantId, progress, { period, checkType, cacheOnly, asOf });
  return startJob(key, runSync,
    { tenantId, priority, mode: checkType ? `check:${checkType}` : 'full', payload: { period, checkType, cacheOnly, asOf } }
  );
}

router.get('/', async (req, res, next) => {
  try {
    const staleBefore = Date.now() - 36 * 60 * 60 * 1000;
    const managesStaff = isStaffManager(req.session.staffRole);
    let orgs = onlyVisible(await getAllOrganisations(), await visibleOrgIds(req));
    const activeJobsByOrg = await getActiveJobsByOrg();
    orgs = await Promise.all(orgs.map(async org => ({
      ...org,
      isStale: !org.last_successful_sync_at ||
        new Date(org.last_successful_sync_at).getTime() < staleBefore,
      accessBadges: await getStaffForOrg(org.id),
      activeJob: activeJobsByOrg.get(org.id) || null,
    })));
    const connected = orgs.filter(o => o.connection_status === 'connected');
    const avgScore = connected.length
      ? Math.round(connected.filter(o => o.score != null).reduce((s, o) => s + o.score, 0) / (connected.filter(o => o.score != null).length || 1))
      : null;
    res.render('index', {
      orgs, avgScore, totalConnected: connected.length,
      isAdmin: managesStaff,
      allStaff: managesStaff ? (await getAllStaff()).filter(s => s.is_active) : [],
    });
  } catch (error) {
    next(error);
  }
});

router.get('/panorama', async (req, res, next) => {
  try {
  const allowed = await visibleOrgIds(req);
  let orgs = onlyVisible(await getPanoramaOrganisations(), allowed);
  const { sort, tag, status, search } = req.query;
  if (tag) orgs = orgs.filter(o => o.tag === tag);
  if (status) orgs = orgs.filter(o => o.connection_status === status);
  if (search) orgs = orgs.filter(o => o.name.toLowerCase().includes(search.toLowerCase()));
  const nullableNumber = (value, fallback) => value == null ? fallback : Number(value);
  if (sort === 'score_asc') orgs.sort((a, b) => nullableNumber(a.score, Infinity) - nullableNumber(b.score, Infinity));
  else if (sort === 'score_desc') orgs.sort((a, b) => nullableNumber(b.score, -Infinity) - nullableNumber(a.score, -Infinity));
  else if (sort === 'issues') orgs.sort((a, b) => (b.total_issues || 0) - (a.total_issues || 0));
  else if (sort === 'recent_transaction') orgs.sort((a, b) => String(b.most_recent_transaction || '').localeCompare(String(a.most_recent_transaction || '')));
  else if (sort === 'lock_date') orgs.sort((a, b) => String(a.lock_date || '9999').localeCompare(String(b.lock_date || '9999')));
  else if (sort === 'name') orgs.sort((a, b) => a.name.localeCompare(b.name));
  const staleBefore = Date.now() - 36 * 60 * 60 * 1000;
  const orgCurrencies = await currenciesFor(orgs.map(org => org.id));
  orgs = orgs.map(org => ({
    ...org,
    currency_code: orgCurrencies.get(Number(org.id)) || 'GBP',
    isStale: !org.last_successful_sync_at ||
      new Date(org.last_successful_sync_at).getTime() < staleBefore,
  }));

  const totalIssues = orgs.reduce((s, o) => s + (o.total_issues || 0), 0);
  const errorTotals = splitTotalByCurrency(orgs, o => o.total_potential_errors_gbp);
  const totalErrors = errorTotals.gbp;
  const otherErrorTotals = errorTotals.others;
  const totalUnreconciled = orgs.reduce((s, o) => s + (o.unreconciled_bank_items || 0), 0);
  const avgScore = orgs.filter(o => o.score != null).length
    ? Math.round(orgs.filter(o => o.score != null).reduce((s, o) => s + o.score, 0) / orgs.filter(o => o.score != null).length)
    : null;
  const allTags = [...new Set(onlyVisible(await getAllOrganisations(), allowed).map(o => o.tag).filter(Boolean))];

  res.render('panorama', { orgs, totalIssues, totalErrors, otherErrorTotals, totalUnreconciled, avgScore, allTags, query: req.query });
  } catch (error) {
    next(error);
  }
});

function verifyAjaxCsrf(req, res, next) {
  if (!req.session.csrfToken || req.get('x-csrf-token') !== req.session.csrfToken) {
    return res.status(403).json({ error: 'Invalid request token' });
  }
  next();
}

router.post('/sync/:tenantId', verifyAjaxCsrf, async (req, res) => {
  const { tenantId } = req.params;
  const org = await getOrganisationByTenantId(tenantId);
  if (!org) {
    return res.status(404).json({ error: 'Organisation not found' });
  }
  if (!(await canSeeOrg(req, org.id))) {
    return res.status(403).json({ error: 'You do not have access to this client' });
  }
  try {
    // A hand-started sync of one client goes ahead of anything a Sync All still has waiting.
    const started = await startOrganisationJob(tenantId, req.query, null, { priority: true });
    return res.status(started.existing ? 200 : 202).json({
      success: true, jobId: started.job.id, existing: started.existing,
    });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

router.post('/sync-all', verifyAjaxCsrf, async (req, res) => {
  const orgs = onlyVisible(await getAllOrganisations(), await visibleOrgIds(req))
    .filter(o => o.connection_status === 'connected');
  const period = requestedPeriod(req.query);
  const results = [];
  for (const org of orgs) {
    const identifier = org.xero_tenant_id || org.freeagent_company_id;
    try {
      const started = await startOrganisationJob(identifier, req.query);
      results.push({
        tenantId: identifier, jobId: started.job.id, existing: started.existing,
      });
    } catch (error) {
      results.push({ tenantId: identifier, error: error.message });
    }
  }
  res.status(202).json({ success: true, period, results });
});

// Staff see bank lines only for clients they have access to; managers see all.
async function accessibleOrgs(req) {
  const orgs = onlyVisible((await getAllOrganisations()).filter(o => o.xero_tenant_id), await visibleOrgIds(req));
  return orgs.sort((a, b) => a.name.localeCompare(b.name));
}

async function bankLineFiltersFor(req, orgs) {
  const filters = parseBankLineFilters(req.query);
  const chosen = orgs.find(o => o.xero_tenant_id === req.query.client);
  filters.orgIds = chosen ? [chosen.id] : orgs.map(o => o.id);
  return filters;
}

router.get('/bank-lines', async (req, res, next) => {
  try {
    const orgs = await accessibleOrgs(req);
    const filters = await bankLineFiltersFor(req, orgs);
    const data = await bankLinesPageData(filters, req.query.page);
    res.render('bankLines', {
      viewScope: 'all', org: null, clients: orgs, data, filters, query: req.query, formAction: `${res.locals.basePath || ''}/bank-lines`,
    });
  } catch (error) { next(error); }
});

router.get('/bank-lines.csv', async (req, res, next) => {
  try {
    const orgs = await accessibleOrgs(req);
    await sendBankLinesCsv(res, await bankLineFiltersFor(req, orgs), 'bank-lines-all-clients.csv');
  } catch (error) { if (res.headersSent) res.end(); else next(error); }
});

router.get('/transactions', async (req, res, next) => {
  // Client Panorama opens on the previous financial year: a complete year that matches Xero's Profit and Loss and
  // Xenon's Client Panorama, the same length for every client (agreed 21 Nov 2026). "Since Xero Lock Date" is still
  // in the list. The health checks keep their own period (Since Xero Lock Date, Abdur's rule).
  const selectedPeriod = PERIOD_TYPES.includes(req.query.period) ? req.query.period : 'previous_fy';
  const input = periodInput(req.query, selectedPeriod);
  if (selectedPeriod === 'custom') {
    // Fail early with a clear message; each client's own period is resolved in getAllTransactionActivity.
    try { resolvePeriod(input); } catch (error) { return res.status(400).send(error.message); }
  }
  try {
  let rows = onlyVisible(await getAllTransactionActivity(input), await visibleOrgIds(req), row => row.org_id);
  // Bank (Unprocessed): items waiting on the bank feed, from each client's latest reading of Xero's Bank accounts
  // page. A page view must never fail because the readings cannot be reached.
  try {
    const { getLatestItemTotals, getUnprocessedByDate } = require('../db/bankScreenReadings');
    const { readingFreshness, datedUnprocessed, unprocessedInPeriod } = require('../services/bankScreenReading');
    const { isWithinPeriod } = require('../services/periodResolver');
    const totalsByOrg = await getLatestItemTotals();
    // The dates are extra: if they cannot be loaded, the totals above are still shown (for all dates).
    let byDate = new Map();
    try { byDate = await getUnprocessedByDate(); } catch (error) { console.error('[transactions] unprocessed line dates unavailable:', error.message); }
    rows = rows.map(row => {
      const reading = totalsByOrg.get(row.org_id);
      if (!reading) return row;
      const out = { ...row, unprocessed_items: reading.items, unprocessed_read_at: reading.readAt.toISOString(), unprocessed_stale: readingFreshness(reading.readAt) !== 'current' };
      // Like Xenon: when every unreconciled line's date is known, count only the lines dated in the period and
      // include them in Total Transactions. Otherwise the reading's total is shown for all dates, outside the total.
      const stored = byDate.get(row.org_id);
      const inPeriod = stored && row.period_start && row.period_end
        ? unprocessedInPeriod(datedUnprocessed(stored.reading, stored.lineReads), { type: row.period, start: row.period_start, end: row.period_end }, isWithinPeriod)
        : null;
      if (inPeriod != null) {
        out.unprocessed_items = inPeriod;
        out.unprocessed_dated = true;
        if (out.total_transactions != null) out.total_transactions += inPeriod;
      }
      return out;
    });
  } catch (error) {
    console.error('[transactions] bank readings unavailable:', error.message);
  }
  const rowCurrencies = await currenciesFor(rows.map(row => row.org_id));
  rows = rows.map(row => ({ ...row, currency_code: rowCurrencies.get(Number(row.org_id)) || 'GBP' }));
  const { sort, search } = req.query;
  if (search) rows = rows.filter(r => r.name.toLowerCase().includes(search.toLowerCase()));
  if (sort === 'turnover') rows.sort((a, b) => (b.turnover || 0) - (a.turnover || 0));
  else if (sort === 'transactions') rows.sort((a, b) => (b.total_transactions || 0) - (a.total_transactions || 0));
  else rows.sort((a, b) => a.name.localeCompare(b.name));

  const turnoverTotals = splitTotalByCurrency(rows, r => r.turnover);
  const totals = {
    turnover: turnoverTotals.gbp,
    otherTurnover: turnoverTotals.others,
    total_transactions: rows.reduce((s, r) => s + (r.total_transactions || 0), 0),
    customer_invoices: rows.reduce((s, r) => s + (r.customer_invoices || 0), 0),
    supplier_bills: rows.reduce((s, r) => s + (r.supplier_bills || 0), 0),
    credit_notes_sales: rows.reduce((s, r) => s + (r.credit_notes_sales || 0), 0),
    credit_notes_purchase: rows.reduce((s, r) => s + (r.credit_notes_purchase || 0), 0),
    bank_processed: rows.reduce((s, r) => s + (r.bank_processed || 0), 0),
    journals: rows.reduce((s, r) => s + ((r.manual_journals != null ? r.manual_journals : r.journals) || 0), 0),
    customer_payments: rows.reduce((s, r) => s + (r.customer_payments || 0), 0),
    supplier_payments: rows.reduce((s, r) => s + (r.supplier_payments || 0), 0),
    direct_deposits: rows.reduce((s, r) => s + (r.direct_deposits || 0), 0),
    direct_payments: rows.reduce((s, r) => s + (r.direct_payments || 0), 0),
    transfers: rows.reduce((s, r) => s + (r.transfers || 0), 0),
    unprocessed_items: rows.reduce((s, r) => s + (r.unprocessed_stale ? 0 : (r.unprocessed_items || 0)), 0),
  };
  // Every client has its own year end and lock date, so this all-clients list names dates only where they are the
  // same for everyone (months, quarters); the financial-year options are each client's own year.
  const { periodMenu } = require('../services/periodResolver');
  const SHARED_WORDS = { current_fy: 'Current Financial Year (each client)', previous_fy: 'Previous Financial Year (each client)',
    previous_fy_2: 'Financial Year Before That (each client)', since_lock_date: 'Since Xero Lock Date (each client)' };
  const periodOptions = periodMenu({}).map(option => SHARED_WORDS[option.value]
    ? { value: option.value, label: SHARED_WORDS[option.value] } : option);
  res.render('transactions', { rows, totals, periodOptions, query: { ...req.query, period: selectedPeriod } });
  } catch (error) {
    next(error);
  }
});

router.get('/sync-jobs/:jobId', async (req, res, next) => {
  try {
    const job = await getJob(req.params.jobId);
    if (!job || !(await canSeeJob(req, req.params.jobId))) return res.status(404).json({ error: 'Sync job not found or expired' });
    res.json(job);
  } catch (error) {
    next(error);
  }
});

router.post('/sync-jobs/:jobId/cancel', verifyAjaxCsrf, async (req, res, next) => {
  try {
    if (!(await canSeeJob(req, req.params.jobId))) return res.status(404).json({ error: 'Sync job not found or expired' });
    const job = await cancelJob(req.params.jobId);
    if (!job) return res.status(409).json({ error: 'Only queued jobs can be cancelled safely' });
    res.json(job);
  } catch (error) {
    next(error);
  }
});

router.get('/sync-jobs/:jobId/events', async (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });
  let allowed;
  try {
    allowed = await canSeeJob(req, req.params.jobId);
  } catch (error) {
    console.error('[sync-jobs] access check failed:', error.message);
    allowed = false;
  }
  if (!allowed) {
    return res.end(`event: error\ndata: ${JSON.stringify({ error: 'Sync job not found or expired' })}\n\n`);
  }
  res.flushHeaders();
  // The longest sync step (refreshing a big client's invoice cache, 100+ Xero pages with rate-limit
  // waits) sends no progress for minutes. The load balancer closes any connection idle for 60 s,
  // which the browser saw as a failed sync while the job was still running. A comment line every
  // 20 s keeps the stream open; EventSource ignores it.
  const heartbeat = setInterval(() => { if (!res.writableEnded) res.write(': keep-alive\n\n'); }, 20000);
  const unsubscribe = await subscribe(req.params.jobId, job => {
    if (res.writableEnded) return;
    res.write(`data: ${JSON.stringify(job)}\n\n`);
    if (['succeeded', 'failed', 'cancelled'].includes(job.status)) { clearInterval(heartbeat); res.end(); }
  });
  if (!unsubscribe) { clearInterval(heartbeat); return res.end(`event: error\ndata: ${JSON.stringify({ error: 'Sync job not found or expired' })}\n\n`); }
  req.on('close', () => { clearInterval(heartbeat); unsubscribe(); });
});

router.get('/health', async (req, res, next) => {
  try {
  const orgs = onlyVisible(await getAllOrganisations(), await visibleOrgIds(req));
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    organisations: orgs.map(o => ({
      name: o.name,
      tenantId: o.xero_tenant_id,
      connectionStatus: o.connection_status,
      lastSynced: o.last_successful_sync_at || o.last_synced_at,
      healthScore: o.score,
    }))
  });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
module.exports.startOrganisationJob = startOrganisationJob;
