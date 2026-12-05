// FreeAgent Accountancy Practice access (Dec 2026).
//
// The firm has no login per client: a practice user (the Practice Dashboard login) sees every client
// company. FreeAgent's Accountancy Practice API (dev.freeagent.com/docs/accountancy_practice_api):
//  - a separate FreeAgent app with "Enable Accountancy Practice API" ticked
//    (FREEAGENT_PRACTICE_CLIENT_ID / _SECRET / _REDIRECT_URI);
//  - one OAuth grant by the practice user gives one token for every client the user can see;
//  - GET /v2/clients lists them (subdomain identifies each one);
//  - any normal endpoint is called for one client by adding the header X-Subdomain: <subdomain>.
//
// A client added this way is stored as freeagent_company_id "fap-<client subdomain>" (no ledger
// prefix in ledgers/index.js, so it stays on the FreeAgent sync exactly like a company connected the
// old way). The practice's token is kept in akrio_freeagent_tokens under "practice:<practice
// subdomain>", and akrio_freeagent_practice_clients says which practice each client was added from.
// The single-company FreeAgent connect (freeagentClient.js, FREEAGENT_AS_*) is unchanged.
const { getPool } = require('../db/mysqlPool');
const { getFreeAgentToken, upsertFreeAgentToken } = require('../db/queries');

const CLIENT_PREFIX = 'fap-';
const PRACTICE_PREFIX = 'practice:';
const SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function host() {
  return process.env.FREEAGENT_ENVIRONMENT === 'production' ? 'https://api.freeagent.com' : 'https://api.sandbox.freeagent.com';
}

function isConfigured() {
  return Boolean(process.env.FREEAGENT_PRACTICE_CLIENT_ID && process.env.FREEAGENT_PRACTICE_CLIENT_SECRET
    && process.env.FREEAGENT_PRACTICE_REDIRECT_URI);
}

function isPracticeClientId(companyId) {
  return String(companyId || '').startsWith(CLIENT_PREFIX);
}

function clientIdFor(subdomain) {
  if (!SUBDOMAIN.test(String(subdomain || ''))) throw new Error('Not a FreeAgent subdomain');
  return CLIENT_PREFIX + subdomain;
}

function subdomainOf(companyId) {
  const sub = String(companyId).slice(CLIENT_PREFIX.length);
  if (!SUBDOMAIN.test(sub)) throw new Error('Not a FreeAgent practice client id');
  return sub;
}

function practiceKey(practiceSubdomain) {
  if (!SUBDOMAIN.test(String(practiceSubdomain || ''))) throw new Error('Not a FreeAgent practice subdomain');
  return PRACTICE_PREFIX + practiceSubdomain;
}

let tableReady = null;
function ensureTable(pool = getPool()) {
  if (!tableReady) {
    tableReady = pool.query(`CREATE TABLE IF NOT EXISTS akrio_freeagent_practice_clients (
      client_subdomain VARCHAR(64) NOT NULL PRIMARY KEY,
      practice_key VARCHAR(80) NOT NULL,
      name VARCHAR(255) NULL,
      added_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_fa_practice_clients_practice (practice_key)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`).catch(error => { tableReady = null; throw error; });
  }
  return tableReady;
}

async function rememberClient(subdomain, practiceSubdomain, name) {
  await ensureTable();
  await getPool().query(
    `INSERT INTO akrio_freeagent_practice_clients (client_subdomain, practice_key, name) VALUES (?, ?, ?) AS new
     ON DUPLICATE KEY UPDATE practice_key = new.practice_key, name = new.name`,
    [subdomain, practiceKey(practiceSubdomain), name || null]
  );
}

async function practiceKeyForClient(subdomain) {
  await ensureTable();
  const [rows] = await getPool().query('SELECT practice_key FROM akrio_freeagent_practice_clients WHERE client_subdomain = ?', [subdomain]);
  if (!rows[0]) throw new Error(`FreeAgent client ${subdomain} is not linked to a practice. Add it again from the practice connect page.`);
  return rows[0].practice_key;
}

async function postToken(body) {
  const response = await fetch(`${host()}/v2/token_endpoint`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': process.env.FREEAGENT_USER_AGENT },
    body: new URLSearchParams({
      ...body,
      client_id: process.env.FREEAGENT_PRACTICE_CLIENT_ID,
      client_secret: process.env.FREEAGENT_PRACTICE_CLIENT_SECRET,
    }),
  });
  if (!response.ok) {
    const err = new Error(`FreeAgent practice token request failed: ${response.status} ${await response.text()}`);
    err.isAuthFailure = response.status === 400 || response.status === 401;
    throw err;
  }
  return response.json();
}

function buildConsentUrl(state) {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: process.env.FREEAGENT_PRACTICE_CLIENT_ID,
    redirect_uri: process.env.FREEAGENT_PRACTICE_REDIRECT_URI,
    state,
  });
  return `${host()}/v2/approve_app?${params}`;
}

const expiresAt = tokenSet => new Date(Date.now() + (Number(tokenSet.expires_in) || 3600) * 1000).toISOString();

async function exchangeCode(code) {
  return postToken({ grant_type: 'authorization_code', code, redirect_uri: process.env.FREEAGENT_PRACTICE_REDIRECT_URI });
}

async function saveToken(key, tokenSet, previousRefresh = null) {
  await upsertFreeAgentToken({
    freeagent_company_id: key,
    access_token: tokenSet.access_token,
    refresh_token: tokenSet.refresh_token || previousRefresh,
    expires_at: expiresAt(tokenSet),
  });
}

// One practice token serves every client, and FreeAgent hands back a new refresh token on each refresh,
// so refreshes of the same practice are never run side by side in this process.
const refreshing = new Map();
async function accessTokenFor(key) {
  const row = await getFreeAgentToken(key);
  if (!row) throw new Error('The FreeAgent practice is not connected. Connect it again from the dashboard.');
  if (Date.now() < new Date(row.expires_at).getTime() - 60000) return row.access_token;
  if (!refreshing.has(key)) {
    refreshing.set(key, (async () => {
      try {
        const fresh = await getFreeAgentToken(key); // another refresh may have just finished
        if (Date.now() < new Date(fresh.expires_at).getTime() - 60000) return fresh.access_token;
        const tokenSet = await postToken({ grant_type: 'refresh_token', refresh_token: fresh.refresh_token });
        await saveToken(key, tokenSet, fresh.refresh_token);
        return tokenSet.access_token;
      } catch (error) {
        if (error.isAuthFailure) {
          throw new Error('The FreeAgent practice authorisation is no longer valid. Connect the practice again from the dashboard.');
        }
        throw error;
      } finally {
        refreshing.delete(key);
      }
    })());
  }
  return refreshing.get(key);
}

// For freeagentClient.apiCall: the token and the X-Subdomain header for a practice client.
async function requestAuthFor(companyId) {
  const subdomain = subdomainOf(companyId);
  const key = await practiceKeyForClient(subdomain);
  return { accessToken: await accessTokenFor(key), headers: { 'X-Subdomain': subdomain } };
}

async function getJson(accessToken, path, { subdomain, params } = {}) {
  const url = new URL(`${host()}${path}`);
  for (const [k, v] of Object.entries(params || {})) if (v != null) url.searchParams.set(k, v);
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      'User-Agent': process.env.FREEAGENT_USER_AGENT,
      'X-Api-Version': process.env.FREEAGENT_API_VERSION,
      ...(subdomain ? { 'X-Subdomain': subdomain } : {}),
    },
  });
  if (!response.ok) throw new Error(`FreeAgent ${path} failed: ${response.status} ${await response.text()}`);
  return response.json();
}

async function fetchPractice(accessToken) {
  const body = await getJson(accessToken, '/v2/practice');
  return body.practice;
}

// Every client the practice user can see (minimal_data: id, name, subdomain; up to 500 a page).
async function listClients(accessToken, { view = 'active' } = {}) {
  const out = [];
  for (let page = 1; page <= 40; page++) {
    const body = await getJson(accessToken, '/v2/clients', { params: { view, minimal_data: 'true', per_page: 500, page } });
    const rows = Array.isArray(body.clients) ? body.clients : [];
    out.push(...rows.filter(c => c && SUBDOMAIN.test(String(c.subdomain || ''))));
    if (rows.length < 500) return out;
  }
  throw new Error('FreeAgent /v2/clients: more than 40 pages; stopped rather than return a partial list');
}

async function fetchClientCompany(accessToken, subdomain) {
  const body = await getJson(accessToken, '/v2/company', { subdomain });
  return body.company;
}

module.exports = {
  CLIENT_PREFIX, isConfigured, isPracticeClientId, clientIdFor, subdomainOf, practiceKey,
  buildConsentUrl, exchangeCode, saveToken, accessTokenFor, requestAuthFor, fetchPractice, listClients,
  fetchClientCompany, rememberClient, ensureTable,
};
