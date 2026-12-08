const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const {
  buildConsentUrl, exchangeCodeForToken, fetchCompanyProfile,
} = require('../services/freeagentClient');
const {
  upsertFreeAgentToken, upsertFreeAgentOrganisation, getOrganisationByFreeAgentCompanyId,
  markOrganisationDisconnectedByFreeAgentCompany, deleteFreeAgentToken,
  toggleStaffOrgAccess, getOrganisationByFreeAgentCompanyId: findFreeAgentOrg, staffHasOrgAccess,
} = require('../db/queries');
const { isStaffManager } = require('../services/staffPermissions');
const { requireStaffLedger } = require('../middleware/ledgerAccess');
const freeagentLedger = requireStaffLedger('freeagent');
const { saveOrgCurrency } = require('../db/orgCurrency');

// Stage 1: mirrors src/routes/auth.js's Xero flow exactly (one OAuth grant -> one new Akrio
// client) rather than FreeAgent's separate Practice Dashboard/company-picker flow — see
// FREEAGENT_CONNECTION.md for why that flow exists and the plan file for why it's deferred.

router.get('/connect', freeagentLedger, (req, res) => {
  const state = crypto.randomBytes(16).toString('hex');
  req.session.freeagentOauthState = state;
  res.redirect(buildConsentUrl(state));
});

router.get('/callback', freeagentLedger, async (req, res) => {
  try {
    const { code, state } = req.query;
    if (!code || !state || state !== req.session.freeagentOauthState) {
      return res.status(400).send('Invalid or expired FreeAgent sign-in link. Please try connecting again.');
    }
    delete req.session.freeagentOauthState;

    const tokenSet = await exchangeCodeForToken(code);
    const expiresAt = tokenSet.expires_in
      ? new Date(Date.now() + tokenSet.expires_in * 1000).toISOString()
      : new Date(Date.now() + 1800000).toISOString();

    const company = await fetchCompanyProfile(tokenSet.access_token);
    // Unlike invoice/bill/contact URLs, FreeAgent's own /v2/company url has no trailing numeric id
    // (it's a fixed ".../company" endpoint per company) — idFromUrl's regex can't extract one from
    // it and falls back to returning the whole URL string, which then breaks Express route params
    // (:tenantId/:companyId) wherever it's used since it contains "/" characters. The company
    // object's own `id` field is the real numeric identifier and must be used here instead.
    const companyId = String(company.id);

    await upsertFreeAgentToken({
      freeagent_company_id: companyId,
      access_token: tokenSet.access_token,
      refresh_token: tokenSet.refresh_token,
      expires_at: expiresAt,
    });

    await upsertFreeAgentOrganisation({
      freeagent_company_id: companyId,
      name: company.name,
      client_ref: null,
      tag: null,
      connection_status: 'connected',
      last_synced_at: null,
    });

    // The company's currency (GBP for a UK company) is already in the profile read above, so it is kept
    // for the pages at no extra cost. Display only: a failure here must not fail the connection.
    if (company.currency) {
      try {
        const connected = await getOrganisationByFreeAgentCompanyId(companyId);
        if (connected) await saveOrgCurrency(connected.id, company.currency);
      } catch (error) {
        console.error(`FreeAgent currency not saved for company ${companyId}: ${error.message}`);
      }
    }

    // Same reasoning as the Xero callback (src/routes/auth.js): a staff-tier account connecting a
    // brand-new client would otherwise be immediately locked out of it (zero access grants exist
    // for a fresh org). Admins/super_admins don't need this — they see every client regardless.
    if (!isStaffManager(req.session.staffRole) && req.session.staffId) {
      const org = await getOrganisationByFreeAgentCompanyId(companyId);
      if (org) await toggleStaffOrgAccess(req.session.staffId, org.id, true);
    }

    res.redirect('/');
  } catch (err) {
    console.error('FreeAgent callback error:', err.message);
    res.status(500).send('FreeAgent connection failed: ' + err.message);
  }
});

router.post('/disconnect/:companyId', express.urlencoded({ extended: true }), async (req, res) => {
  const { companyId } = req.params;
  if (!req.session.csrfToken || req.body.csrf_token !== req.session.csrfToken) {
    return res.status(403).send('Invalid form token');
  }
  try {
    if (!isStaffManager(req.session.staffRole)) {
      const org = await findFreeAgentOrg(companyId);
      if (!org || !(await staffHasOrgAccess(req.session.staffId, org.id))) {
        return res.status(403).send('You do not have access to this client');
      }
    }
  } catch (err) {
    console.error('FreeAgent disconnect access check error:', err.message);
    return res.status(500).send('Could not check access to this client. Please try again.');
  }
  try {
    await markOrganisationDisconnectedByFreeAgentCompany(companyId);
    await deleteFreeAgentToken(companyId);
    res.redirect('/');
  } catch (err) {
    console.error('FreeAgent disconnect error:', err.message);
    res.redirect('/');
  }
});

// ---- FreeAgent practice (one Practice Dashboard login for many clients; see services/freeagentPractice.js) ----
const practice = require('../services/freeagentPractice');
const escapeHtml = value => String(value == null ? '' : value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const base = () => (process.env.AKRIO_BASE_PATH || '').replace(/\/$/, '');

router.get('/practice/connect', freeagentLedger, (req, res) => {
  if (!practice.isConfigured()) {
    return res.status(503).send('FreeAgent practice access is not set up in Akrio Verify yet: its app keys have not been added. Please ask the developer.');
  }
  const state = crypto.randomBytes(16).toString('hex');
  req.session.freeagentPracticeState = state;
  res.redirect(practice.buildConsentUrl(state));
});

function pickerPage(req, practiceName, clients, connected) {
  const rows = clients.map(c => {
    const done = connected.has(c.subdomain);
    return `<tr><td><input type="checkbox" name="subdomain" value="${escapeHtml(c.subdomain)}"${done ? ' checked disabled' : ''}></td>`
      + `<td>${escapeHtml(c.name)}</td><td style="color:#7C8FAC">${escapeHtml(c.subdomain)}</td><td>${done ? 'Already in Verify' : ''}</td></tr>`;
  }).join('');
  return `<!doctype html><meta charset="utf-8"><title>Add FreeAgent clients</title>
<body style="font-family:sans-serif;margin:32px;max-width:900px">
<h2>Add FreeAgent clients from ${escapeHtml(practiceName)}</h2>
<p>${clients.length} active client(s) can be seen with this practice login. Tick the ones to check in Akrio Verify. Verify only reads their books.</p>
<form method="POST" action="${base()}/auth/freeagent/practice/add">
<input type="hidden" name="csrf_token" value="${escapeHtml(req.session.csrfToken || '')}">
<p><label><input type="checkbox" onclick="document.querySelectorAll('input[name=subdomain]:not([disabled])').forEach(b=>b.checked=this.checked)"> Select all</label></p>
<table cellpadding="6" style="border-collapse:collapse">${rows}</table>
<p><button type="submit">Add selected clients</button> <a href="${base()}/">Cancel</a></p></form></body>`;
}

router.get('/practice/callback', freeagentLedger, async (req, res) => {
  try {
    const { code, state } = req.query;
    if (!code || !state || state !== req.session.freeagentPracticeState) {
      return res.status(400).send('Invalid or expired FreeAgent sign-in link. Please try connecting again.');
    }
    delete req.session.freeagentPracticeState;
    const tokenSet = await practice.exchangeCode(code);
    const info = await practice.fetchPractice(tokenSet.access_token);
    const key = practice.practiceKey(info && info.subdomain);
    await practice.saveToken(key, tokenSet);
    const clients = await practice.listClients(tokenSet.access_token);
    // Kept for the POST below, so only clients this practice login can see can be added.
    req.session.freeagentPractice = { subdomain: info.subdomain, clients: clients.map(c => ({ subdomain: c.subdomain, name: c.name })) };
    const connected = new Set();
    for (const c of clients) {
      const org = await getOrganisationByFreeAgentCompanyId(practice.clientIdFor(c.subdomain));
      if (org && org.connection_status === 'connected') connected.add(c.subdomain);
    }
    res.send(pickerPage(req, info.name || info.subdomain, clients, connected));
  } catch (err) {
    console.error('FreeAgent practice callback error:', err.message);
    res.status(500).send('FreeAgent practice connection failed: ' + escapeHtml(err.message));
  }
});

router.post('/practice/add', express.urlencoded({ extended: true }), freeagentLedger, async (req, res) => {
  if (!req.session.csrfToken || req.body.csrf_token !== req.session.csrfToken) {
    return res.status(403).send('Invalid form token');
  }
  const seen = req.session.freeagentPractice;
  if (!seen) return res.status(400).send('The FreeAgent practice sign-in has expired. Please connect the practice again.');
  const allowed = new Map(seen.clients.map(c => [c.subdomain, c]));
  const picked = [].concat(req.body.subdomain || []).map(String).filter(s => allowed.has(s));
  const results = [];
  try {
    const accessToken = await practice.accessTokenFor(practice.practiceKey(seen.subdomain));
    for (const subdomain of picked) {
      try {
        // Read the company itself through the practice token: proves access to this exact client.
        const company = await practice.fetchClientCompany(accessToken, subdomain);
        const companyId = practice.clientIdFor(subdomain);
        await practice.rememberClient(subdomain, seen.subdomain, company.name);
        await upsertFreeAgentOrganisation({
          freeagent_company_id: companyId, name: company.name || allowed.get(subdomain).name,
          client_ref: null, tag: null, connection_status: 'connected', last_synced_at: null,
        });
        const org = await getOrganisationByFreeAgentCompanyId(companyId);
        if (org && company.currency) {
          try { await saveOrgCurrency(org.id, company.currency); } catch (error) { console.error(`FreeAgent currency not saved for ${subdomain}: ${error.message}`); }
        }
        if (org && !isStaffManager(req.session.staffRole) && req.session.staffId) await toggleStaffOrgAccess(req.session.staffId, org.id, true);
        results.push({ name: company.name || subdomain, ok: true });
      } catch (error) {
        console.error(`FreeAgent practice client ${subdomain} not added: ${error.message}`);
        results.push({ name: allowed.get(subdomain).name || subdomain, ok: false, error: error.message });
      }
    }
  } catch (error) {
    console.error('FreeAgent practice add error:', error.message);
    return res.status(500).send('Adding FreeAgent clients failed: ' + escapeHtml(error.message));
  }
  const list = results.map(r => `<li>${escapeHtml(r.name)}: ${r.ok ? 'added' : 'not added (' + escapeHtml(r.error) + ')'}</li>`).join('');
  res.send(`<!doctype html><meta charset="utf-8"><title>FreeAgent clients</title><body style="font-family:sans-serif;margin:32px">
<h2>FreeAgent clients</h2><ul>${list || '<li>No clients were ticked.</li>'}</ul>
<p>Sync each one from its page in Verify (one at a time).</p><p><a href="${base()}/">Back to the dashboard</a></p></body>`);
});

module.exports = router;
