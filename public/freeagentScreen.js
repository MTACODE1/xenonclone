// Page side of "FreeAgent read through the practice login" (routes/freeagentScreen.js). It asks the Akrio Verify
// browser extension (1.6.0 or later) to read FreeAgent in the staff member's own browser and saves the answer to
// Verify. Three places use it:
//   [data-fa-add]      the "Add FreeAgent clients" page: reads the practice's client list, saves the ticked ones
//   [data-fa-card]     a FreeAgent client's page: "Read from FreeAgent" and what the last read found
//   [data-fa-all]      the dashboard: "Read all FreeAgent clients", one at a time
// Kept apart from bankScreen.js and zohoBankScreen.js so the Xero and Zoho cards are not changed.
(function () {
  'use strict';
  const FROM_PAGE = 'akrio-verify-page';
  const FROM_EXTENSION = 'akrio-verify-extension';
  const NEEDED_VERSION = [1, 6, 0];
  const READ_TIMEOUT_MS = 11 * 60 * 1000; // the extension gives up at 10 minutes
  const pending = new Map();
  let counter = 0;

  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || data.source !== FROM_EXTENSION || !pending.has(data.requestId)) return;
    const entry = pending.get(data.requestId);
    if (data.type === 'READ_PROGRESS') { if (entry.onProgress) entry.onProgress(data.stage); return; }
    pending.delete(data.requestId);
    entry.finish(data);
  });
  function askExtension(message, timeoutMs, onProgress) {
    return new Promise(resolve => {
      // Request ids start with "f" so they never clash with the Xero ("") or Zoho ("z") cards on the same page.
      const requestId = 'f' + Date.now() + '-' + (++counter);
      const timer = setTimeout(() => { pending.delete(requestId); resolve(null); }, timeoutMs);
      pending.set(requestId, { onProgress, finish: data => { clearTimeout(timer); resolve(data); } });
      window.postMessage({ source: FROM_PAGE, requestId, ...message }, window.location.origin);
    });
  }
  let versionCheck = null;
  const extensionVersion = () => {
    if (!versionCheck) {
      versionCheck = (async () => {
        for (let attempt = 0; attempt < 8; attempt++) {
          const answer = await askExtension({ type: 'PING' }, 1000);
          if (answer) return String(answer.version || '0');
        }
        return null;
      })().then(found => { if (!found) versionCheck = null; return found; });
    }
    return versionCheck;
  };
  const versionAtLeast = (version, wanted) => {
    const parts = String(version).split('.').map(Number);
    for (let i = 0; i < wanted.length; i++) {
      if ((parts[i] || 0) > wanted[i]) return true;
      if ((parts[i] || 0) < wanted[i]) return false;
    }
    return true;
  };
  function problem(code, message) { const error = new Error(message); error.code = code; return error; }
  async function readyExtension() {
    const version = await extensionVersion();
    if (!version) throw problem('no_extension', 'The Akrio Verify extension was not found in this browser. Install it, or reload this page if you have just installed it.');
    if (!versionAtLeast(version, NEEDED_VERSION)) {
      throw problem('old_extension', 'Reading FreeAgent needs version ' + NEEDED_VERSION.join('.') + ' of the Akrio Verify extension; this browser has ' + version + '. Update or reload it (chrome://extensions), reload this page and try again.');
    }
  }
  async function getJson(url, options) {
    let response;
    try {
      response = await fetch(url, { credentials: 'same-origin', headers: { accept: 'application/json' }, ...options });
    } catch (error) {
      throw problem('verify_unreachable', 'Akrio Verify could not be reached. Check your connection.');
    }
    if (!(response.headers.get('content-type') || '').includes('json')) {
      if (response.redirected && /\/login(\?|$)/.test(response.url)) throw problem('verify_signed_out', 'Your Akrio Verify session has ended. Sign in again.');
      if (response.status === 503) throw problem('verify_starting', 'Akrio Verify is starting up. Try again in a minute.');
      throw problem('verify_error', 'Akrio Verify gave an unexpected answer (status ' + response.status + '). Nothing was saved.');
    }
    const body = await response.json();
    if (!response.ok) throw problem('verify_refused', body.error || 'Akrio Verify refused it.');
    return body;
  }
  const postJson = (url, csrf, body) => getJson(url, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', 'x-csrf-token': csrf }, body: JSON.stringify(body),
  });

  // Reads one client through the extension and saves it. Throws an Error with a plain message.
  async function readOne(base, csrf, client, onStage = () => {}) {
    await readyExtension();
    const answer = await askExtension({
      type: 'READ_FREEAGENT', practiceHost: client.practiceHost, clientId: client.clientId, name: client.name, clientHost: client.clientHost || null,
    }, READ_TIMEOUT_MS, onStage);
    if (!answer) throw problem('timeout', 'The extension did not answer in time. Nothing was saved.');
    if (!answer.ok) throw problem(answer.error, answer.message || 'FreeAgent could not be read. Nothing was saved.');
    onStage('saving');
    return postJson(base + '/api/bank-screen/freeagent/readings', csrf, { reading: answer.reading, tenantId: client.tenantId });
  }

  // ---- drawing ----
  const el = (tag, text, style) => { const node = document.createElement(tag); if (text != null) node.textContent = text; if (style) node.style.cssText = style; return node; };
  const TONES = {
    bad: 'background:#FDEDE8;border:1px solid #F7C6BB;color:#7A271A;',
    warn: 'background:#FEF5E5;border:1px solid #F8DDB1;color:#7A4510;',
    good: 'background:#E6FFFA;border:1px solid #B8EDE2;color:#0B5F50;',
    muted: 'background:#F4F6FA;border:1px solid #E5EAF2;color:#5A6A85;',
  };
  function box(tone, title, message) {
    const node = el('div', null, 'border-radius:8px;padding:10px 14px;margin-bottom:10px;font-size:0.8rem;line-height:1.45;' + TONES[tone]);
    node.setAttribute('role', tone === 'bad' ? 'alert' : 'status');
    node.appendChild(el('div', title, 'font-weight:700;margin-bottom:2px;'));
    if (message) node.appendChild(el('div', message));
    return node;
  }
  const FAILURE_TITLES = {
    freeagent_access_needed: 'Allow the extension to open FreeAgent',
    not_signed_in: 'FreeAgent is not logged in',
    no_access: 'The practice login cannot open this client',
    wrong_organisation: 'FreeAgent opened a different client',
    page_changed: 'FreeAgent has changed a page',
    unsupported_format: 'Amounts in a format the extension cannot read yet',
    no_extension: 'Browser extension not found',
    old_extension: 'The extension needs updating',
    timeout: 'FreeAgent took too long',
  };
  const failureBox = error => box('bad', FAILURE_TITLES[error.code] || 'FreeAgent could not be read', error.message);
  const STAGES = { opening: 'Opening FreeAgent…', loaded: 'FreeAgent opened…', reading: 'Reading invoices, bills, contacts and bank accounts…', saving: 'Saving to Akrio Verify…' };
  const whenRead = date => date.toLocaleString('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const money = (value, currency) => (value == null ? '—' : (value < 0 ? '-' : '') + (currency ? currency + ' ' : '£') + Math.abs(value).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const isStale = (iso, days) => !iso || (Date.now() - new Date(iso).getTime()) > days * 86400000;

  // ---- a client's page ----
  function renderLatest(body, data) {
    body.textContent = '';
    const latest = data.latest;
    if (!latest) {
      body.appendChild(box('muted', 'Not read yet', 'Click "Read from FreeAgent" while you are logged in to FreeAgent with the practice login. The checks are worked out from what is read.'));
      return;
    }
    const readAt = new Date(latest.readAt);
    if (isStale(latest.readAt, data.staleAfterDays)) {
      body.appendChild(box('warn', 'This read is out of date', 'It was taken on ' + whenRead(readAt) + ', more than ' + data.staleAfterDays
        + ' days ago. FreeAgent may show different figures now, and the checks below are from that read. Click "Read from FreeAgent" for a fresh one.'));
    }
    body.appendChild(el('div', 'Read ' + whenRead(readAt) + (latest.readBy ? ' by ' + latest.readBy : '') + ': '
      + latest.counts.invoices + ' invoices, ' + latest.counts.creditNotes + ' credit notes, ' + latest.counts.bills + ' bills, '
      + latest.counts.contacts + ' contacts.', 'font-size:0.8rem;color:#2A3547;margin-bottom:10px;'));
    const accounts = latest.bankAccounts || [];
    if (accounts.length) {
      const table = el('table', null, 'width:100%;border-collapse:collapse;font-size:0.8rem;');
      const head = el('tr');
      ['Bank account', 'For approval', 'Unexplained', 'Balance', 'Balance date'].forEach((label, i) => head.appendChild(el('th', label,
        'padding:6px 10px;border-bottom:1px solid #E5EAF2;color:#5A6A85;font-weight:600;' + (i ? 'text-align:right;' : 'text-align:left;'))));
      const thead = el('thead'); thead.appendChild(head); table.appendChild(thead);
      const tbody = el('tbody');
      for (const account of accounts) {
        const row = el('tr');
        const cell = (text, style) => row.appendChild(el('td', text, 'padding:6px 10px;border-bottom:1px solid #F2F4F8;' + (style || '')));
        cell(account.accountName, 'font-weight:600;');
        cell(String(account.forApproval), 'text-align:right;' + (account.forApproval ? 'color:#B25E09;font-weight:600;' : ''));
        cell(String(account.unexplained), 'text-align:right;' + (account.unexplained ? 'color:#B25E09;font-weight:600;' : ''));
        cell(money(account.balance, account.currency), 'text-align:right;font-variant-numeric:tabular-nums;');
        cell(account.balanceDate ? account.balanceDate.split('-').reverse().join('/') : '—', 'text-align:right;');
        tbody.appendChild(row);
      }
      table.appendChild(tbody);
      body.appendChild(table);
    } else {
      body.appendChild(el('div', 'No bank accounts were shown on FreeAgent\'s Bank Accounts page.', 'font-size:0.8rem;color:#7C8FAC;'));
    }
    body.appendChild(el('div', 'From FreeAgent\'s own lists, read through the practice login. The lists show each document\'s total and status, not part payments: an open invoice or bill counts as owed in full, and invoice turnover is shown as not available.',
      'font-size:0.72rem;color:#7C8FAC;margin-top:10px;line-height:1.45;'));
  }
  function setupCard(card) {
    const base = card.dataset.basePath || '';
    const csrf = card.dataset.csrf || '';
    const tenantId = card.dataset.tenantId;
    const body = card.querySelector('[data-fa-body]');
    const note = card.querySelector('[data-fa-note]');
    const button = card.querySelector('[data-fa-read]');
    let info = null;
    const load = async () => {
      try {
        info = await getJson(base + '/api/bank-screen/freeagent/latest/' + encodeURIComponent(tenantId));
        renderLatest(body, info);
      } catch (error) { body.textContent = ''; body.appendChild(failureBox(error)); }
    };
    button.addEventListener('click', async () => {
      if (!info) await load();
      if (!info) return;
      button.disabled = true;
      note.textContent = '';
      try {
        const saved = await readOne(base, csrf, { ...info, tenantId }, stage => { note.textContent = STAGES[stage] || ''; });
        note.textContent = 'Saved. The checks are being worked out again; reload the page in a minute to see them.';
        if (saved.checks !== 'started') note.textContent = 'Saved, but the checks did not start. Click Sync on this page.';
        await load();
      } catch (error) {
        note.textContent = '';
        body.insertBefore(failureBox(error), body.firstChild);
      } finally { button.disabled = false; }
    });
    load();
  }

  // ---- adding clients ----
  function setupAdd(root) {
    const base = root.dataset.basePath || '';
    const csrf = root.dataset.csrf || '';
    const out = root.querySelector('[data-fa-add-out]');
    const hostInput = root.querySelector('[data-fa-practice]');
    const loadButton = root.querySelector('[data-fa-load]');
    getJson(base + '/api/bank-screen/freeagent/practice').then(data => { if (!hostInput.value) hostInput.value = data.practiceHost || ''; root._added = new Set(data.added || []); }).catch(() => {});
    loadButton.addEventListener('click', async () => {
      out.textContent = '';
      loadButton.disabled = true;
      const practiceHost = hostInput.value.trim().toLowerCase();
      try {
        await readyExtension();
        out.appendChild(box('muted', 'Reading the practice dashboard…', 'This takes a few seconds.'));
        const answer = await askExtension({ type: 'READ_FREEAGENT_CLIENTS', practiceHost }, 120000);
        out.textContent = '';
        if (!answer) throw problem('timeout', 'The extension did not answer in time.');
        if (!answer.ok) throw problem(answer.error, answer.message);
        const added = root._added || new Set();
        const list = el('div');
        const toggleAll = el('label', null, 'display:block;margin:8px 0;font-weight:600;');
        const all = el('input'); all.type = 'checkbox'; toggleAll.appendChild(all); toggleAll.appendChild(document.createTextNode(' Select every client that can be opened'));
        list.appendChild(toggleAll);
        const boxes = [];
        for (const client of answer.clients) {
          const line = el('label', null, 'display:flex;gap:10px;align-items:center;padding:4px 0;border-bottom:1px solid #F2F4F8;font-size:0.85rem;');
          const tick = el('input'); tick.type = 'checkbox'; tick.value = client.id; tick.dataset.name = client.name;
          const already = added.has(client.id);
          if (!client.canOpen || already) tick.disabled = true;
          if (already) tick.checked = true;
          line.appendChild(tick);
          line.appendChild(el('span', client.name, 'flex:1;'));
          line.appendChild(el('span', already ? 'Already in Verify' : !client.canOpen ? 'Cannot be opened (' + (client.status || 'closed') + ')' : (client.status || ''), 'color:#7C8FAC;font-size:0.75rem;'));
          list.appendChild(line);
          if (!tick.disabled) boxes.push(tick);
        }
        all.addEventListener('change', () => boxes.forEach(tick => { tick.checked = all.checked; }));
        const save = el('button', 'Add the ticked clients to Akrio Verify', 'margin-top:12px;');
        save.className = 'btn btn-primary btn-sm';
        save.type = 'button';
        save.addEventListener('click', async () => {
          const clients = boxes.filter(tick => tick.checked).map(tick => ({ id: tick.value, name: tick.dataset.name }));
          if (!clients.length) return;
          save.disabled = true;
          try {
            const result = await postJson(base + '/api/bank-screen/freeagent/clients', csrf, { practiceHost, clients });
            out.textContent = '';
            out.appendChild(box('good', result.added.length + ' client(s) added', 'Next: open each one in Akrio Verify and click "Read from FreeAgent", or use "Read all FreeAgent clients" on the dashboard.'));
            const back = el('a', 'Back to the dashboard'); back.href = base + '/'; out.appendChild(back);
          } catch (error) { save.disabled = false; out.insertBefore(failureBox(error), out.firstChild); }
        });
        out.appendChild(el('div', answer.clients.length + ' clients can be seen with this practice login. Tick the ones to check in Akrio Verify. Verify only reads their books.', 'font-size:0.85rem;margin-bottom:6px;'));
        out.appendChild(list);
        out.appendChild(save);
      } catch (error) {
        out.textContent = '';
        out.appendChild(failureBox(error));
      } finally { loadButton.disabled = false; }
    });
  }

  // ---- the dashboard: read every FreeAgent client, one at a time ----
  function setupAll(root) {
    const base = root.dataset.basePath || '';
    const csrf = root.dataset.csrf || '';
    // Heading, "i" and buttons on one line; the client count and explanation open in a dialog from the "i".
    const line = el('div'); line.className = 'panel-line';
    const heading = el('span', 'FreeAgent clients'); heading.className = 'panel-line-title'; heading.title = 'FreeAgent clients (read through the practice login)'; line.appendChild(heading);
    const status = el('div', 'Loading…');
    const about = 'Reads every FreeAgent client through the practice login, one at a time. Stay logged in to FreeAgent with the practice login and keep this tab open while it runs.';
    const addLink = () => { const add = el('a', 'Add FreeAgent clients'); add.href = base + '/freeagent-clients'; add.className = 'btn btn-outlined btn-sm'; return add; };
    if (window.AkrioInfo) line.appendChild(window.AkrioInfo.button('FreeAgent clients (read through the practice login)', () => [status.textContent, about, addLink()]));
    else { heading.title = about; line.appendChild(addLink()); }
    const actions = el('div'); actions.className = 'panel-line-actions';
    const button = el('button', 'Read all clients'); button.title = 'Read all FreeAgent clients';
    button.className = 'btn btn-primary btn-sm'; button.type = 'button';
    actions.appendChild(button); line.appendChild(actions);
    const log = el('div', null, 'margin-top:8px;font-size:0.8rem;');
    root.appendChild(line); root.appendChild(log);
    let organisations = [];
    let staleDays = 7;
    // The extension's daily run opens this page with ?freeagent-auto=1: the run starts by itself and its result is
    // handed back to the extension, which closes the tab and shows the result on its toolbar icon.
    const auto = /[?&]freeagent-auto=1(&|$)/.test(window.location.search);
    const reportAuto = result => {
      if (auto) window.postMessage({ source: FROM_PAGE, requestId: 'freeagent-auto', type: 'FREEAGENT_AUTO_DONE', ...result }, window.location.origin);
    };
    getJson(base + '/api/bank-screen/freeagent/organisations').then(data => {
      organisations = data.organisations; staleDays = data.staleAfterDays;
      const stale = organisations.filter(org => isStale(org.lastReadAt, staleDays)).length;
      status.textContent = organisations.length + ' FreeAgent client(s); ' + stale + ' not read in the last ' + staleDays + ' days.';
      if (auto) button.click();
    }).catch(error => { status.textContent = error.message; reportAuto({ done: 0, failed: 0, skipped: 0, stoppedFor: error.code || 'verify_error', message: error.message }); });
    button.addEventListener('click', async () => {
      button.disabled = true;
      log.textContent = '';
      let done = 0, failed = 0, stoppedFor = null, stopMessage = null;
      // A client read in the last 6 hours is skipped, so running it again after a stop (FreeAgent logged out, say)
      // carries on with the clients still to do instead of starting again at A. Its own page still reads it any time.
      const RECENT_MS = 6 * 3600 * 1000;
      // A read without the lock date and year end (made before they were read) does not count: it is read again.
      const recent = org => org.lastReadAt && org.lastReadComplete && Date.now() - new Date(org.lastReadAt).getTime() < RECENT_MS;
      const skipped = organisations.filter(recent).length;
      if (skipped) log.appendChild(el('div', skipped + ' client(s) read in the last 6 hours were skipped.', 'color:#5A6A85;'));
      for (const org of organisations.filter(org => !recent(org))) {
        const line = el('div', org.name + ': reading…');
        log.appendChild(line);
        try {
          await readOne(base, csrf, org, stage => { line.textContent = org.name + ': ' + (STAGES[stage] || 'reading…'); });
          line.textContent = org.name + ': saved'; done++;
          org.lastReadAt = new Date().toISOString(); org.lastReadComplete = true;
        } catch (error) {
          line.textContent = org.name + ': not saved (' + error.message + ')'; line.style.color = '#B42318'; failed++;
          // Logged out or no extension: the rest would fail the same way, so stop.
          if (['not_signed_in', 'no_extension', 'old_extension', 'freeagent_access_needed', 'verify_signed_out'].includes(error.code)) {
            stoppedFor = error.code; stopMessage = error.message; break;
          }
        }
      }
      log.appendChild(el('div', 'Finished: ' + done + ' saved, ' + failed + ' not saved.', 'font-weight:600;margin-top:4px;'));
      button.disabled = false;
      reportAuto({ done, failed, skipped, stoppedFor, message: stopMessage });
    });
  }

  const start = () => {
    document.querySelectorAll('[data-fa-card]').forEach(setupCard);
    document.querySelectorAll('[data-fa-add]').forEach(setupAdd);
    document.querySelectorAll('[data-fa-all]').forEach(setupAll);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
