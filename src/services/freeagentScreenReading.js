// Checks a FreeAgent read sent by a Verify page (the extension read it through the practice login) before anything
// is saved. Everything is rebuilt field by field from what is allowed: an unknown field is dropped, a wrong type or
// an impossible value refuses the whole read (ReadingError), so a half-understood page is never stored.
const { ReadingError } = require('./bankScreenReading');
const { isFreeAgentHost, isClientAccessId } = require('../../extension/freeagent-parser');

const STALE_AFTER_DAYS = 7;
const MAX_DOCUMENTS = 60000;
const MAX_CONTACTS = 60000;
const MAX_BANK_ACCOUNTS = 200;
const INVOICE_STATUSES = new Set(['DRAFT', 'AUTHORISED', 'PAID', 'VOIDED']);
const BILL_STATUSES = new Set(['AUTHORISED', 'PAID', 'VOIDED']);
const CREDIT_STATUSES = new Set(['DRAFT', 'AUTHORISED', 'PAID', 'VOIDED']);

const fail = message => { throw new ReadingError(message); };
const isPlainObject = value => value != null && typeof value === 'object' && !Array.isArray(value);
function text(value, max, where, { allowNull = true } = {}) {
  if (value == null || value === '') { if (allowNull) return null; fail(`${where} is missing`); }
  if (typeof value !== 'string') fail(`${where} is not text`);
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length > max) fail(`${where} is too long`);
  return cleaned || (allowNull ? null : fail(`${where} is missing`));
}
function id(value, where) {
  if (typeof value !== 'string' || !/^\d{1,15}$/.test(value)) fail(`${where} is not a FreeAgent id`);
  return value;
}
function date(value, where, { allowNull = false } = {}) {
  if (value == null && allowNull) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail(`${where} is not a date`);
  const parsed = new Date(value + 'T00:00:00Z');
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) fail(`${where} is not a real date`);
  const year = parsed.getUTCFullYear();
  if (year < 1990 || year > 2100) fail(`${where} is out of range`);
  return value;
}
function money(value, where, { allowNull = false } = {}) {
  if (value == null && allowNull) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e12) fail(`${where} is not an amount`);
  return Math.round(value * 100) / 100;
}
function currency(value, where) {
  if (value == null) return null;
  if (typeof value !== 'string' || !/^[A-Z]{3}$/.test(value)) fail(`${where} is not a currency code`);
  return value;
}
// Units of the document's currency per £1 (Xero's convention), from FreeAgent's own converted figure; null for pounds.
function rate(value, where, code) {
  if (value == null) return null;
  if (code == null) fail(`${where} has an exchange rate but no currency`);
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1e9) fail(`${where} exchange rate is not valid`);
  return value;
}
function count(value, where) {
  if (!Number.isInteger(value) || value < 0 || value > 10000000) fail(`${where} is not a count`);
  return value;
}
function party(value, where) {
  if (!isPlainObject(value)) fail(`${where} contact is missing`);
  return {
    contactID: value.contactID == null ? null : id(value.contactID, `${where} contact`),
    name: text(value.name, 255, `${where} contact name`),
  };
}
function list(value, max, where) {
  if (!Array.isArray(value)) fail(`${where} is not a list`);
  if (value.length > max) fail(`${where} has too many entries`);
  return value;
}
function unique(rows, key, where) {
  const seen = new Set();
  for (const row of rows) { if (seen.has(row[key])) fail(`${where} lists ${row[key]} twice`); seen.add(row[key]); }
  return rows;
}

function invoice(raw, index) {
  const where = `invoice ${index + 1}`;
  if (!isPlainObject(raw)) fail(`${where} is not an object`);
  if (raw.type !== 'ACCREC') fail(`${where} is not a sales invoice`);
  if (!INVOICE_STATUSES.has(raw.status)) fail(`${where} has an unknown status`);
  const total = money(raw.total, `${where} total`);
  const amountDue = money(raw.amountDue, `${where} amount due`);
  const reference = text(raw.reference, 255, `${where} reference`);
  return {
    invoiceID: id(raw.invoiceID, where), invoiceNumber: reference, reference, type: 'ACCREC', status: raw.status,
    contact: party(raw.contact, where), date: date(raw.date, `${where} date`), dueDate: date(raw.dueDate, `${where} due date`),
    total, subTotal: null, totalTax: null, amountDue,
    amountPaid: raw.status === 'PAID' ? total : null,
    currencyCode: currency(raw.currencyCode, `${where} currency`),
    currencyRate: rate(raw.currencyRate, where, raw.currencyCode), lineItems: [],
  };
}
function bill(raw, index) {
  const where = `bill ${index + 1}`;
  if (!isPlainObject(raw)) fail(`${where} is not an object`);
  if (raw.type !== 'ACCPAY') fail(`${where} is not a bill`);
  if (!BILL_STATUSES.has(raw.status)) fail(`${where} has an unknown status`);
  if (typeof raw.invoiceID !== 'string' || !/^bill-\d{1,15}$/.test(raw.invoiceID)) fail(`${where} is not a FreeAgent bill id`);
  if (typeof raw.hasAttachments !== 'boolean') fail(`${where} attachment flag is missing`);
  const reference = text(raw.reference, 255, `${where} reference`);
  return {
    invoiceID: raw.invoiceID, invoiceNumber: reference, reference, type: 'ACCPAY', status: raw.status,
    contact: party(raw.contact, where), date: date(raw.date, `${where} date`), dueDate: date(raw.dueDate, `${where} due date`),
    total: money(raw.total, `${where} total`), subTotal: money(raw.subTotal, `${where} net`, { allowNull: true }),
    totalTax: money(raw.totalTax, `${where} VAT`, { allowNull: true }), amountDue: money(raw.amountDue, `${where} amount due`),
    currencyCode: currency(raw.currencyCode, `${where} currency`), currencyRate: rate(raw.currencyRate, where, raw.currencyCode),
    hasAttachments: raw.hasAttachments, lineItems: [],
  };
}
function creditNote(raw, index) {
  const where = `credit note ${index + 1}`;
  if (!isPlainObject(raw)) fail(`${where} is not an object`);
  if (raw.type !== 'ACCRECCREDIT') fail(`${where} is not a sales credit note`);
  if (!CREDIT_STATUSES.has(raw.status)) fail(`${where} has an unknown status`);
  const total = money(raw.total, `${where} total`);
  const remainingCredit = money(raw.remainingCredit, `${where} remaining credit`);
  if (total < 0 || remainingCredit < 0) fail(`${where} amounts must not be negative`);
  return {
    creditNoteID: id(raw.creditNoteID, where), creditNoteNumber: text(raw.creditNoteNumber, 255, `${where} reference`),
    type: 'ACCRECCREDIT', status: raw.status, contact: party(raw.contact, where), date: date(raw.date, `${where} date`),
    total, subTotal: null, remainingCredit,
    ...(raw.currencyCode != null ? { currencyCode: currency(raw.currencyCode, `${where} currency`), currencyRate: rate(raw.currencyRate, where, raw.currencyCode) } : {}),
  };
}
function contact(raw, index) {
  const where = `contact ${index + 1}`;
  if (!isPlainObject(raw)) fail(`${where} is not an object`);
  if (raw.contactStatus !== 'ACTIVE' && raw.contactStatus !== 'ARCHIVED') fail(`${where} has an unknown status`);
  return {
    contactID: id(raw.contactID, where), name: text(raw.name, 255, `${where} name`, { allowNull: false }),
    emailAddress: null, contactStatus: raw.contactStatus,
  };
}
function bankAccount(raw, index) {
  const where = `bank account ${index + 1}`;
  if (!isPlainObject(raw)) fail(`${where} is not an object`);
  return {
    accountId: raw.accountId == null ? null : id(raw.accountId, where),
    accountName: text(raw.accountName, 255, `${where} name`, { allowNull: false }),
    forApproval: count(raw.forApproval, `${where} for-approval count`),
    unexplained: count(raw.unexplained, `${where} unexplained count`),
    balance: money(raw.balance, `${where} balance`),
    currency: currency(raw.currency, `${where} currency`),
    balanceDate: date(raw.balanceDate, `${where} balance date`, { allowNull: true }),
  };
}

function validateFreeAgentReading(body) {
  if (!isPlainObject(body)) fail('The reading is missing');
  const reading = body.reading;
  if (!isPlainObject(reading)) fail('The reading is missing');
  if (typeof reading.clientId !== 'string' || !isClientAccessId(reading.clientId)) fail('The FreeAgent client id is not valid');
  if (!isFreeAgentHost(reading.practiceHost)) fail('The FreeAgent practice address is not valid');
  if (!isFreeAgentHost(reading.clientHost) || reading.clientHost === reading.practiceHost) fail('The FreeAgent client address is not valid');
  return {
    clientId: reading.clientId,
    practiceHost: reading.practiceHost.toLowerCase(),
    clientHost: reading.clientHost.toLowerCase(),
    viewing: text(reading.viewing, 255, 'The client name FreeAgent showed', { allowNull: false }),
    invoices: unique(list(reading.invoices, MAX_DOCUMENTS, 'Invoices').map(invoice), 'invoiceID', 'Invoices'),
    bills: unique(list(reading.bills, MAX_DOCUMENTS, 'Bills').map(bill), 'invoiceID', 'Bills'),
    creditNotes: unique(list(reading.creditNotes, MAX_DOCUMENTS, 'Credit notes').map(creditNote), 'creditNoteID', 'Credit notes'),
    contacts: unique(list(reading.contacts, MAX_CONTACTS, 'Contacts').map(contact), 'contactID', 'Contacts'),
    bankAccounts: list(reading.bankAccounts, MAX_BANK_ACCOUNTS, 'Bank accounts').map(bankAccount),
    // Settings > Account Locking (latest "Locked to"; null = no lock) and the accounting periods' year end.
    lockDate: date(reading.lockDate, 'The lock date', { allowNull: true }),
    yearEnd: yearEnd(reading.yearEnd),
  };
}
function yearEnd(value) {
  if (value == null) return null;
  if (!isPlainObject(value) || !Number.isInteger(value.day) || !Number.isInteger(value.month)
    || value.month < 1 || value.month > 12 || value.day < 1 || value.day > new Date(Date.UTC(2024, value.month, 0)).getUTCDate()) {
    fail('The year end is not a real day and month');
  }
  return { day: value.day, month: value.month };
}

// The practice's clients a page asks to add: [{ id, name }].
function validateClientsToAdd(body) {
  if (!isPlainObject(body)) fail('Nothing was sent');
  if (!isFreeAgentHost(body.practiceHost)) fail('The FreeAgent practice address is not valid');
  const clients = list(body.clients, 500, 'Clients').map((raw, index) => {
    if (!isPlainObject(raw)) fail(`client ${index + 1} is not an object`);
    if (typeof raw.id !== 'string' || !isClientAccessId(raw.id)) fail(`client ${index + 1} id is not valid`);
    return { id: raw.id, name: text(raw.name, 255, `client ${index + 1} name`, { allowNull: false }) };
  });
  if (!clients.length) fail('No clients were chosen');
  return { practiceHost: body.practiceHost.toLowerCase(), clients: unique(clients, 'id', 'Clients') };
}

module.exports = { validateFreeAgentReading, validateClientsToAdd, STALE_AFTER_DAYS };
