// FreeAgent read through the practice login (extension/freeagent-parser.js, services/freeagentScreenReading.js,
// routes/freeagentScreen.js). The tables below copy the layout of FreeAgent's own pages as seen on 7 Dec 2026 (same
// headings, same cell text, same links); every name, reference and figure is made up.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const parser = require('../extension/freeagent-parser');
const { validateFreeAgentReading, validateClientsToAdd } = require('../src/services/freeagentScreenReading');
const { createFreeAgentScreenRouter, clientIdOf } = require('../src/routes/freeagentScreen');

const cell = (text, links = []) => ({ text, links });
const link = (path, text) => ({ path, text });
const row = (cells, extra = {}) => ({ rowClass: 'fe-DataTable-row', attach: false, cells, ...extra });

const INVOICES = {
  headers: ['Select rows', 'Date', 'Due date', 'Reference', 'Contact and project', 'Total value', 'Status', 'Actions'],
  rows: [
    row([cell('Select row 101'), cell('19-09-2026'), cell('19-09-2026'), cell('Invoice 3528', [link('/invoices/101', 'Invoice 3528')]),
      cell('Made Up One Ltd', [link('/contacts/201', 'Made Up One Ltd')]), cell('258.00'), cell('Overdue – due 3 months ago'), cell('Actions')]),
    row([cell('Select row 102'), cell('13-10-2025'), cell('13-10-2025'), cell('Invoice 157', [link('/invoices/102', 'Invoice 157')]),
      cell('Made Up Two Ltd', [link('/contacts/202', 'Made Up Two Ltd')]), cell('5,100.00'), cell('Draft'), cell('Actions')]),
    row([cell('Select row 103'), cell('18-01-2024'), cell('17-02-2024'), cell('Invoice INV111', [link('/invoices/103', 'Invoice INV111')]),
      cell('Made Up Three Ltd', [link('/contacts/203', 'Made Up Three Ltd')]), cell('1,548.00'), cell('Paid on – 19-01-2024'), cell('Actions')]),
    row([cell('Select row 104'), cell('23-12-2025'), cell('23-12-2025'), cell('Credit Note Q12/ 2', [link('/credit_notes/104', 'Credit Note Q12/ 2')]),
      cell('Made Up Four Ltd', [link('/contacts/204', 'Made Up Four Ltd')]), cell('-120.00'), cell('Overdue – due 12 months ago'), cell('Actions')]),
    row([cell('Select row 105'), cell('19-09-2024'), cell('19-10-2024'), cell('Invoice R-2024-9-19', [link('/invoices/105', 'Invoice R-2024-9-19')]),
      cell('Made Up Five Ltd', [link('/contacts/205', 'Made Up Five Ltd')]),
      cell('USD 242.00 Currently equivalent to £186.37at 1 USD = 0.77011 GBP Currently equivalent to £186.37at 1 USD = 0.77011 GBP'),
      cell('Overdue – due about 2 years ago'), cell('Actions')]),
  ],
};
const BILLS = {
  headers: ['', 'Due On', 'Bill Date', 'Reference', 'Supplier Contact, Details', 'Total Value', 'Status', '', '', ''],
  rows: [
    { rowClass: 'overdue', attach: true, cells: [cell('Bill attachment'), cell('29-09-2026'), cell('18-09-2026'), cell('4841', [link('/bills/301', '4841')]),
      cell('Made Up Supplier Inc £0.17 VAT Akrio Document ID: X', [link('/contacts/401', 'Made Up Supplier')]),
      cell('EUR 4.20 Currently equivalent to £3.50at 1 EUR = 0.83339 GBP'), cell('Overdue - due 2 months ago'), cell('Actions'), cell('Actions'), cell('')] },
    { rowClass: 'overdue', attach: false, cells: [cell(''), cell('05-02-2024'), cell('22-01-2024'), cell('IT007', [link('/bills/302', 'IT007')]),
      cell('Other Supplier Inc £33.16 VAT', [link('/contacts/402', 'Other Supplier')]), cell('199.00'), cell('Overdue - due almost 3 years ago'), cell('Actions'), cell('Actions'), cell('')] },
    { rowClass: 'zero_value', attach: false, cells: [cell(''), cell('05-02-2024'), cell('22-01-2024'), cell('SC010', [link('/bills/303', 'SC010')]),
      cell('Third Supplier', [link('/contacts/403', 'Third Supplier')]), cell('0.00'), cell('Zero Value'), cell('Actions'), cell('Actions'), cell('')] },
    { rowClass: 'total sub_total paged', attach: false, cells: [cell(''), cell(''), cell('GBP Total Unpaid £1,154,354.60'), cell('')] },
  ],
};
const BANK = {
  headers: ['Account details', 'Bank feed', 'For approval', 'Unexplained', 'Account balance'],
  rows: [
    row([cell('Business Current Account Primary bank account 12345678 200101', [link('/bank_accounts/501', 'Business Current Account')]), cell(''),
      cell('24 Approve transactionsfor Business Current Account'), cell('24 Explain transactionsfor Business Current Account'), cell('£71,230.99 Balance on 23-01-2024')]),
    row([cell('Business Savings Account 23456789 402370', [link('/bank_accounts/502', 'Business Savings Account')]), cell(''), cell(''), cell(''), cell('-£19,819.00 Balance on 23-01-2024')]),
  ],
};
const PRACTICE = {
  headers: ['', 'Name', 'Account manager', 'Account owner', 'Client relationship', 'Free NWG licence', 'Status', 'Bank balance', 'Alerts', 'Owner access', ''],
  rows: [
    row([cell(''), cell('Made Up One Ltd', [link('/practice_dashboard/companies/175741', 'Made Up One Ltd')]), cell('A Manager'), cell('Owner x@example.test'),
      cell('Linked client'), cell('Yes'), cell('Active'), cell('-£22,104.35', [link('/practice_dashboard/client_access/175741', '-£22,104.35')]), cell('0'), cell('Level 8'),
      cell('Switch to →', [link('/practice_dashboard/client_access/175741', 'Switch to →')])]),
    row([cell(''), cell('Closed Made Up Ltd', [link('/practice_dashboard/companies/175742', 'Closed Made Up Ltd')]), cell(''), cell(''),
      cell('Linked client'), cell('No'), cell('Closed'), cell(''), cell('0'), cell('Level 8'), cell('')]),
  ],
};

test('invoice list: invoices and credit notes, statuses, foreign currency, nothing guessed', () => {
  const { invoices, creditNotes, problems } = parser.parseInvoiceTable(INVOICES);
  assert.deepEqual(problems, []);
  assert.equal(invoices.length, 4);
  assert.equal(creditNotes.length, 1);
  const [overdue, draft, paid, foreign] = invoices;
  assert.deepEqual(
    { id: overdue.invoiceID, ref: overdue.reference, status: overdue.status, date: overdue.date, due: overdue.dueDate, total: overdue.total, owed: overdue.amountDue, contact: overdue.contact },
    { id: '101', ref: '3528', status: 'AUTHORISED', date: '2026-09-19', due: '2026-09-19', total: 258, owed: 258, contact: { contactID: '201', name: 'Made Up One Ltd' } });
  assert.equal(draft.status, 'DRAFT');
  assert.equal(draft.total, 5100);
  assert.equal(paid.status, 'PAID');
  assert.equal(paid.amountDue, 0);
  assert.deepEqual([foreign.currencyCode, foreign.total], ['USD', 242]);
  // FreeAgent's own conversion ("Currently equivalent to £186.37"), as units of USD per £1 (Xero's convention).
  assert.equal(foreign.currencyRate, Math.round((242 / 186.37) * 1e8) / 1e8);
  assert.equal(overdue.currencyRate, null, 'a document in pounds has no rate');
  assert.equal(overdue.subTotal, null, 'the list has no net figure: turnover must be "not available", never a guess');
  assert.deepEqual(creditNotes[0], {
    creditNoteID: '104', creditNoteNumber: 'Q12/ 2', type: 'ACCRECCREDIT', status: 'AUTHORISED', contact: { contactID: '204', name: 'Made Up Four Ltd' },
    date: '2025-12-23', total: 120, subTotal: null, remainingCredit: 120,
  });
});

test('invoice list: an unknown status, a bad date or a renamed column is a problem, never a guess', () => {
  const odd = JSON.parse(JSON.stringify(INVOICES));
  odd.rows[0].cells[6].text = 'Disputed';
  odd.rows[1].cells[1].text = '31-02-2026';
  const result = parser.parseInvoiceTable(odd);
  assert.deepEqual(result.problems, ['invoice 101: status "Disputed"', 'invoice 102: date']);
  assert.equal(result.invoices.length, 2);
  const mixed = JSON.parse(JSON.stringify(INVOICES));
  mixed.rows[0].cells[3].links[0].path = '/credit_notes/101';
  assert.deepEqual(parser.parseInvoiceTable(mixed).problems, ['credit note 101: link and reference disagree']);
  const renamed = { ...INVOICES, headers: INVOICES.headers.map(h => (h === 'Total value' ? 'Amount' : h)) };
  assert.deepEqual(parser.parseInvoiceTable(renamed).problems, ['invoices: missing column Total value']);
});

test('bill list: attachments, VAT from the supplier cell, zero value, total lines skipped', () => {
  const { bills, problems } = parser.parseBillTable(BILLS);
  assert.deepEqual(problems, []);
  assert.deepEqual(bills.map(b => [b.invoiceID, b.status, b.total, b.hasAttachments, b.currencyCode]), [
    ['bill-301', 'AUTHORISED', 4.2, true, 'EUR'], ['bill-302', 'AUTHORISED', 199, false, null], ['bill-303', 'AUTHORISED', 0, false, null],
  ]);
  assert.deepEqual([bills[1].totalTax, bills[1].subTotal], [33.16, 165.84]);
  assert.equal(bills[0].currencyRate, 1.2, 'EUR 4.20 shown as £3.50');
  const noFigure = JSON.parse(JSON.stringify(BILLS));
  noFigure.rows[0].cells[5].text = 'EUR 4.20';
  assert.equal(parser.parseBillTable(noFigure).bills[0].currencyRate, null, 'no converted figure: no rate, never 1:1');
  assert.deepEqual([bills[0].totalTax, bills[0].subTotal], [null, null], 'a foreign bill\'s VAT is in pounds: no net figure is made up from it');
  assert.equal(bills[1].date, '2024-01-22');
  assert.equal(bills[1].dueDate, '2024-02-05');
  assert.equal(bills[1].contact.name, 'Other Supplier');
});

test('a client using "dd mmm yy" dates: invoice, bill and bank dates read in that format', () => {
  const inv = JSON.parse(JSON.stringify(INVOICES));
  inv.rows = [inv.rows[0]];
  inv.rows[0].cells[1].text = '06 Mar 23'; inv.rows[0].cells[2].text = '05 Apr 23';
  const sales = parser.parseInvoiceTable(inv, { dateFormat: 'dd mmm yy' });
  assert.deepEqual(sales.problems, []);
  assert.deepEqual([sales.invoices[0].date, sales.invoices[0].dueDate], ['2023-03-06', '2023-04-05']);
  assert.ok(parser.parseInvoiceTable(inv).problems.length, 'read as dd-mm-yyyy it is refused, not guessed');
  const bank = JSON.parse(JSON.stringify(BANK));
  bank.rows[0].cells[4].text = '£203.68 Balance on 28 May 26';
  const read = parser.parseBankTable(bank, { dateFormat: 'dd mmm yy' });
  assert.equal(read.accounts[0].balanceDate, '2026-05-28');
  assert.deepEqual(parser.parseBankTable(bank).problems, ['bank account Business Current Account: balance date']);
});

test('bank accounts: counts, balance and its date', () => {
  const { accounts, problems } = parser.parseBankTable(BANK);
  assert.deepEqual(problems, []);
  assert.deepEqual(accounts, [
    { accountId: '501', accountName: 'Business Current Account', forApproval: 24, unexplained: 24, balance: 71230.99, currency: null, balanceDate: '2024-01-23' },
    { accountId: '502', accountName: 'Business Savings Account', forApproval: 0, unexplained: 0, balance: -19819, currency: null, balanceDate: '2024-01-23' },
  ]);
});

test('practice dashboard: clients, and a closed client cannot be opened', () => {
  const { clients, problems } = parser.parsePracticeClients(PRACTICE);
  assert.deepEqual(problems, []);
  assert.deepEqual(clients, [
    { id: '175741', name: 'Made Up One Ltd', status: 'Active', relationship: 'Linked client', canOpen: true },
    { id: '175742', name: 'Closed Made Up Ltd', status: 'Closed', relationship: 'Linked client', canOpen: false },
  ]);
});

test('contacts: hidden ones are archived, and a contact on both lists counts once (active)', () => {
  const { contacts, problems } = parser.parseContacts([{ id: '201', name: 'Made Up One Ltd' }, { id: '202', name: 'Made Up Two Ltd' }],
    [{ id: '209', name: 'Old Made Up Ltd' }, { id: '202', name: 'Made Up Two Ltd' }, { id: 'x', name: 'Bad' }]);
  assert.deepEqual(contacts.map(c => [c.contactID, c.contactStatus]), [['201', 'ACTIVE'], ['202', 'ACTIVE'], ['209', 'ARCHIVED']]);
  assert.equal(problems.length, 1);
});

test('hosts, money, dates and the banner', () => {
  assert.equal(parser.isFreeAgentHost('madeuppractice.freeagent.com'), true);
  for (const host of ['login.freeagent.com', 'api.freeagent.com', 'evil.com', 'x.freeagent.com.evil.com', 'freeagent.com']) assert.equal(parser.isFreeAgentHost(host), false, host);
  assert.deepEqual(parser.parseMoney('-£5,242.00'), { amount: -5242, currency: null });
  assert.deepEqual(parser.parseMoney('1,154.60'), { amount: 1154.6, currency: null });
  assert.equal(parser.parseMoney('about £5'), null);
  assert.equal(parser.parseDate('2026-09-19'), null, 'only the company\'s own format');
  // The four formats FreeAgent offers (Settings > Date Format), each read strictly in its own way.
  assert.equal(parser.parseDate('06 Mar 23', 'dd mmm yy'), '2023-03-06');
  assert.equal(parser.parseDate('28 May 26', 'dd mmm yy'), '2026-05-28');
  assert.equal(parser.parseDate('03/06/2023', 'mm/dd/yyyy'), '2023-03-06');
  assert.equal(parser.parseDate('2023-03-06', 'yyyy-mm-dd'), '2023-03-06');
  assert.equal(parser.parseDate('03/06/2023', 'dd-mm-yyyy'), null, 'never read in another format');
  assert.equal(parser.parseDate('31 Feb 23', 'dd mmm yy'), null);
  assert.equal(parser.parseDate('06 Foo 23', 'dd mmm yy'), null);
  assert.equal(parser.dateFormatFrom('dd mmm yy'), 'dd mmm yy');
  assert.equal(parser.dateFormatFrom('dd.mm.yyyy'), null);
  assert.equal(parser.viewingName('Hi, Pat. You are currently viewing the Made Up One Ltd account Return to your dashboard'), 'Made Up One Ltd');
  assert.equal(parser.sameName('MADE UP ONE LTD.', 'Made Up One Ltd'), true);
  assert.equal(parser.sameName('Made Up One Ltd', 'Made Up Two Ltd'), false);
});

test('written-off invoices: whole (voided) and the rest of a part-paid one (nothing owed); a plain "Part Paid" is refused', () => {
  const table = JSON.parse(JSON.stringify(INVOICES));
  table.rows = [table.rows[0], table.rows[1], table.rows[2]];
  table.rows[0].cells[6].text = 'Part Paid – £71.69 written-off on 21 May 26';
  table.rows[1].cells[6].text = 'Unpaid – Written-off on 06 Feb 24';
  table.rows[2].cells[6].text = 'Part Paid – £10.00 due';
  const { invoices, problems } = parser.parseInvoiceTable(table);
  assert.deepEqual(invoices.map(i => [i.invoiceID, i.status, i.amountDue]), [['101', 'AUTHORISED', 0], ['102', 'VOIDED', 0]]);
  assert.deepEqual(problems, ['invoice 103: status "Part Paid – £10.00 due"']);
});

test('FreeAgent\'s own totals: what the list adds up to must be what FreeAgent says is still owed', () => {
  const { invoices, creditNotes } = parser.parseInvoiceTable(INVOICES);
  // Owed: 258 (GBP) - 120 credit note = 138; USD 242.
  const footer = ['GBP Grand Total £324.37 Outstanding £324.37', 'GBP Total £138.00 Outstanding £138.00',
    'USD Total $242.00 Currently equivalent to £186.37at 1 USD = 0.77011 GBP Outstanding $242.00 Currently equivalent to £186.37at 1 USD = 0.77011 GBP',
    '(Totals exclude invoices in draft)'];
  assert.deepEqual([...parser.invoiceFooterTotals(footer)], [['GBP', 138], ['USD', 242]]);
  assert.deepEqual(parser.checkInvoiceTotals(invoices, creditNotes, footer), []);
  // A part payment: FreeAgent says less is owed than the list's totals.
  const partPaid = footer.map(line => line.replace('Outstanding £138.00', 'Outstanding £100.00'));
  assert.deepEqual(parser.checkInvoiceTotals(invoices, creditNotes, partPaid),
    ['invoices: FreeAgent shows GBP 100.00 still owed, the list adds up to 138.00 (part payments?)']);
  // No open invoices: no footer, and nothing may be owed.
  assert.equal(parser.checkInvoiceTotals(invoices, creditNotes, []).length, 2);
  const { bills } = parser.parseBillTable(BILLS);
  const billFooter = ['GBP Total Unpaid £199.00', 'EUR Total Unpaid €4.20 Currently equivalent to £3.50at 1 EUR = 0.83339 GBP', 'Total Unpaid £202.50'];
  assert.deepEqual([...parser.billFooterTotals(billFooter)], [['GBP', 199], ['EUR', 4.2]]);
  assert.deepEqual(parser.checkBillTotals(bills, billFooter), []);
  assert.equal(parser.checkBillTotals(bills, ['GBP Total Unpaid £150.00', 'EUR Total Unpaid €4.20']).length, 1);
  assert.deepEqual([...parser.billFooterTotals(['ZAR Total Unpaid R45,000.00', 'PLN Total Unpaid 47.00 zl', 'NGN Total Unpaid N 425.00'])],
    [['ZAR', 45000], ['PLN', 47], ['NGN', 425]]);
});

test('lock date (latest "Locked to") and year end (latest accounting period)', () => {
  const locks = { headers: ['Locked by', 'Locked to'], rows: [row([cell('End Of Year 2021/22'), cell('29 Jan 22')]), row([cell('End Of Year 2022/23'), cell('29 Jan 23')])] };
  assert.deepEqual(parser.parseLocks(locks, { dateFormat: 'dd mmm yy' }), { lockDate: '2023-01-29', problems: [] });
  assert.deepEqual(parser.parseLocks(null), { lockDate: null, problems: [] }, 'no table: no lock');
  assert.equal(parser.parseLocks(locks).problems.length, 2, 'read in the wrong format it is refused');
  const periods = { headers: ['Accounting period start', 'Accounting period end', 'Actions'],
    rows: [row([cell('30 Jan 22'), cell('12 months to 29 Jan 23, then every 12 months'), cell('Accounting period is locked')])] };
  assert.deepEqual(parser.parseYearEnd(periods, { dateFormat: 'dd mmm yy' }), { yearEnd: { day: 29, month: 1 }, problems: [] });
  const demo = { headers: periods.headers, rows: [row([cell('13-03-2022'), cell('12 months to 12-03-2023, then every 12 months'), cell('')])] };
  assert.deepEqual(parser.parseYearEnd(demo).yearEnd, { day: 12, month: 3 });
  assert.equal(parser.parseYearEnd(null).problems.length, 1);
});

test('part payments: the amount still owed is taken from the status, and adds up to FreeAgent\'s "Outstanding"', () => {
  // Seen 7 Dec 2026 (made-up names): three open invoices, one part paid, footer "Total £19,989.68 Outstanding £15,489.68".
  const table = JSON.parse(JSON.stringify(INVOICES));
  table.rows = [table.rows[0], table.rows[1], table.rows[2]];
  table.rows[0].cells[5].text = '8,784.68'; table.rows[0].cells[6].text = 'Open – due in 9 days';
  table.rows[1].cells[5].text = '5,805.00'; table.rows[1].cells[6].text = 'Open – due today';
  table.rows[2].cells[5].text = '5,400.00'; table.rows[2].cells[6].text = 'Overdue – £900.00 due 23 days ago';
  const { invoices, creditNotes, problems } = parser.parseInvoiceTable(table);
  assert.deepEqual(problems, []);
  assert.deepEqual(invoices.map(i => [i.total, i.amountDue]), [[8784.68, 8784.68], [5805, 5805], [5400, 900]]);
  assert.deepEqual(parser.checkInvoiceTotals(invoices, creditNotes, ['GBP Total £19,989.68 Outstanding £15,489.68', '(Totals exclude invoices in draft)']), []);
  table.rows[2].cells[6].text = 'Overdue – £9,000.00 due 23 days ago';
  assert.deepEqual(parser.parseInvoiceTable(table).problems, ['invoice 103: owes more than its total']);
  const bills = JSON.parse(JSON.stringify(BILLS));
  bills.rows[1].cells[6].text = 'Overdue - £50.00 due almost 3 years ago';
  assert.equal(parser.parseBillTable(bills).bills[1].amountDue, 50);
});

test('a single-currency company\'s footers have no currency code; credit notes applied against an invoice owe nothing', () => {
  assert.deepEqual([...parser.billFooterTotals(['Total Unpaid £1,967.00'])], [['GBP', 1967]]);
  assert.deepEqual([...parser.invoiceFooterTotals(['Total £3,285.00 Outstanding £3,285.00'])], [['GBP', 3285]]);
  assert.deepEqual([...parser.billFooterTotals(['GBP Total Unpaid £10.00', 'EUR Total Unpaid €1.00', 'Total Unpaid £10.84'])], [['GBP', 10], ['EUR', 1]],
    'with several currencies the plain line is the grand total in pounds, not used');
  const table = JSON.parse(JSON.stringify(INVOICES));
  table.rows[3].cells[6].text = 'Applied against invoice on – 14-12-2023';
  const note = parser.parseInvoiceTable(table).creditNotes[0];
  assert.deepEqual([note.status, note.remainingCredit], ['PAID', 0]);
});

test('a hire-purchase bill shown only as "Open": its page\'s "GBP due" is what is owed', () => {
  assert.equal(parser.owedOnDetailPage('GBP total: £1,146.65 Payment: 15 Feb 25 £114.67 Payment: 16 Oct 26 £43.00 GBP due: £171.98 Comments'), 171.98);
  assert.equal(parser.owedOnDetailPage('USD due: $1,200.00'), 1200);
  assert.equal(parser.owedOnDetailPage('Total value:£258.00 Created:19-09-2026 Due:19-09-2026'), null, 'a due DATE is not an amount');
  const { bills } = parser.parseBillTable(BILLS);
  assert.deepEqual(bills.map(b => b._owedAssumed), [true, true, true], 'rows with no amount in the status are the ones a page may correct');
  const partly = JSON.parse(JSON.stringify(BILLS));
  partly.rows[1].cells[6].text = 'Overdue - £50.00 due almost 3 years ago';
  assert.equal(parser.parseBillTable(partly).bills[1]._owedAssumed, false);
});

// ---- what Verify accepts ----
function goodReading() {
  const sales = parser.parseInvoiceTable(INVOICES);
  return {
    clientId: '175741', practiceHost: 'madeuppractice.freeagent.com', clientHost: 'madeupone.freeagent.com', viewing: 'Made Up One Ltd',
    invoices: sales.invoices, creditNotes: sales.creditNotes, bills: parser.parseBillTable(BILLS).bills,
    contacts: parser.parseContacts([{ id: '201', name: 'Made Up One Ltd' }], []).contacts, bankAccounts: parser.parseBankTable(BANK).accounts,
    lockDate: '2023-01-29', yearEnd: { day: 29, month: 1 },
  };
}

test('validation: a parsed read passes and comes back field for field', () => {
  const clean = validateFreeAgentReading({ reading: goodReading() });
  assert.equal(clean.invoices.length, 4);
  assert.equal(clean.bills.length, 3);
  assert.equal(clean.creditNotes[0].remainingCredit, 120);
  assert.equal(clean.bankAccounts[0].unexplained, 24);
});

test('validation: anything malformed refuses the whole read', () => {
  const cases = [
    reading => { reading.clientHost = reading.practiceHost; },
    reading => { reading.clientHost = 'login.freeagent.com'; },
    reading => { reading.clientId = '12a'; },
    reading => { reading.invoices[0].status = 'MAYBE'; },
    reading => { reading.invoices[0].total = '258'; },
    reading => { reading.invoices[0].date = '2026-02-30'; },
    reading => { reading.invoices[1].invoiceID = reading.invoices[0].invoiceID; },
    reading => { reading.bills[0].invoiceID = '301'; },
    reading => { delete reading.bills[0].hasAttachments; },
    reading => { reading.creditNotes[0].remainingCredit = -1; },
    reading => { reading.contacts[0].contactStatus = 'GONE'; },
    reading => { reading.bankAccounts[0].unexplained = -2; },
    reading => { reading.viewing = ''; },
    reading => { reading.invoices[3].currencyRate = -1; },
    reading => { reading.invoices[0].currencyRate = 1.3; },
    reading => { reading.lockDate = '29 Jan 23'; },
    reading => { reading.yearEnd = { day: 30, month: 2 }; },
  ];
  for (const [index, spoil] of cases.entries()) {
    const reading = goodReading();
    spoil(reading);
    assert.throws(() => validateFreeAgentReading({ reading }), /./, 'case ' + index);
  }
  assert.throws(() => validateClientsToAdd({ practiceHost: 'madeuppractice.freeagent.com', clients: [] }));
  assert.throws(() => validateClientsToAdd({ practiceHost: 'evil.com', clients: [{ id: '1', name: 'A' }] }));
});

// ---- the routes ----
function harness({ role = 'admin', access = true, orgName = 'Made Up One Ltd', screenRow } = {}) {
  const calls = { merged: [], saved: [], checks: [], added: [], hosts: [], yearEnd: [] };
  const orgs = new Map();
  orgs.set('fas-175741', { id: 11, name: orgName, xero_tenant_id: null, freeagent_company_id: 'fas-175741', connection_status: 'connected' });
  const screen = new Map([[11, screenRow === undefined
    ? { org_id: 11, client_id: '175741', practice_host: 'madeuppractice.freeagent.com', client_host: null, last_read_at: null } : screenRow]]);
  const deps = {
    getAllOrganisations: async () => [...orgs.values()],
    getOrganisationByTenantId: async id => orgs.get(id) || null,
    getOrganisationByFreeAgentCompanyId: async id => orgs.get(id) || null,
    upsertFreeAgentOrganisation: async row => {
      if (!orgs.has(row.freeagent_company_id)) orgs.set(row.freeagent_company_id, { id: 20 + orgs.size, ...row, xero_tenant_id: null });
    },
    staffHasOrgAccess: async () => access,
    toggleStaffOrgAccess: async (staffId, orgId) => calls.added.push(['access', staffId, orgId]),
    mergeEntityCacheAsync: async (orgId, type, rows, options) => calls.merged.push([orgId, type, rows.length, options.fullRefresh]),
    drainCacheSaves: async () => {},
    rememberScreenClient: async (orgId, info) => { calls.added.push(['remember', orgId, info.clientId, info.practiceHost]); screen.set(orgId, { org_id: orgId, client_id: info.clientId, practice_host: info.practiceHost, client_host: null }); },
    getScreenClients: async () => screen,
    getScreenClientOrgs: async () => [...screen.values()].map(row => {
      const org = [...orgs.values()].find(o => o.id === row.org_id);
      return { ...org, ...row, last_read_complete: 0 };
    }),
    getScreenClient: async orgId => screen.get(orgId) || null,
    setClientHost: async (orgId, host) => calls.hosts.push([orgId, host]),
    saveScreenRead: async (orgId, reading, staff) => { calls.saved.push([orgId, reading.invoices.length, staff.id]); return 77; },
    getLatestScreenRead: async () => null,
    startChecks: async org => calls.checks.push(org.id),
    defaultPracticeHost: () => 'madeuppractice.freeagent.com',
    updateOrganisationAccountingSettings: async (orgId, data) => calls.yearEnd.push([orgId, data.financialYearEndDay, data.financialYearEndMonth]),
  };
  const app = express();
  app.use((req, res, next) => { req.session = { csrfToken: 'tok', staffRole: role, staffId: 5, staffName: 'Made Up Staff' }; next(); });
  app.use('/fa', createFreeAgentScreenRouter(deps));
  return { app, calls, orgs };
}
async function call(app, method, path, body, token = 'tok') {
  const server = app.listen(0);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers: { 'content-type': 'application/json', 'x-csrf-token': token }, body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  } finally { server.close(); }
}

test('route: a good read is saved, replaces the stored documents in full and starts the checks', async () => {
  const { app, calls } = harness();
  const res = await call(app, 'POST', '/fa/readings', { reading: goodReading(), tenantId: 'fas-175741' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(calls.merged, [[11, 'invoice', 7, true], [11, 'contact', 1, true], [11, 'credit_note', 1, true]]);
  assert.deepEqual(calls.saved, [[11, 4, 5]]);
  assert.deepEqual(calls.hosts, [[11, 'madeupone.freeagent.com']], 'the address of the first read is kept');
  assert.deepEqual(calls.checks, [11]);
  assert.deepEqual(calls.yearEnd, [[11, 29, 1]], 'the year end read from FreeAgent is saved on the client');
});

test('route: the read must be this client (name, address, practice, form token, access)', async () => {
  const wrongName = harness({ orgName: 'Somebody Else Ltd' });
  assert.equal((await call(wrongName.app, 'POST', '/fa/readings', { reading: goodReading() })).status, 409);
  const wrongHost = harness({ screenRow: { org_id: 11, client_id: '175741', practice_host: 'madeuppractice.freeagent.com', client_host: 'another.freeagent.com' } });
  assert.equal((await call(wrongHost.app, 'POST', '/fa/readings', { reading: goodReading() })).status, 409);
  const otherPractice = harness({ screenRow: { org_id: 11, client_id: '175741', practice_host: 'otherpractice.freeagent.com', client_host: null } });
  assert.equal((await call(otherPractice.app, 'POST', '/fa/readings', { reading: goodReading() })).status, 409);
  const noToken = harness();
  assert.equal((await call(noToken.app, 'POST', '/fa/readings', { reading: goodReading() }, 'wrong')).status, 403);
  const noAccess = harness({ role: 'staff', access: false });
  assert.equal((await call(noAccess.app, 'POST', '/fa/readings', { reading: goodReading() })).status, 403);
  const otherTenant = harness();
  assert.equal((await call(otherTenant.app, 'POST', '/fa/readings', { reading: goodReading(), tenantId: 'fas-999' })).status, 409);
  for (const h of [wrongName, wrongHost, otherPractice, noToken, noAccess, otherTenant]) assert.deepEqual(h.calls.merged, [], 'nothing stored');
});

test('route: adding clients creates fas- clients, remembers the practice and gives a staff member access', async () => {
  const { app, calls, orgs } = harness({ role: 'staff' });
  const res = await call(app, 'POST', '/fa/clients', { practiceHost: 'MadeUpPractice.freeagent.com', clients: [{ id: '880001', name: 'New Made Up Ltd' }] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(orgs.get('fas-880001').name, 'New Made Up Ltd');
  const orgId = orgs.get('fas-880001').id;
  assert.deepEqual(calls.added, [['remember', orgId, '880001', 'madeuppractice.freeagent.com'], ['access', 5, orgId]]);
});

test('route: the client list for the extension, and ids', async () => {
  const { app } = harness();
  const res = await call(app, 'GET', '/fa/organisations');
  assert.deepEqual(res.body.organisations.map(o => [o.tenantId, o.clientId, o.practiceHost]), [['fas-175741', '175741', 'madeuppractice.freeagent.com']]);
  assert.equal(clientIdOf({ freeagent_company_id: 'fas-12' }), '12');
  for (const org of [{ freeagent_company_id: '35963' }, { freeagent_company_id: 'fap-made-up' }, { freeagent_company_id: 'zoho-60012345678' }, { xero_tenant_id: 't', freeagent_company_id: 'fas-1' }]) {
    assert.equal(clientIdOf(org), null);
  }
});

test('route: the client list is read without loading every Verify client, and a staff member sees only their clients', async () => {
  const allowed = harness({ role: 'staff', access: true });
  assert.deepEqual((await call(allowed.app, 'GET', '/fa/organisations')).body.organisations.map(o => o.tenantId), ['fas-175741']);
  const refused = harness({ role: 'staff', access: false });
  assert.deepEqual((await call(refused.app, 'GET', '/fa/organisations')).body.organisations, []);
});

test('the daily FreeAgent read: next run at 08:00 local, once a day, caught up when Chrome opens late', () => {
  const at = (y, m, d, h, min = 0) => new Date(y, m - 1, d, h, min).getTime();
  assert.equal(parser.nextDailyRun(at(2026, 12, 7, 6, 30), 8), at(2026, 12, 7, 8), 'before 08:00: today');
  assert.equal(parser.nextDailyRun(at(2026, 12, 7, 8, 0), 8), at(2026, 12, 8, 8), 'at or after 08:00: tomorrow');
  assert.equal(parser.nextDailyRun(at(2026, 12, 31, 23, 0), 8), at(2027, 1, 1, 8), 'over the year end');
  assert.equal(parser.localDay(at(2026, 12, 7, 23, 59)), '2026-12-07');
  assert.equal(parser.dailyRunDue(at(2026, 12, 7, 9), '2026-12-06'), true, 'Chrome opened after 08:00, not run today: run now');
  assert.equal(parser.dailyRunDue(at(2026, 12, 7, 9), '2026-12-07'), false, 'already run today');
  assert.equal(parser.dailyRunDue(at(2026, 12, 7, 7), '2026-12-06'), false, 'before 08:00: wait for the alarm');
});
