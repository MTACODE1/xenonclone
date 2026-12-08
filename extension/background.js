// Service worker. On request from an Akrio Verify page it opens one Xero "Bank accounts" page in a
// background tab, reads what the page shows, closes the tab and returns the reading. One at a time.
// A second request type reads one bank account's unreconciled statement lines the same way (readBankLines).
// A third reads a Zoho Books client's Banking page the same way (readZohoBanking); the Xero reads are unchanged.
importScripts('parser.js');
importScripts('zoho-parser.js');
importScripts('freeagent-parser.js');

const ALLOWED_SENDERS = ['https://wf.morethanaccountants.co.uk/akrio-verify/'];
const LOAD_TIMEOUT_MS = 60000;
const fail = (error, message) => ({ ok: false, error, message });
const NOT_SIGNED_IN = 'Sign in to Xero in this browser, then try again.';
// Xero changed a page the extension reads. Nothing is saved; the toolbar icon turns red until a read works again.
const pageChanged = (pageName, problems) => ({
  ok: false, error: 'page_changed', problems: problems.slice(0, 20),
  message: 'Xero has changed its ' + pageName + ' page, so nothing was saved. Akrio Verify needs an update; please tell Aditya. ('
    + problems.slice(0, 5).join('; ').slice(0, 300) + ')',
});

// ---- toolbar icon: green tick after a good read, red after a fault that needs fixing, amber when Xero needs
// the user (signed out) or was only slow. The last state is kept so it survives the browser restarting.
const STATUS_LOOK = {
  ok: { text: '✓', colour: '#12B76A' },
  fault: { text: '!', colour: '#D92D20' },
  attention: { text: '!', colour: '#F79009' },
};
// Only faults that need a fix in the extension turn it red. A page that did not load, a redirect or a slow
// Xero are amber: trying again usually works.
const FAULTS = new Set(['page_changed', 'extension_error', 'unsupported_format']); // unsupported_format: Zoho and FreeAgent
function statusOf(result) {
  if (result && result.ok) return 'ok';
  return FAULTS.has(result && result.error) ? 'fault' : 'attention';
}
function showStatus(state) {
  if (!state || !STATUS_LOOK[state.status] || !chrome.action) return;
  const look = STATUS_LOOK[state.status];
  chrome.action.setBadgeText({ text: look.text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: look.colour }).catch(() => {});
  // UK order whatever the computer's language: toLocaleString() alone showed 11/24/2026 on a US-English Chrome.
  const when = new Date(state.at).toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  // The last read may have been of Zoho Books; a state saved by an older version has no ledger and was Xero.
  const ledger = state.ledger === 'zoho' ? 'Zoho Books' : state.ledger === 'freeagent' ? 'FreeAgent' : 'Xero';
  chrome.action.setTitle({ title: state.status === 'ok'
    ? 'Akrio Verify: last ' + ledger + ' read worked (' + when + ').'
    : 'Akrio Verify: last ' + ledger + ' read failed (' + when + '). ' + String(state.message || '').slice(0, 400) }).catch(() => {});
}
async function recordStatus(result, ledger) {
  const state = { status: statusOf(result), error: (result && result.error) || null, message: (result && result.message) || null, at: Date.now() };
  if (ledger === 'zoho' || ledger === 'freeagent') state.ledger = ledger;
  showStatus(state);
  try { await chrome.storage.local.set({ lastStatus: state }); } catch (error) { /* the icon still shows it */ }
}
async function restoreStatus() {
  try { showStatus((await chrome.storage.local.get('lastStatus')).lastStatus); } catch (error) { /* nothing saved yet */ }
}
chrome.runtime.onStartup.addListener(restoreStatus);
chrome.runtime.onInstalled.addListener(restoreStatus);

function waitForLoad(tabId) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('timeout')); }, LOAD_TIMEOUT_MS);
    const onUpdated = (id, info) => { if (id === tabId && info.status === 'complete') { cleanup(); resolve(); } };
    const onRemoved = id => { if (id === tabId) { cleanup(); reject(new Error('closed')); } };
    function cleanup() {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.tabs.get(tabId).then(tab => { if (tab.status === 'complete') { cleanup(); resolve(); } }).catch(() => {});
  });
}

async function readBankPage(shortCode, progress = () => {}) {
  if (!self.AkrioBankParser.isShortCode(shortCode)) return fail('bad_short_code', 'This client has no valid Xero short code.');
  let tab;
  const closeLater = setTimeout(() => { if (tab && tab.id != null) chrome.tabs.remove(tab.id).catch(() => {}); }, READ_DEADLINE_MS + 1000);
  try {
    progress('opening');
    tab = await chrome.tabs.create({ url: self.AkrioBankParser.bankAccountsUrl(shortCode), active: false });
    await waitForLoad(tab.id);
    progress('loaded');
    const loaded = await chrome.tabs.get(tab.id);
    let host = '';
    try { host = new URL(loaded.url || '').host; } catch (error) { host = ''; }
    if (host === 'login.xero.com') return fail('not_signed_in', NOT_SIGNED_IN);
    if (host !== 'go.xero.com') return fail('unexpected_page', 'Xero opened a different page than expected.');
    progress('reading');
    // When Xero's session has expired, go.xero.com loads first and then sends the tab to its sign-in page. That
    // can happen while the page is being read, so the tab's address is checked again afterwards.
    const signedOut = async () => {
      try { return new URL((await chrome.tabs.get(tab.id)).url || '').host === 'login.xero.com'; } catch (error) { return false; }
    };
    let page = null;
    try {
      const [injected] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['parser.js', 'xero-read.js'] });
      page = injected && injected.result;
    } catch (error) {
      if (await signedOut()) return fail('not_signed_in', NOT_SIGNED_IN);
      throw error;
    }
    if (await signedOut()) return fail('not_signed_in', NOT_SIGNED_IN);
    if (!page) {
      // The read was cut off, usually because the tab was being sent somewhere else. Give that a moment to land.
      await new Promise(resolve => setTimeout(resolve, 2500));
      if (await signedOut()) return fail('not_signed_in', NOT_SIGNED_IN);
      return fail('not_readable', 'Xero\'s page could not be read.');
    }
    if (page.host !== 'go.xero.com' || page.shortCode !== shortCode) {
      return fail('wrong_organisation', 'Xero did not open this client. Check that your Xero login has access to it.');
    }
    if (page.xeroError) return fail('xero_error', 'Xero says it cannot show this client\'s Bank accounts page right now. Try again later, or open it in Xero to check.');
    // Never save a card that is still loading: its missing count would be read as 0 to reconcile.
    if (Array.isArray(page.loadingCards) && page.loadingCards.length) {
      return fail('not_settled', 'Xero is still loading the bank transactions for ' + page.loadingCards.slice(0, 3).join(', ')
        + '. Nothing was saved. Try again in a minute.');
    }
    // A problem that stayed for the whole wait with the cards no longer changing is a real change to Xero's page.
    if (Array.isArray(page.problems) && page.problems.length && (page.settled || page.stableWithProblems)) {
      return pageChanged('Bank accounts', page.problems);
    }
    // Anything else unsettled (cards still changing at the end) is Xero being slow: amber, nothing saved.
    if (!page.settled) return fail('not_settled', 'Xero was too slow to show the bank accounts. Try again in a moment.');
    if (Array.isArray(page.problems) && page.problems.length) return pageChanged('Bank accounts', page.problems);
    if (!page.accounts.length && !page.pageRendered) {
      return fail('not_readable', 'Xero\'s Bank accounts page did not load for this client.');
    }
    return { ok: true, reading: { shortCode, pageTitle: page.pageTitle, accounts: page.accounts } };
  } catch (error) {
    if (error && error.message === 'timeout') return fail('timeout', 'Xero took too long to load.');
    return fail('extension_error', 'The Xero page could not be read: ' + String((error && error.message) || error).slice(0, 200));
  } finally {
    clearTimeout(closeLater);
    if (tab && tab.id != null) chrome.tabs.remove(tab.id).catch(() => {});
  }
}

// Polls the tab until it shows a fully loaded go.xero.com/Bank/Statements.aspx ('ok'), stays on Xero's sign-in page
// for 15 seconds ('login'), or 60 seconds pass ('timeout' / 'other').
async function waitForStatementsPage(tabId) {
  const started = Date.now();
  let onLoginSince = null;
  while (Date.now() - started < LOAD_TIMEOUT_MS) {
    await new Promise(resolve => setTimeout(resolve, 500));
    let tab;
    try { tab = await chrome.tabs.get(tabId); } catch (error) { return 'closed'; }
    let url;
    try { url = new URL(tab.url || tab.pendingUrl || ''); } catch (error) { continue; }
    if (url.host === 'go.xero.com' && /^\/Bank\/Statements\.aspx$/i.test(url.pathname) && tab.status === 'complete') return 'ok';
    if (url.host === 'login.xero.com' && /\/identity\/user\/login/i.test(url.pathname) && tab.status === 'complete') {
      onLoginSince = onLoginSince || Date.now();
      if (Date.now() - onLoginSince > 15000) return 'login';
    } else {
      onLoginSince = null;
    }
  }
  return 'timeout';
}

// The unreconciled statement lines of ONE bank account, for the "items to reconcile" list in Akrio Verify.
// Opens the client's Bank accounts page (which also makes Xero switch to that client), finds the account by
// its name, opens that account's "Bank statements" tab in the same background tab and reads the lines Xero
// lists as Unreconciled. Nothing is saved or changed in Xero.
async function readBankLines(shortCode, accountName, progress = () => {}) {
  const parser = self.AkrioBankParser;
  if (!parser.isShortCode(shortCode)) return fail('bad_short_code', 'This client has no valid Xero short code.');
  if (typeof accountName !== 'string' || !accountName.trim() || accountName.length > 255) return fail('bad_account', 'No bank account was named.');
  let tab;
  const closeLater = setTimeout(() => { if (tab && tab.id != null) chrome.tabs.remove(tab.id).catch(() => {}); }, READ_DEADLINE_MS + 1000);
  const hostOf = async () => { try { return new URL((await chrome.tabs.get(tab.id)).url || '').host; } catch (error) { return ''; } };
  try {
    progress('opening');
    tab = await chrome.tabs.create({ url: parser.bankAccountsUrl(shortCode), active: false });
    await waitForLoad(tab.id);
    progress('loaded');
    let host = await hostOf();
    if (host === 'login.xero.com') return fail('not_signed_in', NOT_SIGNED_IN);
    if (host !== 'go.xero.com') return fail('unexpected_page', 'Xero opened a different page than expected.');
    // The bank account widgets (and the links that carry each account's id) arrive a few seconds after the page.
    let found = null;
    try {
      const [injected] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: async () => {
          const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
          const collect = () => [...document.querySelectorAll('[data-automationid="bankWidget"]')].map(widget => ({
            name: ((widget.querySelector('[data-automationid="bankWidgetHeader"]') || {}).innerText || '').trim(),
            hrefs: [...widget.querySelectorAll('a[href]')].map(link => link.getAttribute('href')).filter(href => /accountid=/i.test(href)),
          }));
          let last = -1, stable = 0;
          for (let i = 0; i < 45; i++) {
            await sleep(1000);
            const count = collect().filter(account => account.hrefs.length).length;
            if (count === last && count > 0) stable++; else { stable = 0; last = count; }
            if (stable >= 2) break;
          }
          return { host: location.host, path: location.pathname, accounts: collect() };
        },
      });
      found = injected && injected.result;
    } catch (error) {
      if ((await hostOf()) === 'login.xero.com') return fail('not_signed_in', NOT_SIGNED_IN);
      throw error;
    }
    if ((await hostOf()) === 'login.xero.com') return fail('not_signed_in', NOT_SIGNED_IN);
    if (!found || found.host !== 'go.xero.com' || parser.shortCodeFromPath(found.path) !== shortCode) {
      return fail('wrong_organisation', 'Xero did not open this client. Check that your Xero login has access to it.');
    }
    const matches = found.accounts.filter(account => parser.sameName(account.name, accountName));
    if (matches.length !== 1) return fail('account_not_found', 'Xero\'s Bank accounts page does not show an account called "' + accountName.slice(0, 80) + '".');
    const accountId = matches[0].hrefs.map(parser.accountIdFromHref).find(parser.isAccountId);
    if (!accountId) return fail('account_not_found', 'Xero does not give a link to this account\'s statement lines.');

    progress('reading');
    await chrome.tabs.update(tab.id, { url: parser.statementsUrl(shortCode, accountId) });
    // Xero's organisation switch passes through its sign-in server for a moment (about two seconds, seen live
    // 21 Nov 2026) before landing on the statements page, even when signed in. So wait for the tab to LAND,
    // and only call it "not signed in" when it stays on the sign-in page.
    const landed = await waitForStatementsPage(tab.id);
    if (landed === 'login') return fail('not_signed_in', NOT_SIGNED_IN);
    if (landed !== 'ok') return fail('unexpected_page', 'Xero opened a different page than expected.');
    let page = null;
    try {
      const [injected] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['xero-lines.js'] });
      page = injected && injected.result;
    } catch (error) {
      if ((await hostOf()) === 'login.xero.com') return fail('not_signed_in', NOT_SIGNED_IN);
      throw error;
    }
    if (!page) return fail('not_readable', 'Xero\'s statement lines could not be read.');
    // The page must be this account's own Bank statements tab: right address, and the account's name in its heading.
    if (page.host !== 'go.xero.com' || !/^\/Bank\/Statements\.aspx$/i.test(page.path)
      || !String(page.heading || '').toLowerCase().includes(accountName.trim().replace(/\s+/g, ' ').toLowerCase())) {
      return fail('wrong_account', 'Xero did not open this bank account\'s statement lines.');
    }
    if (!page.ok) {
      // A missing table, search box or filter is a changed page; a search that never finished is only slow.
      if (page.reason === 'search_timeout') return fail('timeout', 'Xero took too long to load.');
      return pageChanged('Bank statements', [String(page.reason || 'unknown')]);
    }
    if (page.statusFilter !== 'Unreconciled') return pageChanged('Bank statements', ['status_filter']);
    const lines = parser.parseStatementRows(page.columns, page.rows);
    const problems = parser.statementProblems(page.columns, page.rows, lines, page.totalShownByXero, Boolean(page.truncated));
    if (problems.length) return pageChanged('Bank statements', problems);
    // accountId lets Akrio Verify link each line to this account's Reconcile tab in Xero.
    return { ok: true, lines: { shortCode, accountName, accountId, lines, truncated: Boolean(page.truncated), totalShownByXero: page.totalShownByXero } };
  } catch (error) {
    if (error && error.message === 'timeout') return fail('timeout', 'Xero took too long to load.');
    return fail('extension_error', 'The Xero page could not be read: ' + String((error && error.message) || error).slice(0, 200));
  } finally {
    clearTimeout(closeLater);
    if (tab && tab.id != null) chrome.tabs.remove(tab.id).catch(() => {});
  }
}

// ---- Zoho Books ----
const ZOHO_NOT_SIGNED_IN = 'Sign in to Zoho Books in this browser, then try again.';
// Every problem is an amount in a number or currency format the reader does not support yet: not a changed page,
// so a message of its own (the client cannot be read until support is added, whatever the user tries).
const zohoUnsupportedFormat = problems => ({
  ok: false, error: 'unsupported_format', problems: problems.slice(0, 20),
  message: 'Zoho Books shows this client\'s amounts in a number or currency format the extension cannot read yet, so nothing was saved. Please tell Aditya. ('
    + problems.slice(0, 5).join('; ').slice(0, 300) + ')',
});
const zohoPageChanged = problems => (problems.length && problems.every(problem => / amount_format$/.test(problem)) ? zohoUnsupportedFormat(problems) : {
  ok: false, error: 'page_changed', problems: problems.slice(0, 20),
  message: 'Zoho Books has changed its Banking page, so nothing was saved. Akrio Verify needs an update; please tell Aditya. ('
    + problems.slice(0, 5).join('; ').slice(0, 300) + ')',
});

// One Zoho Books organisation's Banking page: opened in a background tab at https://<data centre>/app/<org id>#/banking,
// read once it has finished drawing, then closed. Only the visible table is read; nothing is clicked or changed in
// Zoho and no Zoho data endpoint is called. booksHost is the client's data centre as Verify knows it; anything
// that is not one of Zoho's Books domains falls back to books.zoho.com.
// The Zoho sites are optional permissions (manifest optional_host_permissions), not required ones: adding required
// sites to an installed extension makes Chrome disable it on update until the user approves them, which would also
// stop every Xero read. So the first Zoho read opens the extension's own "allow Zoho Books" page (Chrome only asks
// for new sites from a click there) and reports that access is needed; nothing is read until it is granted.
const ZOHO_ACCESS_NEEDED = 'The extension needs your permission to open Zoho Books. A tab has opened: click "Allow Zoho Books" there, then try again.';
// Only Zoho's own sites: FreeAgent's site is optional too (since 1.6.0) and is asked for separately.
const zohoOrigins = () => (chrome.runtime.getManifest().optional_host_permissions || []).filter(origin => /zoho/i.test(origin));
async function hasZohoAccess() {
  const origins = zohoOrigins();
  try { return Boolean(origins.length) && await chrome.permissions.contains({ origins }); } catch (error) { return false; }
}

async function readZohoBanking(orgId, booksHost, progress = () => {}) {
  const zoho = self.AkrioZohoParser;
  if (!zoho.isZohoOrgId(orgId)) return fail('bad_org_id', 'This client has no valid Zoho Books organisation id.');
  if (!(await hasZohoAccess())) {
    await chrome.tabs.create({ url: chrome.runtime.getURL('zoho-access.html'), active: true }).catch(() => {});
    return fail('zoho_access_needed', ZOHO_ACCESS_NEEDED);
  }
  const host = zoho.isBooksHost(booksHost) ? String(booksHost).toLowerCase() : zoho.DEFAULT_BOOKS_HOST;
  let tab;
  const closeLater = setTimeout(() => { if (tab && tab.id != null) chrome.tabs.remove(tab.id).catch(() => {}); }, READ_DEADLINE_MS + 1000);
  const where = async () => { try { return new URL((await chrome.tabs.get(tab.id)).url || ''); } catch (error) { return null; } };
  const signedOut = async () => { const url = await where(); return Boolean(url && zoho.isZohoSignInHost(url.host)); };
  try {
    progress('opening');
    tab = await chrome.tabs.create({ url: zoho.bankingUrl(host, orgId), active: false });
    await waitForLoad(tab.id);
    progress('loaded');
    const loaded = await where();
    if (loaded && zoho.isZohoSignInHost(loaded.host)) return fail('not_signed_in', ZOHO_NOT_SIGNED_IN);
    if (!loaded || !zoho.isBooksHost(loaded.host)) return fail('unexpected_page', 'Zoho Books opened a different page than expected.');
    progress('reading');
    let page = null;
    try {
      const [injected] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['zoho-parser.js', 'zoho-read.js'] });
      page = injected && injected.result;
    } catch (error) {
      if (await signedOut()) return fail('not_signed_in', ZOHO_NOT_SIGNED_IN);
      throw error;
    }
    if (await signedOut()) return fail('not_signed_in', ZOHO_NOT_SIGNED_IN);
    if (!page) {
      await new Promise(resolve => setTimeout(resolve, 2500));
      if (await signedOut()) return fail('not_signed_in', ZOHO_NOT_SIGNED_IN);
      return fail('not_readable', 'Zoho Books\' Banking page could not be read.');
    }
    if (!zoho.isBooksHost(page.host)) return fail('unexpected_page', 'Zoho Books opened a different page than expected.');
    // Zoho opens the organisation in the address. Any other organisation (for example the user's default one,
    // when their login cannot open this client) must never be saved against this client.
    if (page.orgId !== orgId) {
      return fail('wrong_organisation', 'Zoho Books did not open this client. Check that your Zoho login has access to it.');
    }
    if (!page.onBanking) return fail('unexpected_page', 'Zoho Books opened a different screen than Banking.');
    if (!page.tableFound && page.noBankAccounts) return fail('no_bank_accounts', 'This client has no bank or card accounts in Zoho Books, so there is nothing to read. Nothing was saved.');
    if (!page.tableFound) return fail('not_readable', 'Zoho Books\' Banking page did not show the bank accounts table for this client.');
    if (Array.isArray(page.problems) && page.problems.length && (page.settled || page.stableWithProblems)) return zohoPageChanged(page.problems);
    if (!page.settled) return fail('not_settled', 'Zoho Books was too slow to show the bank accounts. Try again in a moment.');
    if (Array.isArray(page.problems) && page.problems.length) return zohoPageChanged(page.problems);
    return { ok: true, reading: { orgId, booksHost: page.host, pageTitle: page.pageTitle, summaryTotal: page.summaryTotal, accounts: page.accounts } };
  } catch (error) {
    if (error && error.message === 'timeout') return fail('timeout', 'Zoho Books took too long to load.');
    return fail('extension_error', 'The Zoho Books page could not be read: ' + String((error && error.message) || error).slice(0, 200));
  } finally {
    clearTimeout(closeLater);
    if (tab && tab.id != null) chrome.tabs.remove(tab.id).catch(() => {});
  }
}

// ---- FreeAgent (practice login) ----
// FreeAgent clients are read from the practice dashboard with the staff member's own practice login: the practice's
// "Switch to" link (/practice_dashboard/client_access/<id>) opens one client at a time on its own
// <client>.freeagent.com host, and freeagent-read.js then reads that client's invoice, bill, contact and bank lists.
// FreeAgent keeps one client open per login: opening the next client's "Switch to" link moves the login there.
// Nothing is clicked, submitted, exported or changed, and FreeAgent's API is not used. The FreeAgent site is an
// optional permission, asked for on the extension's own page the first time, like Zoho's.
const FREEAGENT_ORIGINS = ['https://*.freeagent.com/*'];
const FREEAGENT_DEADLINE_MS = 10 * 60 * 1000; // a large client's lists take a few minutes at a polite pace
const FREEAGENT_NOT_SIGNED_IN = 'Log in to FreeAgent with the practice login in this browser, then try again.';
const FREEAGENT_ACCESS_NEEDED = 'The extension needs your permission to open FreeAgent. A tab has opened: click "Allow FreeAgent" there, then try again.';
async function hasFreeAgentAccess() {
  try { return await chrome.permissions.contains({ origins: FREEAGENT_ORIGINS }); } catch (error) { return false; }
}
const freeAgentPageChanged = problems => (problems.length && problems.every(problem => / amount_format$/.test(problem)) ? {
  ok: false, error: 'unsupported_format', problems: problems.slice(0, 20),
  message: 'FreeAgent shows this client\'s amounts in a format the extension cannot read yet, so nothing was saved. Please tell Aditya. ('
    + problems.slice(0, 5).join('; ').slice(0, 300) + ')',
} : {
  ok: false, error: 'page_changed', problems: problems.slice(0, 20),
  message: 'FreeAgent has changed a page the extension reads, so nothing was saved. Akrio Verify needs an update; please tell Aditya. ('
    + problems.slice(0, 5).join('; ').slice(0, 300) + ')',
});

// Waits until the tab has finished loading somewhere other than the practice's "Switch to" address (FreeAgent
// redirects through it), up to a minute. Returns the URL it settled on, or null.
async function waitForFreeAgentLanding(tabId, practiceHost) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < LOAD_TIMEOUT_MS) {
    await new Promise(resolve => setTimeout(resolve, 500));
    let tab;
    try { tab = await chrome.tabs.get(tabId); } catch (error) { return null; }
    let url;
    try { url = new URL(tab.url || tab.pendingUrl || ''); } catch (error) { continue; }
    last = url;
    // FreeAgent sometimes shows the practice dashboard for a moment before moving to the client (seen 7 Dec 2026): a
    // practice page other than its sign-in counts as still switching for the first 30 seconds.
    const switching = url.host === practiceHost && (/^\/practice_dashboard\/client_access\//.test(url.pathname)
      || (!/^\/login\/?$/.test(url.pathname) && Date.now() - started < 30000));
    if (tab.status === 'complete' && !switching) return url;
  }
  return last;
}
const isFreeAgentLogin = url => Boolean(url) && (self.AkrioFreeAgentParser.isSignInHost(url.host) || /^\/login\/?$/.test(url.pathname));

async function openFreeAgentTab(url) {
  if (!(await hasFreeAgentAccess())) {
    await chrome.tabs.create({ url: chrome.runtime.getURL('freeagent-access.html'), active: true }).catch(() => {});
    return { failed: fail('freeagent_access_needed', FREEAGENT_ACCESS_NEEDED) };
  }
  return { tab: await chrome.tabs.create({ url, active: false }) };
}

// The practice's client list (every client the practice login can see), for choosing which to add to Verify.
async function readFreeAgentClients(practiceHost, progress = () => {}) {
  const fa = self.AkrioFreeAgentParser;
  if (!fa.isFreeAgentHost(practiceHost)) return fail('bad_practice', 'No valid FreeAgent practice address was given.');
  let tab;
  try {
    progress('opening');
    const opened = await openFreeAgentTab(fa.practiceClientsUrl(practiceHost, 1));
    if (opened.failed) return opened.failed;
    tab = opened.tab;
    await waitForLoad(tab.id);
    const landed = new URL((await chrome.tabs.get(tab.id)).url || 'about:blank');
    if (isFreeAgentLogin(landed)) return fail('not_signed_in', FREEAGENT_NOT_SIGNED_IN);
    if (landed.host !== practiceHost || !/^\/practice_dashboard\//.test(landed.pathname)) {
      return fail('unexpected_page', 'FreeAgent did not open the practice dashboard. Check the practice login.');
    }
    progress('reading');
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['freeagent-parser.js'] });
    const [injected] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async () => {
        const parser = self.AkrioFreeAgentParser;
        const clients = [];
        const problems = [];
        const seen = new Set();
        for (let number = 1; number <= 50; number++) {
          await new Promise(resolve => setTimeout(resolve, 350));
          const response = await fetch('/practice_dashboard/companies?per_page=100&page=' + number, { credentials: 'include' });
          if (new URL(response.url).pathname === '/login') return { signedOut: true };
          const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
          const parsed = parser.parsePracticeClients(parser.rawTable(parser.findTable(doc, 'Client relationship')));
          problems.push(...parsed.problems);
          let fresh = 0;
          for (const client of parsed.clients) if (!seen.has(client.id)) { seen.add(client.id); fresh++; clients.push(client); }
          if (!fresh) break;
        }
        return { clients, problems };
      },
    });
    const page = injected && injected.result;
    if (!page) return fail('not_readable', 'FreeAgent\'s practice dashboard could not be read.');
    if (page.signedOut) return fail('not_signed_in', FREEAGENT_NOT_SIGNED_IN);
    if (page.problems.length) return freeAgentPageChanged(page.problems);
    if (!page.clients.length) return freeAgentPageChanged(['clients: no clients found']);
    return { ok: true, practiceHost, clients: page.clients };
  } catch (error) {
    if (error && error.message === 'timeout') return fail('timeout', 'FreeAgent took too long to load.');
    return fail('extension_error', 'FreeAgent could not be read: ' + String((error && error.message) || error).slice(0, 200));
  } finally {
    if (tab && tab.id != null) chrome.tabs.remove(tab.id).catch(() => {});
  }
}

// One client's books. name is the client's name in Verify and clientHost the FreeAgent address it was read from
// before (null the first time): the tab must land on that client, or nothing is returned.
async function readFreeAgentClient(practiceHost, clientId, name, clientHost, progress = () => {}) {
  const fa = self.AkrioFreeAgentParser;
  if (!fa.isFreeAgentHost(practiceHost)) return fail('bad_practice', 'No valid FreeAgent practice address was given.');
  if (!fa.isClientAccessId(String(clientId || ''))) return fail('bad_client', 'This client has no valid FreeAgent client id.');
  if (clientHost != null && !fa.isFreeAgentHost(clientHost)) return fail('bad_client', 'This client\'s FreeAgent address is not valid.');
  let tab;
  try {
    progress('opening');
    const opened = await openFreeAgentTab(fa.clientAccessUrl(practiceHost, String(clientId)));
    if (opened.failed) return opened.failed;
    tab = opened.tab;
    const landed = await waitForFreeAgentLanding(tab.id, practiceHost);
    if (!landed) return fail('timeout', 'FreeAgent took too long to open this client.');
    if (isFreeAgentLogin(landed)) return fail('not_signed_in', FREEAGENT_NOT_SIGNED_IN);
    if (landed.host === practiceHost || !fa.isFreeAgentHost(landed.host)) {
      return fail('no_access', 'FreeAgent did not open this client from the practice dashboard. Check that the practice login can switch to it.');
    }
    if (clientHost && landed.host !== clientHost) {
      return fail('wrong_organisation', 'FreeAgent opened a different client than the one read before. Nothing was saved.');
    }
    progress('reading');
    const [injected] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['freeagent-parser.js', 'freeagent-read.js'] });
    const page = injected && injected.result;
    if (!page) return fail('not_readable', 'FreeAgent\'s pages could not be read.');
    if (!page.ok) {
      if (page.error === 'not_signed_in') return fail('not_signed_in', FREEAGENT_NOT_SIGNED_IN);
      if (page.error === 'wrong_organisation') return fail('wrong_organisation', 'FreeAgent moved to another client while reading. Nothing was saved; try again.');
      return fail('not_readable', 'FreeAgent\'s pages could not be read (' + String(page.detail || '').slice(0, 120) + ').');
    }
    if (page.host !== landed.host) return fail('wrong_organisation', 'FreeAgent moved to another client while reading. Nothing was saved; try again.');
    // The banner FreeAgent shows a practice user names the client being viewed: it must be this client.
    if (!page.viewing || !fa.sameName(page.viewing, name)) {
      return fail('wrong_organisation', 'FreeAgent opened "' + String(page.viewing || 'an unnamed client').slice(0, 80)
        + '", not "' + String(name || '').slice(0, 80) + '". Nothing was saved.');
    }
    if (page.problems.length) return freeAgentPageChanged(page.problems);
    if (page.truncated.length) return fail('too_large', 'This client has more ' + page.truncated.join(' and ') + ' than the extension reads in one go. Nothing was saved; please tell Aditya.');
    return {
      ok: true,
      reading: {
        clientId: String(clientId), practiceHost, clientHost: landed.host, viewing: page.viewing,
        invoices: page.invoices, creditNotes: page.creditNotes, bills: page.bills, contacts: page.contacts, bankAccounts: page.bankAccounts,
        lockDate: page.lockDate, yearEnd: page.yearEnd, dateFormat: page.dateFormat,
      },
    };
  } catch (error) {
    if (error && error.message === 'timeout') return fail('timeout', 'FreeAgent took too long to load.');
    return fail('extension_error', 'FreeAgent could not be read: ' + String((error && error.message) || error).slice(0, 200));
  } finally {
    if (tab && tab.id != null) chrome.tabs.remove(tab.id).catch(() => {});
  }
}

// ---- the daily FreeAgent read ----
// Once a day (08:00 on this computer, or when Chrome first opens after that) the extension opens Akrio Verify's
// dashboard in a background tab with ?freeagent-auto=1. The page runs "Read all FreeAgent clients" (clients read in
// the last 6 hours are skipped) and hands back its result; the tab is closed and the toolbar icon shows the outcome.
// It needs Chrome open, signed in to Akrio Verify, and logged in to FreeAgent with the practice login; if either is
// signed out, nothing is read and the icon says so. Only when FreeAgent has been allowed (someone has used it).
const DAILY_ALARM = 'freeagent-daily';
const DAILY_HOUR = 8;
const DAILY_PAGE = 'https://wf.morethanaccountants.co.uk/akrio-verify/?freeagent-auto=1';
const DAILY_LIMIT_MS = 4 * 3600 * 1000;
async function scheduleDaily() {
  try { await chrome.alarms.create(DAILY_ALARM, { when: self.AkrioFreeAgentParser.nextDailyRun(Date.now(), DAILY_HOUR), periodInMinutes: 1440 }); }
  catch (error) { /* no alarms: the run is simply not scheduled */ }
}
async function dailyState() {
  try { return (await chrome.storage.local.get('freeagentDaily')).freeagentDaily || {}; } catch (error) { return {}; }
}
async function setDailyState(state) {
  try { await chrome.storage.local.set({ freeagentDaily: state }); } catch (error) { /* the next run still happens */ }
}
// Verify not reachable when the run starts (seen 8 Dec 2026: the Mac woke at 09:19 and the page opened before the
// network was back, which was then wrongly reported as "signed out"): try again every 10 minutes, up to 6 times.
const DAILY_RETRY_ALARM = 'freeagent-daily-retry';
const DAILY_RETRY_MINUTES = 10;
const DAILY_RETRIES = 6;
async function retryDailyLater(tabId, attempt) {
  const state = await dailyState();
  if (attempt >= DAILY_RETRIES) {
    return finishDaily(tabId, fail('verify_unreachable', 'Daily FreeAgent read: Akrio Verify could not be reached this morning (no connection?). Run "Read all FreeAgent clients" when it opens.'));
  }
  await setDailyState({ ...state, tabId: null, retries: attempt + 1 });
  chrome.tabs.remove(tabId).catch(() => {});
  try { await chrome.alarms.create(DAILY_RETRY_ALARM, { delayInMinutes: DAILY_RETRY_MINUTES }); } catch (error) { /* tomorrow's run still happens */ }
  await recordStatus(fail('retrying', 'Daily FreeAgent read: Akrio Verify could not be reached (no connection yet?). Trying again in '
    + DAILY_RETRY_MINUTES + ' minutes (' + (attempt + 1) + ' of ' + DAILY_RETRIES + ').'), 'freeagent');
}
async function runDaily({ catchUp = false, retry = false } = {}) {
  if (!(await hasFreeAgentAccess())) return;
  const state = await dailyState();
  const now = Date.now();
  const fa = self.AkrioFreeAgentParser;
  if (catchUp && !fa.dailyRunDue(now, state.lastDay, DAILY_HOUR)) return;
  const attempt = retry ? (state.retries || 0) : 0;
  if (state.tabId != null && now - (state.startedAt || 0) < DAILY_LIMIT_MS) {
    try { await chrome.tabs.get(state.tabId); return; } catch (error) { /* that tab is gone: start again */ }
  }
  const tab = await chrome.tabs.create({ url: DAILY_PAGE, active: false });
  await setDailyState({ lastDay: fa.localDay(now), tabId: tab.id, startedAt: now, retries: attempt });
  try {
    await waitForLoad(tab.id);
    const landed = new URL((await chrome.tabs.get(tab.id)).url || 'about:blank');
    const onVerify = landed.href.startsWith(ALLOWED_SENDERS[0]);
    // Only Verify's own sign-in page means signed out. Anything else (Chrome's "no internet" page, a blank tab) is
    // Verify not reachable yet: try again shortly rather than give up for the day.
    if (onVerify && /\/login\/?$/.test(landed.pathname)) {
      await finishDaily(tab.id, fail('verify_signed_out', 'Daily FreeAgent read: Akrio Verify is signed out in this browser. Sign in and run "Read all FreeAgent clients".'));
    } else if (!onVerify) {
      await retryDailyLater(tab.id, attempt);
      return;
    }
  } catch (error) {
    await retryDailyLater(tab.id, attempt);
    return;
  }
  setTimeout(async () => {
    const latest = await dailyState();
    if (latest.tabId === tab.id) await finishDaily(tab.id, fail('timeout', 'Daily FreeAgent read did not finish within 4 hours.'));
  }, DAILY_LIMIT_MS);
}
async function finishDaily(tabId, result) {
  const state = await dailyState();
  if (state.tabId === tabId) await setDailyState({ ...state, tabId: null, finishedAt: Date.now() });
  chrome.tabs.remove(tabId).catch(() => {});
  await recordStatus(result, 'freeagent');
}
chrome.runtime.onInstalled.addListener(() => { scheduleDaily(); });
chrome.runtime.onStartup.addListener(() => { scheduleDaily(); runDaily({ catchUp: true }).catch(() => {}); });
if (chrome.alarms) chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === DAILY_ALARM) runDaily().catch(() => {});
  if (alarm.name === DAILY_RETRY_ALARM) runDaily({ retry: true }).catch(() => {});
});

// One read can never hold up the ones after it. Chrome may pause a background tab (for example while the
// computer is busy or the window is hidden), and then the page script never finishes; without a deadline
// every later client would wait behind it and the whole run would stall.
const READ_DEADLINE_MS = 110000;
function withDeadline(work, slowMessage = 'Xero took too long to load.', deadlineMs = READ_DEADLINE_MS) {
  let timer;
  const deadline = new Promise(resolve => {
    timer = setTimeout(() => resolve(fail('timeout', slowMessage)), deadlineMs);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

let queue = Promise.resolve();
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const fromVerify = sender.id === chrome.runtime.id && typeof sender.url === 'string'
    && ALLOWED_SENDERS.some(prefix => sender.url.startsWith(prefix));
  if (!fromVerify || !message || !['READ_BANK_PAGE', 'READ_BANK_LINES', 'READ_ZOHO_BANKING', 'READ_FREEAGENT_CLIENTS', 'READ_FREEAGENT'].includes(message.type)) return false;
  // Stage updates go only to the Verify tab that asked; a closed tab simply misses them.
  const progress = stage => {
    if (sender.tab && sender.tab.id != null) chrome.tabs.sendMessage(sender.tab.id, { type: 'READ_PROGRESS', stage }).catch(() => {});
  };
  if (message.type === 'READ_FREEAGENT_CLIENTS' || message.type === 'READ_FREEAGENT') {
    const answerFreeAgent = async result => { await recordStatus(result, 'freeagent'); sendResponse(result); };
    const work = message.type === 'READ_FREEAGENT'
      ? () => readFreeAgentClient(message.practiceHost, message.clientId, message.name, message.clientHost, progress)
      : () => readFreeAgentClients(message.practiceHost, progress);
    queue = queue.then(() => withDeadline(work(), 'FreeAgent took too long to load.', FREEAGENT_DEADLINE_MS))
      .then(answerFreeAgent, () => answerFreeAgent(fail('extension_error', 'Unexpected error.')));
    return true; // answer asynchronously
  }
  if (message.type === 'READ_ZOHO_BANKING') {
    const answerZoho = async result => { await recordStatus(result, 'zoho'); sendResponse(result); };
    queue = queue.then(() => withDeadline(readZohoBanking(message.orgId, message.booksHost, progress), 'Zoho Books took too long to load.'))
      .then(answerZoho, () => answerZoho(fail('extension_error', 'Unexpected error.')));
    return true; // answer asynchronously
  }
  const work = message.type === 'READ_BANK_LINES'
    ? () => readBankLines(message.shortCode, message.accountName, progress)
    : () => readBankPage(message.shortCode, progress);
  const answer = async result => { await recordStatus(result); sendResponse(result); };
  queue = queue.then(() => withDeadline(work())).then(answer, () => answer(fail('extension_error', 'Unexpected error.')));
  return true; // answer asynchronously
});

// The daily FreeAgent run's result (registered after the reads' handler, which answers every other message).
chrome.runtime.onMessage.addListener((message, sender) => {
  if (!message || message.type !== 'FREEAGENT_AUTO_DONE') return false;
  const fromVerify = sender.id === chrome.runtime.id && typeof sender.url === 'string' && ALLOWED_SENDERS.some(prefix => sender.url.startsWith(prefix));
  if (!fromVerify || !sender.tab) return false;
  (async () => {
    const state = await dailyState();
    if (state.tabId !== sender.tab.id) return; // a run someone started by hand: their page shows it
    const summary = message.done + ' saved, ' + message.failed + ' not saved' + (message.skipped ? ', ' + message.skipped + ' read earlier today' : '');
    let result;
    if (message.stoppedFor === 'not_signed_in') result = fail('not_signed_in', 'Daily FreeAgent read stopped: log in to FreeAgent with the practice login, then run "Read all FreeAgent clients" (' + summary + ').');
    else if (message.stoppedFor) result = fail(message.stoppedFor, 'Daily FreeAgent read stopped: ' + (message.message || message.stoppedFor) + ' (' + summary + ').');
    else if (message.failed) result = fail('partly_read', 'Daily FreeAgent read: ' + summary + '. Open the dashboard to read the others again.');
    else result = { ok: true, message: 'Daily FreeAgent read: ' + summary + '.' };
    await finishDaily(sender.tab.id, result);
  })();
  return false;
});
