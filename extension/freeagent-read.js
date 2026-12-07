// Injected by the service worker into a FreeAgent client's tab (https://<client>.freeagent.com/...), after
// freeagent-parser.js, once the practice dashboard's "Switch to" link has opened that client. It reads FreeAgent's
// own list pages the way a person would open them (plain page loads, GET only, one at a time with a pause): the
// invoice list, the bill list, the contact cards and the bank accounts summary. It never clicks, types, submits,
// exports or calls FreeAgent's API. The last expression is the result.
//
// Limits, said plainly so nobody reads more into the figures than is there: the lists show each document's total
// and status but not part payments, net amounts of invoices or line coding. An open document counts as owed in
// full, invoice turnover is "not available", and nothing here is used for the coding checks.
(async function () {
  'use strict';
  const parser = self.AkrioFreeAgentParser;
  const PAUSE_MS = 350;
  const MAX_PAGES = 400; // 40,000 documents of one kind: far beyond any client; stops rather than loop for ever
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const squash = text => String(text == null ? '' : text).replace(/\s+/g, ' ').trim();

  // One page of this client, read as a document. A redirect to FreeAgent's sign-in or to another host is refused.
  let signedOut = false;
  let wrongHost = false;
  async function page(path) {
    await sleep(PAUSE_MS);
    const response = await fetch(path, { credentials: 'include', redirect: 'follow', headers: { accept: 'text/html' } });
    const landed = new URL(response.url);
    if (parser.isSignInHost(landed.host)) { signedOut = true; throw new Error('signed_out'); }
    if (landed.host !== location.host) { wrongHost = true; throw new Error('wrong_host'); }
    if (!response.ok) throw new Error('status ' + response.status + ' for ' + landed.pathname);
    return new DOMParser().parseFromString(await response.text(), 'text/html');
  }

  const rawTable = parser.rawTable;

  // Every page of one list, until a page brings nothing new. Rows are told apart by the first document link in them.
  async function allPages(pathFor, pickTable, keyOf) {
    const out = { headers: null, rows: [] };
    const seen = new Set();
    for (let number = 1; number <= MAX_PAGES; number++) {
      const raw = rawTable(pickTable(await page(pathFor(number))));
      if (!raw) return number === 1 ? null : out;
      if (!out.headers) {
        out.headers = raw.headers;
        // The list's own totals (bills: "GBP Total Unpaid £..." lines, the whole list's, on every page).
        out.footer = raw.rows.filter(row => /(^|\s)(total|sub_total)(\s|$)/.test(row.rowClass)).map(row => row.cells.map(cell => cell.text).join(' '));
      }
      let fresh = 0;
      for (const row of raw.rows) {
        const key = keyOf(row);
        if (key == null) { if (!/(^|\s)(total|sub_total)(\s|$)/.test(row.rowClass)) out.rows.push(row); continue; }
        if (seen.has(key)) continue;
        seen.add(key); fresh++; out.rows.push(row);
      }
      if (!fresh) return out;
    }
    out.truncated = true;
    return out;
  }
  // The row's own document link (invoices/123 or credit_notes/123: both are in the invoice list).
  const firstLink = pattern => row => {
    for (const cell of row.cells) for (const link of cell.links) { const match = link.path.match(pattern); if (match) return match[1]; }
    return null;
  };

  // Contact cards: the link in each card's heading row.
  async function contactCards(filter) {
    const cards = [];
    const seen = new Set();
    for (let number = 1; number <= MAX_PAGES; number++) {
      const doc = await page('/contacts?filter=' + filter + '&per_page=100&page=' + number);
      let fresh = 0;
      for (const link of doc.querySelectorAll('main a[href]')) {
        const match = (link.getAttribute('href') || '').split(/[?#]/)[0].match(/^\/contacts\/(\d{1,15})$/);
        if (!match || !link.closest('.fe-CardV2-row--header') || seen.has(match[1])) continue;
        seen.add(match[1]); fresh++;
        cards.push({ id: match[1], name: squash(link.textContent) });
      }
      if (!fresh) return cards;
    }
    return cards;
  }

  const result = { host: location.host, viewing: null, problems: [], truncated: [] };
  try {
    // Which client this tab is in: the banner FreeAgent shows to a practice user, and the page title.
    const overview = await page('/overview');
    result.viewing = parser.viewingName((overview.body && overview.body.textContent) || '');

    // The company's own date format (Settings > Date Format): every date in its lists is read in that format only.
    const settings = await page('/settings/customize');
    const select = settings.querySelector('select[name="company[short_date_format]"]');
    const chosen = select && (select.querySelector('option[selected]') || select.options[select.selectedIndex]);
    const dateFormat = parser.dateFormatFrom(chosen ? chosen.value : '');
    if (!dateFormat) throw new Error('date format setting not found');
    result.dateFormat = dateFormat;

    const invoiceTable = await allPages(n => '/invoices?view=all&per_page=100&page=' + n,
      doc => parser.findTable(doc, 'Total value'), firstLink(/^\/((?:invoices|credit_notes)\/\d+)$/));
    const billTable = await allPages(n => '/bills?view=all&period=all&per_page=100&page=' + n,
      doc => parser.findTable(doc, 'Bill Date'), firstLink(/^\/bills\/(\d+)$/));
    const active = await contactCards('active');
    const hidden = await contactCards('hidden');
    // FreeAgent's own "still owed" totals for the open invoices (and credit notes), per currency, from the table's footer.
    const openDoc = await page('/invoices?view=open_or_overdue&per_page=100');
    const openTable = parser.findTable(openDoc, 'Total value');
    const invoiceFooter = openTable && openTable.querySelector('tfoot')
      ? [...openTable.querySelectorAll('tfoot tr')].map(tr => tr.textContent) : [];
    // Lock date (latest "Locked to" under Settings > Account Locking; no table = no lock) and year end (Settings >
    // Accounting Dates > Accounting Periods).
    const locksDoc = await page('/settings/account_locks');
    const locksTable = parser.findTable(locksDoc, 'Locked to');
    const locks = parser.parseLocks(locksTable ? rawTable(locksTable) : null, { dateFormat });
    if (!locksTable && /active account locks/i.test((locksDoc.body && locksDoc.body.textContent) || '')) locks.problems.push('account locks: table not found');
    const periodsDoc = await page('/settings/accounting_period_changes');
    const periodsTable = parser.findTable(periodsDoc, 'Accounting period end');
    const periods = parser.parseYearEnd(periodsTable ? rawTable(periodsTable) : null, { dateFormat });
    const bankDoc = await page('/bank_accounts');
    const bankTable = rawTable(parser.findTable(bankDoc, 'Unexplained'));

    // An empty client has no table at all: that is "nothing there", not a changed page, when FreeAgent says so.
    // Only FreeAgent's own "Create your first invoice/bill" page counts as empty; anything else without a table is a problem.
    const emptyText = doc => /create\s+your\s+first\s+(invoice|bill)\b/i.test((doc && doc.body && doc.body.textContent) || '');
    const sales = invoiceTable ? parser.parseInvoiceTable(invoiceTable, { dateFormat }) : { invoices: [], creditNotes: [], problems: [] };
    const purchases = billTable ? parser.parseBillTable(billTable, { dateFormat }) : { bills: [], problems: [] };
    if (!invoiceTable && !emptyText(await page('/invoices?view=all'))) result.problems.push('invoices: list not found');
    if (!billTable && !emptyText(await page('/bills?view=all&period=all'))) result.problems.push('bills: list not found');
    const people = parser.parseContacts(active, hidden);
    const bank = bankTable ? parser.parseBankTable(bankTable, { dateFormat }) : { accounts: [], problems: [] };
    result.problems.push(...sales.problems, ...purchases.problems, ...people.problems, ...bank.problems, ...locks.problems, ...periods.problems);
    // Only when every row was understood: otherwise the totals differ for that reason, already reported.
    // When the documents do not add up to FreeAgent's own totals, the open ones whose list row showed no amount (a
    // hire-purchase bill paid in instalments shows just "Open") are opened one by one and their "GBP due: £..." read,
    // then the totals are checked again. Still different: refused.
    const billFooter = (billTable && billTable.footer) || [];
    const correct = async (docs, path) => {
      for (const doc of docs.filter(item => item._owedAssumed)) {
        const id = String(doc.invoiceID).replace(/^bill-/, '');
        const owed = parser.owedOnDetailPage(((await page(path + id)).querySelector('main') || {}).textContent || '');
        if (owed != null && Math.abs(owed) <= Math.abs(doc.total) + 0.005) doc.amountDue = owed;
      }
    };
    if (!sales.problems.length) {
      if (parser.checkInvoiceTotals(sales.invoices, sales.creditNotes, invoiceFooter).length) await correct(sales.invoices, '/invoices/');
      result.problems.push(...parser.checkInvoiceTotals(sales.invoices, sales.creditNotes, invoiceFooter));
    }
    if (!purchases.problems.length) {
      if (parser.checkBillTotals(purchases.bills, billFooter).length) await correct(purchases.bills, '/bills/');
      result.problems.push(...parser.checkBillTotals(purchases.bills, billFooter));
    }
    for (const doc of [...sales.invoices, ...purchases.bills]) delete doc._owedAssumed;
    if (invoiceTable && invoiceTable.truncated) result.truncated.push('invoices');
    if (billTable && billTable.truncated) result.truncated.push('bills');
    Object.assign(result, {
      invoices: sales.invoices, creditNotes: sales.creditNotes, bills: purchases.bills,
      contacts: people.contacts, bankAccounts: bank.accounts, lockDate: locks.lockDate, yearEnd: periods.yearEnd,
    });
    result.ok = true;
  } catch (error) {
    result.ok = false;
    result.error = signedOut ? 'not_signed_in' : wrongHost ? 'wrong_organisation' : 'not_readable';
    result.detail = String((error && error.message) || error).slice(0, 200);
  }
  return result;
})();
