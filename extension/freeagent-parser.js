// Pure parsing for FreeAgent's own web pages, read in the staff member's signed-in browser (practice login).
// No DOM access here, so the same file runs in the extension and under `node --test`. The page script
// (freeagent-read.js) hands it plain "raw tables": each row's cells as text plus the links in each cell, exactly
// as the page has them. Kept apart from parser.js and zoho-parser.js so the Xero and Zoho readers are untouched.
//
// What it gives back is shaped like services/freeagentAdapter.js gives from FreeAgent's API (Xero-shaped
// documents), so the FreeAgent checks run on it unchanged. Anything the lists do not show is left out
// (null), never guessed: a list has no net figure for invoices, so turnover is "not available", as for Zoho.
(function (root) {
  'use strict';

  // ---- hosts and ids ----
  // A practice and each of its clients live on their own <name>.freeagent.com host. FreeAgent's own service hosts
  // (sign-in, API, website) are never a client.
  const SERVICE_HOSTS = new Set(['login', 'api', 'www', 'app', 'support', 'dev', 'sandbox', 'api.sandbox']);
  function isFreeAgentHost(host) {
    const match = String(host || '').toLowerCase().match(/^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.freeagent\.com$/);
    return Boolean(match) && !SERVICE_HOSTS.has(match[1]);
  }
  const isSignInHost = host => String(host || '').toLowerCase() === 'login.freeagent.com';
  // The id in the practice dashboard's "Switch to" link (/practice_dashboard/client_access/<id>).
  const isClientAccessId = value => typeof value === 'string' && /^\d{1,12}$/.test(value);
  const clientAccessUrl = (practiceHost, id) => 'https://' + practiceHost + '/practice_dashboard/client_access/' + id;
  const practiceClientsUrl = (practiceHost, page) => 'https://' + practiceHost + '/practice_dashboard/companies?per_page=100&page=' + page;

  // ---- text helpers ----
  const squash = text => String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  // Each FreeAgent company picks one short date format (Settings > Date Format, read by freeagent-read.js), and every
  // list shows its dates that way. Only these four exist; a date is read strictly in the company's own format, so
  // 03/06/2023 is never guessed one way or the other. Two-digit years are 20yy (FreeAgent started in 2007).
  const DATE_FORMATS = ['dd-mm-yyyy', 'dd mmm yy', 'mm/dd/yyyy', 'yyyy-mm-dd'];
  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const isDateFormat = value => DATE_FORMATS.includes(value);
  function parseDate(text, format = 'dd-mm-yyyy') {
    const value = squash(text);
    let day, month, year, match;
    if (format === 'dd-mm-yyyy' && (match = value.match(/^(\d{2})-(\d{2})-(\d{4})$/))) [, day, month, year] = match;
    else if (format === 'mm/dd/yyyy' && (match = value.match(/^(\d{2})\/(\d{2})\/(\d{4})$/))) [, month, day, year] = match;
    else if (format === 'yyyy-mm-dd' && (match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/))) [, year, month, day] = match;
    else if (format === 'dd mmm yy' && (match = value.match(/^(\d{1,2}) ([A-Za-z]{3}) (\d{2})$/))) {
      const index = MONTHS.indexOf(match[2].toLowerCase());
      if (index < 0) return null;
      day = match[1].padStart(2, '0'); month = String(index + 1).padStart(2, '0'); year = '20' + match[3];
    } else return null;
    const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
    if (date.getUTCFullYear() !== Number(year) || date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day)) return null;
    return `${year}-${month}-${day}`;
  }
  // The format chosen in Settings > Date Format: the selected option of the company's short date format.
  function dateFormatFrom(selectedValue) {
    const value = squash(selectedValue).toLowerCase();
    return isDateFormat(value) ? value : null;
  }
  // A money cell. FreeAgent shows the client's own currency as a plain number ("258.00", "-120.00", "1,154.60"),
  // sometimes with £, and a foreign document as "USD 242.00 Currently equivalent to £186.37 at ...": only the
  // document's own figure is kept. Returns { amount, currency } (currency null for the client's own) or null.
  // A foreign figure also carries FreeAgent's own conversion ("Currently equivalent to £186.37"), kept as inPounds.
  function parseMoney(text) {
    const full = squash(text);
    const value = full.replace(/\s*Currently equivalent.*$/i, '');
    const match = value.match(/^([A-Z]{3}\s+)?(-)?\s*[£€$]?\s*(-)?\s*(\d{1,3}(?:,\d{3})*|\d+)(\.\d{1,2})?$/);
    if (!match) return null;
    const amount = Number((match[2] || match[3] ? '-' : '') + match[4].replace(/,/g, '') + (match[5] || ''));
    if (!Number.isFinite(amount)) return null;
    const result = { amount, currency: match[1] ? match[1].trim() : null };
    if (result.currency) {
      const pounds = full.match(/Currently equivalent to (-)?\s*£\s*(-)?\s*(\d{1,3}(?:,\d{3})*|\d+)(\.\d{1,2})?/i);
      if (pounds) result.inPounds = Number((pounds[1] || pounds[2] ? '-' : '') + pounds[3].replace(/,/g, '') + (pounds[4] || ''));
    }
    return result;
  }
  // Xero's convention, which the checks use: units of the document's currency per £1. From FreeAgent's own converted
  // figure (today's rate, as FreeAgent shows it). None for a document in pounds, or when FreeAgent gave no figure (the
  // checks then leave that document out of money totals rather than count it as pounds).
  function rateFor(money) {
    if (!money.currency || !(Math.abs(money.inPounds) > 0) || !(Math.abs(money.amount) > 0)) return null;
    const rate = Math.abs(money.amount) / Math.abs(money.inPounds);
    return Number.isFinite(rate) && rate > 0 ? Math.round(rate * 1e8) / 1e8 : null;
  }
  const round2 = value => Math.round(value * 100) / 100;

  // The id at the end of a link path such as "/contacts/23241686" or "/invoices/94763612".
  function linkId(cell, kind) {
    const pattern = new RegExp('^/' + kind + '/(\\d{1,15})$');
    for (const link of (cell && cell.links) || []) {
      const match = String(link.path || '').match(pattern);
      if (match) return { id: match[1], text: squash(link.text) };
    }
    return null;
  }

  // Finds each wanted column by its heading, so a reordered table still reads right and a renamed one is noticed.
  function columns(headers, wanted) {
    const names = (headers || []).map(name => squash(name).toLowerCase());
    const found = {};
    const missing = [];
    for (const [key, label] of Object.entries(wanted)) {
      const index = names.indexOf(label.toLowerCase());
      if (index < 0) missing.push(label); else found[key] = index;
    }
    return { found, missing };
  }

  // ---- statuses ----
  // FreeAgent's words (with "– due 3 months ago" and the like after them) to the Xero statuses the checks use,
  // the same mapping as freeagentAdapter.js uses for the API. An unknown word is a problem, never a guess.
  const INVOICE_STATUSES = [
    [/^draft\b/i, 'DRAFT'], [/^scheduled\b/i, 'DRAFT'],
    // "Unpaid – Written-off on 06 Feb 24": the whole invoice written off as a bad debt (API status "Written-off").
    [/^unpaid\b.*written[\s-]*off\b/i, 'VOIDED'],
    // "Part Paid – £71.69 written-off on 21 May": part paid and the rest written off, so nothing is owed (API status
    // "Part written-off"). A "Part Paid" invoice still owing money is not in this list: it is refused, not guessed.
    [/^part[\s-]*paid\b.*written[\s-]*off\b/i, 'AUTHORISED'],
    [/^part(ly)?[\s-]*written[\s-]*off\b/i, 'AUTHORISED'],
    [/^written[\s-]*off\b/i, 'VOIDED'], [/^refunded\b/i, 'VOIDED'], [/^cancell?ed\b/i, 'VOIDED'],
    [/^paid\b/i, 'PAID'], [/^overpaid\b/i, 'PAID'],
    [/^overdue\b/i, 'AUTHORISED'], [/^open\b/i, 'AUTHORISED'], [/^sent\b/i, 'AUTHORISED'], [/^zero value\b/i, 'AUTHORISED'],
  ];
  const CREDIT_NOTE_STATUSES = [
    [/^draft\b/i, 'DRAFT'], [/^scheduled\b/i, 'DRAFT'],
    // "Applied against invoice on – 14-12-2023": used up against an invoice, nothing left to refund.
    [/^applied against invoice\b/i, 'PAID'],
    [/^written[\s-]*off\b/i, 'VOIDED'], [/^refunded\b/i, 'PAID'], [/^paid\b/i, 'PAID'],
    [/^overdue\b/i, 'AUTHORISED'], [/^open\b/i, 'AUTHORISED'], [/^sent\b/i, 'AUTHORISED'], [/^zero value\b/i, 'AUTHORISED'],
  ];
  const BILL_STATUSES = [
    [/^refunded\b/i, 'VOIDED'], [/^paid\b/i, 'PAID'],
    [/^overdue\b/i, 'AUTHORISED'], [/^open\b/i, 'AUTHORISED'], [/^zero value\b/i, 'AUTHORISED'],
  ];
  function statusOf(text, table) {
    const value = squash(text);
    for (const [pattern, status] of table) if (pattern.test(value)) return status;
    return null;
  }
  // Still owed: the whole total while open (the list shows no part payments; see README note in freeagent-read.js),
  // nothing once paid, written off or refunded. A draft is not owed yet but is kept as Xero keeps it.
  // A part-paid document says what is still owed in its status: "Overdue – £900.00 due 23 days ago" on a £5,400.00
  // invoice. The figure is in the document's own currency. No figure there: the whole total is owed.
  function owedInStatus(text) {
    const match = squash(text).match(/^(?:open|overdue|sent)\b\s*[–-]\s*(-)?\s*[^\d\s-]{0,4}\s*(\d{1,3}(?:,\d{3})*|\d+)(\.\d{2})\s+due\b/i);
    return match ? Number((match[1] ? '-' : '') + match[2].replace(/,/g, '') + match[3]) : null;
  }
  // A document's own page ends its payments with what is still owed: "GBP due: £171.98" (a hire-purchase bill paid
  // in instalments shows just "Open" in the list). Returns the amount, or null when the page shows none.
  function owedOnDetailPage(text) {
    const match = squash(text).match(/\b[A-Z]{3} due:\s*(-)?\s*[^\d\s-]{0,4}\s*(-)?\s*(\d{1,3}(?:,\d{3})*|\d+)(\.\d{2})/);
    return match ? Number((match[1] || match[2] ? '-' : '') + match[3].replace(/,/g, '') + match[4]) : null;
  }
  const writtenOffRest = text => /^part[\s-]*paid\b.*written[\s-]*off\b/i.test(squash(text));
  const dueFor = (status, total) => (status === 'AUTHORISED' || status === 'DRAFT' ? total : 0);

  // ---- invoices and credit notes (the one "Invoices" list holds both) ----
  const INVOICE_COLUMNS = { date: 'Date', due: 'Due date', reference: 'Reference', contact: 'Contact and project', total: 'Total value', status: 'Status' };
  function parseInvoiceTable(table, { dateFormat = 'dd-mm-yyyy' } = {}) {
    const problems = [];
    const invoices = [];
    const creditNotes = [];
    const { found, missing } = columns(table && table.headers, INVOICE_COLUMNS);
    if (missing.length) return { invoices, creditNotes, problems: ['invoices: missing column ' + missing.join(', ')] };
    for (const row of (table.rows || [])) {
      const cells = row.cells || [];
      // An invoice links to /invoices/<id>, a credit note (same list) to /credit_notes/<id>.
      const invoiceLink = linkId(cells[found.reference], 'invoices');
      const creditLink = invoiceLink ? null : linkId(cells[found.reference], 'credit_notes');
      const doc = invoiceLink || creditLink;
      if (!doc) { problems.push('invoices: a row has no invoice or credit note link'); continue; }
      const referenceText = squash(cells[found.reference] && cells[found.reference].text);
      const isCredit = Boolean(creditLink);
      const where = (isCredit ? 'credit note ' : 'invoice ') + doc.id;
      if (isCredit !== /^credit note\b/i.test(referenceText)) { problems.push(where + ': link and reference disagree'); continue; }
      const reference = referenceText.replace(/^(invoice|credit note)\s*/i, '') || null;
      const date = parseDate(cells[found.date] && cells[found.date].text, dateFormat);
      const dueText = squash(cells[found.due] && cells[found.due].text);
      const dueDate = dueText ? parseDate(dueText, dateFormat) : null;
      const money = parseMoney(cells[found.total] && cells[found.total].text);
      const statusText = squash(cells[found.status] && cells[found.status].text);
      const status = statusOf(statusText, isCredit ? CREDIT_NOTE_STATUSES : INVOICE_STATUSES);
      const contact = linkId(cells[found.contact], 'contacts');
      if (!date) problems.push(where + ': date');
      if (dueText && !dueDate) problems.push(where + ': due date');
      if (!money) problems.push(where + ': amount_format');
      if (!status) problems.push(where + ': status "' + statusText.slice(0, 40) + '"');
      const owed = owedInStatus(statusText);
      if (owed != null && money && Math.abs(owed) > Math.abs(money.amount) + 0.005) problems.push(where + ': owes more than its total');
      if (!date || !money || !status || (dueText && !dueDate) || (owed != null && Math.abs(owed) > Math.abs(money.amount) + 0.005)) continue;
      const party = contact ? { contactID: contact.id, name: contact.text || null } : { contactID: null, name: null };
      if (isCredit) {
        const total = Math.abs(money.amount);
        creditNotes.push({
          creditNoteID: doc.id, creditNoteNumber: reference, type: 'ACCRECCREDIT', status, contact: party, date,
          total, subTotal: null, remainingCredit: status === 'AUTHORISED' ? total : 0,
          ...(money.currency ? { currencyCode: money.currency, currencyRate: rateFor(money) } : {}),
        });
      } else {
        invoices.push({
          invoiceID: doc.id, invoiceNumber: reference, reference, type: 'ACCREC', status, contact: party, date,
          dueDate: dueDate || date, total: money.amount, subTotal: null, totalTax: null,
          amountDue: writtenOffRest(statusText) ? 0 : owedInStatus(statusText) ?? dueFor(status, money.amount),
          amountPaid: status === 'PAID' ? money.amount : null,
          // Owed in full only because the list showed no figure: the one kind of row a detail page may correct.
          _owedAssumed: status === 'AUTHORISED' && owedInStatus(statusText) == null && !writtenOffRest(statusText),
          currencyCode: money.currency, currencyRate: rateFor(money), lineItems: [],
        });
      }
    }
    return { invoices, creditNotes, problems };
  }

  // ---- bills ----
  const BILL_COLUMNS = { due: 'Due On', date: 'Bill Date', reference: 'Reference', contact: 'Supplier Contact, Details', total: 'Total Value', status: 'Status' };
  function parseBillTable(table, { dateFormat = 'dd-mm-yyyy' } = {}) {
    const problems = [];
    const bills = [];
    const { found, missing } = columns(table && table.headers, BILL_COLUMNS);
    if (missing.length) return { bills, problems: ['bills: missing column ' + missing.join(', ')] };
    for (const row of (table.rows || [])) {
      // The list ends with total lines ("GBP Total Unpaid £..."): not bills.
      if (/(^|\s)(total|sub_total)(\s|$)/.test(String(row.rowClass || ''))) continue;
      const cells = row.cells || [];
      const doc = linkId(cells[found.reference], 'bills');
      if (!doc) { problems.push('bills: a row has no bill link'); continue; }
      const where = 'bill ' + doc.id;
      const date = parseDate(cells[found.date] && cells[found.date].text, dateFormat);
      const dueText = squash(cells[found.due] && cells[found.due].text);
      const dueDate = dueText ? parseDate(dueText, dateFormat) : null;
      const money = parseMoney(cells[found.total] && cells[found.total].text);
      const statusText = squash(cells[found.status] && cells[found.status].text) || squash(String(row.rowClass || '').replace(/_/g, ' '));
      const status = statusOf(statusText, BILL_STATUSES);
      const contact = linkId(cells[found.contact], 'contacts');
      if (!date) problems.push(where + ': date');
      if (dueText && !dueDate) problems.push(where + ': due date');
      if (!money) problems.push(where + ': amount_format');
      if (!status) problems.push(where + ': status "' + statusText.slice(0, 40) + '"');
      if (!date || !money || !status || (dueText && !dueDate)) continue;
      // The supplier cell shows "Inc £0.10 VAT" when the bill has VAT; the net figure follows from it only for a
      // bill in the client's own currency.
      const vat = squash(cells[found.contact] && cells[found.contact].text).match(/\bInc\s+[£€$]?\s*(\d{1,3}(?:,\d{3})*|\d+)(\.\d{1,2})?\s+VAT\b/i);
      const totalTax = vat ? Number(vat[1].replace(/,/g, '') + (vat[2] || '')) : null;
      const reference = squash(cells[found.reference] && cells[found.reference].text) || null;
      bills.push({
        invoiceID: 'bill-' + doc.id, invoiceNumber: reference, reference, type: 'ACCPAY', status,
        contact: contact ? { contactID: contact.id, name: contact.text || null } : { contactID: null, name: null },
        date, dueDate: dueDate || date, total: money.amount,
        subTotal: totalTax != null && !money.currency ? round2(money.amount - totalTax) : null,
        totalTax: money.currency ? null : (totalTax != null ? totalTax : null),
        amountDue: owedInStatus(statusText) ?? dueFor(status, money.amount), currencyCode: money.currency, currencyRate: rateFor(money),
        _owedAssumed: status === 'AUTHORISED' && owedInStatus(statusText) == null,
        hasAttachments: Boolean(row.attach), lineItems: [],
      });
    }
    return { bills, problems };
  }

  // ---- contacts ----
  // The Contacts page is a set of cards, not a table: the page script gives each card's contact link. The
  // "active" and "hidden" lists are read separately, which is how a hidden contact is known.
  function parseContacts(active, hidden) {
    const problems = [];
    const byId = new Map();
    const add = (list, status) => {
      for (const item of list || []) {
        const id = String(item && item.id || '');
        const name = squash(item && item.name);
        if (!/^\d{1,15}$/.test(id) || !name) { problems.push('contacts: a card without a contact link or name'); continue; }
        if (!byId.has(id)) byId.set(id, { contactID: id, name: name.slice(0, 255), emailAddress: null, contactStatus: status });
      }
    };
    add(active, 'ACTIVE');
    add(hidden, 'ARCHIVED');
    return { contacts: [...byId.values()], problems };
  }

  // ---- bank accounts (Banking > Bank Accounts) ----
  const BANK_COLUMNS = { account: 'Account details', approval: 'For approval', unexplained: 'Unexplained', balance: 'Account balance' };
  function parseBankTable(table, { dateFormat = 'dd-mm-yyyy' } = {}) {
    const problems = [];
    const accounts = [];
    const { found, missing } = columns(table && table.headers, BANK_COLUMNS);
    if (missing.length) return { accounts, problems: ['bank accounts: missing column ' + missing.join(', ')] };
    const count = cell => { const match = squash(cell && cell.text).match(/^(\d{1,7})\b/); return match ? Number(match[1]) : 0; };
    for (const row of (table.rows || [])) {
      const cells = row.cells || [];
      const link = linkId(cells[found.account], 'bank_accounts');
      const name = (link && link.text) || squash(cells[found.account] && cells[found.account].text).split(/\s{2,}|\s(?=Primary bank account)/)[0];
      const balanceText = squash(cells[found.balance] && cells[found.balance].text);
      const balanceMatch = balanceText.match(/^(.*?)\s*Balance on\s+(.+)$/i);
      const money = parseMoney(balanceMatch ? balanceMatch[1] : balanceText);
      if (!name) { problems.push('bank accounts: a row without an account name'); continue; }
      if (!money) { problems.push('bank account ' + name.slice(0, 40) + ': balance'); continue; }
      if (balanceMatch && !parseDate(balanceMatch[2], dateFormat)) { problems.push('bank account ' + name.slice(0, 40) + ': balance date'); continue; }
      accounts.push({
        accountId: link ? link.id : null, accountName: name.slice(0, 255),
        forApproval: count(cells[found.approval]), unexplained: count(cells[found.unexplained]),
        balance: money.amount, currency: money.currency, balanceDate: balanceMatch ? parseDate(balanceMatch[2], dateFormat) : null,
      });
    }
    return { accounts, problems };
  }

  // ---- the practice dashboard's client list ----
  const PRACTICE_COLUMNS = { name: 'Name', relationship: 'Client relationship', status: 'Status' };
  function parsePracticeClients(table) {
    const problems = [];
    const clients = [];
    const { found, missing } = columns(table && table.headers, PRACTICE_COLUMNS);
    if (missing.length) return { clients, problems: ['clients: missing column ' + missing.join(', ')] };
    for (const row of (table.rows || [])) {
      const cells = row.cells || [];
      const company = linkId(cells[found.name], 'practice_dashboard/companies');
      const name = squash(cells[found.name] && cells[found.name].text);
      if (!company || !name) { problems.push('clients: a row without a client link'); continue; }
      // Only a client with a "Switch to" link can be opened; a closed one has none.
      const access = (row.cells || []).map(cell => linkId(cell, 'practice_dashboard/client_access')).find(Boolean);
      clients.push({
        id: company.id, name: name.slice(0, 255),
        status: squash(cells[found.status] && cells[found.status].text) || null,
        relationship: squash(cells[found.relationship] && cells[found.relationship].text) || null,
        canOpen: Boolean(access && access.id === company.id),
      });
    }
    return { clients, problems };
  }

  // "Hi, Hasrat. You are currently viewing the My Test Client account" -> "My Test Client".
  function viewingName(bannerText) {
    const match = squash(bannerText).match(/currently viewing the (.+?) account\b/i);
    return match ? match[1] : null;
  }
  // Two names are the same client when they match ignoring case, spaces and punctuation.
  const sameName = (a, b) => {
    const norm = value => squash(value).toLowerCase().replace(/[^a-z0-9]+/g, '');
    return Boolean(norm(a)) && norm(a) === norm(b);
  };

  // ---- FreeAgent's own totals, to prove nothing owed was missed ----
  // The lists show each document's total, not part payments. FreeAgent's footers do show what is still owed, per
  // currency: "GBP Total £35,862.67 Outstanding £35,862.67" under the open invoices (credit notes included, drafts not)
  // and "GBP Total Unpaid £1,154,354.60" under the bills (the whole list's total, on every page). When the documents
  // read do not add up to those, something owed is not what the list says (a part payment): the read is refused.
  const BASE = 'GBP';
  const EQUIVALENT = /Currently equivalent to\s*£\s*[\d,.]+\s*at\s*1\s*[A-Z]{3}\s*=\s*[\d.]+\s*[A-Z]{3}/gi;
  function footerAmount(text) {
    const value = squash(text).replace(EQUIVALENT, ' ');
    const match = value.match(/(-)?\s*\(?\s*[^\d\s-]{0,4}\s*(-)?\s*(\d{1,3}(?:,\d{3})*|\d+)(\.\d{2})/);
    if (!match) return null;
    return Number((match[1] || match[2] || /\(/.test(value) ? '-' : '') + match[3].replace(/,/g, '') + match[4]);
  }
  // Lines of the open-invoice footer -> Map(currency -> outstanding). "Grand Total" (all currencies in pounds) is skipped.
  // A company with only one currency shows the lines without a code ("Total £3,285.00 Outstanding £3,285.00",
  // "Total Unpaid £1,967.00"): that is the company's own currency, used only when no line names a currency.
  function invoiceFooterTotals(lines) {
    const totals = new Map();
    let plain = null;
    for (const raw of lines || []) {
      const line = squash(raw).replace(EQUIVALENT, ' ');
      if (/grand/i.test(line)) continue;
      const match = line.match(/^(?:([A-Z]{3}) )?Total\b(.*?)\bOutstanding\b(.*)$/);
      if (!match) continue;
      const amount = footerAmount(match[3]);
      if (amount == null) continue;
      if (match[1]) totals.set(match[1], amount); else plain = amount;
    }
    if (!totals.size && plain != null) totals.set(BASE, plain);
    return totals;
  }
  // Lines of the bill footer -> Map(currency -> unpaid). The last line ("Total Unpaid £..." in pounds) has no code.
  function billFooterTotals(lines) {
    const totals = new Map();
    let plain = null;
    for (const raw of lines || []) {
      const line = squash(raw).replace(EQUIVALENT, ' ');
      const match = line.match(/^(?:([A-Z]{3}) )?Total Unpaid\b(.*)$/);
      if (!match) continue;
      const amount = footerAmount(match[2]);
      if (amount == null) continue;
      if (match[1]) totals.set(match[1], amount); else plain = amount;
    }
    if (!totals.size && plain != null) totals.set(BASE, plain);
    return totals;
  }
  function compareTotals(kind, read, shown) {
    const problems = [];
    for (const code of new Set([...read.keys(), ...shown.keys()])) {
      const mine = Math.round((read.get(code) || 0) * 100) / 100;
      const theirs = Math.round((shown.get(code) || 0) * 100) / 100;
      if (Math.abs(mine - theirs) > 0.01) {
        problems.push(kind + ': FreeAgent shows ' + code + ' ' + theirs.toFixed(2) + ' still owed, the list adds up to ' + mine.toFixed(2) + ' (part payments?)');
      }
    }
    return problems;
  }
  function checkInvoiceTotals(invoices, creditNotes, footerLines) {
    const read = new Map();
    const add = (code, amount) => read.set(code || BASE, (read.get(code || BASE) || 0) + amount);
    for (const doc of invoices) if (doc.status === 'AUTHORISED') add(doc.currencyCode, doc.amountDue);
    for (const note of creditNotes) if (note.status === 'AUTHORISED') add(note.currencyCode, -note.remainingCredit);
    return compareTotals('invoices', read, invoiceFooterTotals(footerLines));
  }
  function checkBillTotals(bills, footerLines) {
    const read = new Map();
    for (const doc of bills) if (doc.status === 'AUTHORISED') read.set(doc.currencyCode || BASE, (read.get(doc.currencyCode || BASE) || 0) + doc.amountDue);
    return compareTotals('bills', read, billFooterTotals(footerLines));
  }

  // ---- lock date and year end (Settings > Account Locking, Settings > Accounting Dates > Accounting Periods) ----
  // Account Locking lists every active lock ("End Of Year 2022/23 | 29 Jan 23"): the lock date is the latest
  // "Locked to". No table means no lock.
  function parseLocks(table, { dateFormat = 'dd-mm-yyyy' } = {}) {
    if (!table) return { lockDate: null, problems: [] };
    const { found, missing } = columns(table.headers, { to: 'Locked to' });
    if (missing.length) return { lockDate: null, problems: ['account locks: missing column Locked to'] };
    const problems = [];
    let latest = null;
    for (const row of table.rows || []) {
      const text = squash(row.cells[found.to] && row.cells[found.to].text);
      const date = parseDate(text, dateFormat);
      if (!date) { problems.push('account locks: date "' + text.slice(0, 20) + '"'); continue; }
      if (!latest || date > latest) latest = date;
    }
    return { lockDate: latest, problems };
  }
  // The latest accounting period ("12 months to 29 Jan 23, then every 12 months") gives the year end's day and month.
  function parseYearEnd(table, { dateFormat = 'dd-mm-yyyy' } = {}) {
    if (!table) return { yearEnd: null, problems: ['accounting periods: table not found'] };
    const { found, missing } = columns(table.headers, { end: 'Accounting period end' });
    if (missing.length) return { yearEnd: null, problems: ['accounting periods: missing column Accounting period end'] };
    const rows = table.rows || [];
    const last = rows[rows.length - 1];
    const text = squash(last && last.cells[found.end] && last.cells[found.end].text);
    const match = text.match(/\bto\s+(.+?)(?:,|$)/i);
    const date = match ? parseDate(match[1], dateFormat) : null;
    if (!date) return { yearEnd: null, problems: ['accounting periods: year end "' + text.slice(0, 40) + '"'] };
    return { yearEnd: { day: Number(date.slice(8, 10)), month: Number(date.slice(5, 7)) }, problems: [] };
  }

  // ---- the daily run ----
  // The next time the daily FreeAgent read is due, in the computer's own time: today at hour:minute if that is still
  // ahead, else tomorrow. (A run missed while Chrome was closed is caught up separately, once a day.)
  function nextDailyRun(now, hour = 8, minute = 0) {
    const at = new Date(now);
    at.setHours(hour, minute, 0, 0);
    if (at.getTime() <= now) at.setDate(at.getDate() + 1);
    return at.getTime();
  }
  // The computer's own date ("2026-12-07"), so a run counts once per day whatever time it happened.
  function localDay(now) {
    const d = new Date(now);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  // Due when today's run has not happened and it is past the hour.
  const dailyRunDue = (now, lastDay, hour = 8) => localDay(now) !== lastDay && new Date(now).getHours() >= hour;

  // ---- from the page ----
  // A table element as plain data: its headings (the last heading row: the practice dashboard puts a bulk-action
  // row above the real one), and for each body row its class, whether it shows a paperclip, and each cell's text
  // with the links in it (path only, never the query, which can hold a sign-in token). Uses only the element it is
  // given, so this file still loads without a page.
  function rawTable(table) {
    if (!table) return null;
    const headRows = table.querySelectorAll('thead tr');
    const headRow = headRows.length ? headRows[headRows.length - 1] : table.querySelector('tr');
    const headers = headRow ? [...headRow.children].map(cell => squash(cell.textContent)) : [];
    const rows = [...table.querySelectorAll('tbody tr')].map(tr => ({
      rowClass: tr.className || '',
      attach: Boolean(tr.querySelector('.fe-IconV2--basePaperclip, [data-icon="paperclip"]')),
      cells: [...tr.children].map(td => ({
        text: squash(td.textContent),
        links: [...td.querySelectorAll('a[href]')].map(a => ({ path: (a.getAttribute('href') || '').split(/[?#]/)[0], text: squash(a.textContent) })),
      })),
    }));
    return { headers, rows };
  }
  // The table whose headings include the given one (a page can hold more than one table).
  function findTable(doc, heading) {
    for (const table of doc.querySelectorAll('table')) {
      const raw = rawTable(table);
      if (raw.headers.some(name => name.toLowerCase() === heading.toLowerCase())) return table;
    }
    return null;
  }

  const api = {
    isFreeAgentHost, isSignInHost, isClientAccessId, clientAccessUrl, practiceClientsUrl,
    parseDate, parseMoney, isDateFormat, dateFormatFrom, DATE_FORMATS, parseInvoiceTable, parseBillTable, parseContacts, parseBankTable, parsePracticeClients,
    viewingName, sameName, rawTable, findTable, owedInStatus, owedOnDetailPage,
    nextDailyRun, localDay, dailyRunDue,
    invoiceFooterTotals, billFooterTotals, checkInvoiceTotals, checkBillTotals, parseLocks, parseYearEnd,
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AkrioFreeAgentParser = api;
})(typeof self !== 'undefined' ? self : this);
