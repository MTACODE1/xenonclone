// FreeAgent practice access: one practice token, X-Subdomain per client, refresh serialised, ids safe.
// A fake FreeAgent and a fake token store stand in; made-up data only.
const test = require('node:test');
const assert = require('node:assert/strict');

const tokens = new Map();
const queriesPath = require.resolve('../src/db/queries');
require.cache[queriesPath] = {
  id: queriesPath, filename: queriesPath, loaded: true,
  exports: {
    getFreeAgentToken: async id => tokens.get(id) || null,
    upsertFreeAgentToken: async row => { tokens.set(row.freeagent_company_id, { ...row }); },
    markOrganisationDisconnectedByFreeAgentCompany: async () => {},
  },
};
const links = new Map([['made-up-client', 'practice:made-up-practice']]);
const poolPath = require.resolve('../src/db/mysqlPool');
require.cache[poolPath] = {
  id: poolPath, filename: poolPath, loaded: true,
  exports: { getPool: () => ({ query: async (sql, args) => {
    if (/^CREATE TABLE/.test(sql.trim())) return [[]];
    if (/SELECT practice_key/.test(sql)) return [links.has(args[0]) ? [{ practice_key: links.get(args[0]) }] : []];
    return [[]];
  } }) },
};

process.env.FREEAGENT_PRACTICE_CLIENT_ID = 'made-up-id';
process.env.FREEAGENT_PRACTICE_CLIENT_SECRET = 'made-up-secret';
process.env.FREEAGENT_PRACTICE_REDIRECT_URI = 'https://example.test/auth/freeagent/practice/callback';
process.env.FREEAGENT_API_VERSION = '2';

const requests = [];
let refreshCount = 0;
global.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  requests.push({ url, headers: init.headers || {}, body: init.body ? String(init.body) : null });
  if (url.pathname === '/v2/token_endpoint') {
    refreshCount += 1;
    await new Promise(r => setTimeout(r, 10));
    return new Response(JSON.stringify({ access_token: `access-${refreshCount}`, refresh_token: `refresh-${refreshCount}`, expires_in: 3600 }), { status: 200 });
  }
  if (url.pathname === '/v2/invoices') return new Response(JSON.stringify({ invoices: [] }), { status: 200 });
  if (url.pathname === '/v2/clients') {
    const all = Array.from({ length: 3 }, (_, i) => ({ id: i + 1, name: `Made Up ${i + 1} Ltd`, subdomain: `made-up-${i + 1}` }))
      .concat([{ id: 9, name: 'Bad', subdomain: 'Bad Sub/../x' }]);
    return new Response(JSON.stringify({ clients: all }), { status: 200 });
  }
  return new Response('{}', { status: 404 });
};

const practice = require('../src/services/freeagentPractice');
const client = require('../src/services/freeagentClient');

test('ids: only real subdomains become client ids, and back', () => {
  assert.equal(practice.clientIdFor('made-up-client'), 'fap-made-up-client');
  assert.equal(practice.subdomainOf('fap-made-up-client'), 'made-up-client');
  assert.throws(() => practice.clientIdFor('../x'));
  assert.throws(() => practice.subdomainOf('fap-a/b'));
  assert.equal(practice.isPracticeClientId('35963'), false, 'a company connected the old way is not a practice client');
});

test('a practice client call uses the practice token and names the client with X-Subdomain', async () => {
  tokens.set('practice:made-up-practice', { freeagent_company_id: 'practice:made-up-practice', access_token: 'live', refresh_token: 'r0', expires_at: new Date(Date.now() + 3600e3).toISOString() });
  requests.length = 0;
  await client.apiCall('fap-made-up-client', '/v2/invoices', { params: { page: 1 } });
  const call = requests.find(r => r.url.pathname === '/v2/invoices');
  assert.equal(call.headers.Authorization, 'Bearer live');
  assert.equal(call.headers['X-Subdomain'], 'made-up-client');
});

test('a company connected the old way sends no X-Subdomain', async () => {
  tokens.set('35963', { freeagent_company_id: '35963', access_token: 'single', refresh_token: 'r', expires_at: new Date(Date.now() + 3600e3).toISOString() });
  requests.length = 0;
  await client.apiCall('35963', '/v2/invoices', {});
  const call = requests.find(r => r.url.pathname === '/v2/invoices');
  assert.equal(call.headers.Authorization, 'Bearer single');
  assert.equal(call.headers['X-Subdomain'], undefined);
});

test('an expired practice token is refreshed once even when several clients ask at the same time', async () => {
  tokens.set('practice:made-up-practice', { freeagent_company_id: 'practice:made-up-practice', access_token: 'old', refresh_token: 'r-old', expires_at: new Date(Date.now() - 1000).toISOString() });
  refreshCount = 0;
  const got = await Promise.all([1, 2, 3].map(() => practice.accessTokenFor('practice:made-up-practice')));
  assert.equal(refreshCount, 1);
  assert.deepEqual(got, ['access-1', 'access-1', 'access-1']);
  assert.equal(tokens.get('practice:made-up-practice').refresh_token, 'refresh-1', 'the new refresh token is kept');
});

test('a client not linked to a practice is refused, not sent with another token', async () => {
  await assert.rejects(practice.requestAuthFor('fap-unknown-client'), /not linked to a practice/);
});

test('listClients drops anything that is not a valid subdomain', async () => {
  const clients = await practice.listClients('tok');
  assert.deepEqual(clients.map(c => c.subdomain), ['made-up-1', 'made-up-2', 'made-up-3']);
  const call = requests.find(r => r.url.pathname === '/v2/clients');
  assert.equal(call.url.searchParams.get('minimal_data'), 'true');
});
