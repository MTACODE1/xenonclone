require('dotenv').config();
const express = require('express');
const session = require('express-session');
const path = require('path');
const fs = require('fs');
const https = require('https');
const cron = require('node-cron');
const crypto = require('crypto');

const { getDb } = require('./src/db/schema');
const { getAllOrganisations, getSetting, getStaffById, restoreSettingsFromMysql } = require('./src/db/queries');
const { restoreSnapshots, startSnapshotSync } = require('./src/db/snapshotStore');
const { syncOrganisation } = require('./src/services/xeroSync');
const { syncNonXeroOrganisation } = require('./src/services/ledgers');
const { startJob } = require('./src/services/syncJobs');
const MysqlSessionStore = require('./src/services/mysqlSessionStore');
const { bootstrapAdmin } = require('./src/services/bootstrapAdmin');
const { isStaffManager, canAccessSettings, staffAllowsLedger } = require('./src/services/staffPermissions');

// Init DB on startup
getDb();

const app = express();
// Every view can show a date the UK way (DD/MM/YYYY): <%= ukDate(value) %>.
app.locals.ukDate = require('./src/services/displayDate').ukDate;
// A stored period key (since_lock_date:2025-09-30:2026-11-21) in words with UK dates.
app.locals.periodKeyLabel = require('./src/services/periodResolver').periodKeyLabel;
// Which ledger a client is on (Xero, FreeAgent, QuickBooks, Zoho Books), for the views.
Object.assign(app.locals, (({ ledgerOf, ledgerLabel, externalIdOf, ledgerReady }) => ({ ledgerOf, ledgerLabel, externalIdOf, ledgerReady }))(require('./src/services/ledgers')));
// Amounts in the client's own currency: "£" for GBP as before, "AED " etc. for a client kept in another one.
Object.assign(app.locals, (({ currencyPrefix, formatMoney }) => ({ currencyPrefix, formatMoney }))(require('./src/services/money')));

if (process.env.NODE_ENV === 'production' && !process.env.SESSION_SECRET) {
  throw new Error('SESSION_SECRET is required in production');
}

// Set when Akrio is reverse-proxied under a path on another app's domain
// (e.g. AKRIO_BASE_PATH=/akrio-verify for wf.morethanaccountants.co.uk/akrio-verify).
// Left blank for local dev / a dedicated subdomain, where Akrio owns the whole origin.
const BASE_PATH = (process.env.AKRIO_BASE_PATH || '').replace(/\/$/, '');
const EXTENSION_STORE_URL = /^https:\/\/chromewebstore\.google\.com\/detail\/[A-Za-z0-9\-_/]+$/.test(process.env.AKRIO_EXTENSION_STORE_URL || '')
  ? process.env.AKRIO_EXTENSION_STORE_URL : '';

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'src/views'));
app.use(BASE_PATH, express.static(path.join(__dirname, 'public')));
app.use(BASE_PATH + '/uploads', express.static(path.join(__dirname, 'data/uploads')));
// The bank-screen routes parse their own JSON with their own size limits (a list of up to 1,000 unreconciled
// statement lines is several hundred KB). Parsing them here first, at the 100 KB default, refused every list over
// about 200 lines with HTTP 413 (found 22 Nov 2026), so they are left to their routes.
const defaultJson = express.json();
const BANK_SCREEN_API = BASE_PATH + '/api/bank-screen/';
app.use((req, res, next) => (req.path.startsWith(BANK_SCREEN_API) ? next() : defaultJson(req, res, next)));
app.use(express.urlencoded({ extended: true }));

// Until the saved results have been restored from MySQL (about a minute and a half, and growing with the data), every
// page except the login form answers "starting up". The server has to be listening before that finishes: the load
// balancer marks a new container unhealthy after about 100 seconds without an answer, and a new version that
// restored first lost that race and was killed over and over, so a deploy never went live.
let restoreFinished = false;
app.use((req, res, next) => {
  if (restoreFinished || (req.method === 'GET' && req.path === BASE_PATH + '/login')) return next();
  res.set('Retry-After', '30');
  if (req.accepts(['html', 'json']) === 'json') return res.status(503).json({ error: 'Akrio Verify is starting up. Try again in a minute.' });
  return res.status(503).send('<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="15"><title>Starting up</title><p style="font-family:sans-serif;margin:40px">Akrio Verify is starting up and loading its saved results. This page will refresh by itself in a few seconds.</p>');
});


const isSecureRedirect = process.env.XERO_REDIRECT_URI?.startsWith('https://');
// Behind Railway (and most PaaS), TLS terminates at the platform's edge and the
// container is always spoken to over plain HTTP — only serve our own local
// self-signed cert when actually running standalone in local dev.
const useLocalTlsServer = isSecureRedirect && process.env.NODE_ENV !== 'production';

app.set('trust proxy', 1);

app.use(session({
  store: new MysqlSessionStore(),
  secret: process.env.SESSION_SECRET || 'xero-dashboard-secret',
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: isSecureRedirect,
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 24 * 60 * 60 * 1000,
  }
}));

// Sweeps expired session rows hourly so the sessions table doesn't grow unbounded.
setInterval(() => MysqlSessionStore.pruneExpired().catch(err => console.error('[sessions] prune failed:', err.message)), 60 * 60 * 1000).unref();

app.use(async (req, res, next) => {
  try {
    if (!req.session.csrfToken) req.session.csrfToken = crypto.randomBytes(24).toString('hex');
    res.locals.csrfToken = req.session.csrfToken;
    res.locals.practiceName = getSetting('practice_name') || '';
    res.locals.cssVersion = '20261208b';
    res.locals.staffName = req.session.staffName || null;
    res.locals.staffRole = req.session.staffRole || null;
    res.locals.isStaffManager = isStaffManager(req.session.staffRole);
    const staffRow = !res.locals.isStaffManager && req.session.staffId ? await getStaffById(req.session.staffId) : null;
    res.locals.canAccessSettings = res.locals.isStaffManager || (staffRow ? canAccessSettings(staffRow) : false);
    // Which ledgers' connect buttons to show (MTA KPI, Manage Staff Members); admins see them all.
    res.locals.staffAllowsLedger = key => res.locals.isStaffManager || staffAllowsLedger(staffRow, key);
    // Every root-relative link/form/asset in the views is written as "<%= basePath %>/...",
    // so the whole app moves cleanly under a path prefix (e.g. /akrio-verify) with one change.
    res.locals.basePath = BASE_PATH;
    // Where staff install the browser extension from. Only a Chrome Web Store address is accepted, so a
    // mistyped setting can never send staff to another site; empty until the extension is published.
    res.locals.extensionStoreUrl = EXTENSION_STORE_URL;
    next();
  } catch (error) {
    next(error);
  }
});

// res.redirect('/x') is written all over the routes as a plain root-relative path — Express
// does NOT rewrite that for a sub-mounted app, so under a BASE_PATH it would bounce the
// browser to the wrong (unprefixed) URL. Patch res.redirect once here instead of touching
// every call site.
if (BASE_PATH) {
  app.use((req, res, next) => {
    const originalRedirect = res.redirect.bind(res);
    res.redirect = (a, b) => {
      if (typeof b === 'string') {
        return originalRedirect(a, b.startsWith('/') && !b.startsWith(BASE_PATH) ? BASE_PATH + b : b);
      }
      if (typeof a === 'string') {
        return originalRedirect(a.startsWith('/') && !a.startsWith(BASE_PATH) ? BASE_PATH + a : a);
      }
      return originalRedirect(a, b);
    };
    next();
  });
}

// Routes
const authRoutes = require('./src/routes/auth');
const freeagentAuthRoutes = require('./src/routes/freeagentAuth');
const dashboardRoutes = require('./src/routes/dashboard');
const clientRoutes = require('./src/routes/client');
const settingsRoutes = require('./src/routes/settings');
const validationRoutes = require('./src/routes/validation');
const staffAuthRoutes = require('./src/routes/staffAuth');
const staffRoutes = require('./src/routes/staff');
const { createBankScreenRouter } = require('./src/routes/bankScreen');
const { requireStaffLogin, requireStaffManager, requireSettingsAccess } = require('./src/middleware/staffAuth');

app.use(BASE_PATH + '/login', staffAuthRoutes); // reachable pre-auth
app.use(requireStaffLogin); // everything below requires a staff session

// /auth is Xero OAuth (connect/callback/disconnect a client's Xero org) — now implicitly
// staff-gated by the requireStaffLogin above, since only a logged-in admin/staff clicking
// "Connect Client" should ever start that flow.
// QuickBooks and Zoho Books connect routes, mounted before Xero's /auth so they are never shadowed.
const { createLedgerAuthRouter } = require('./src/routes/ledgerAuth');
app.use(BASE_PATH + '/auth/quickbooks', createLedgerAuthRouter('quickbooks'));
app.use(BASE_PATH + '/auth/zoho', createLedgerAuthRouter('zoho'));
app.use(BASE_PATH + '/auth', authRoutes);
app.use(BASE_PATH + '/auth/freeagent', freeagentAuthRoutes);
// Per-:tenantId access enforcement (resolveOrgAccess) is mounted INSIDE client.js itself via
// router.use('/:tenantId', ...) — Express only populates req.params from a path pattern that
// contains the named param, so it can't be applied here as plain middleware on the bare '/client'
// prefix.
app.use(BASE_PATH + '/client', clientRoutes);
app.use(BASE_PATH + '/settings', requireSettingsAccess, settingsRoutes);
app.use(BASE_PATH + '/staff', requireStaffManager, staffRoutes);
app.use(BASE_PATH + '/validation', validationRoutes);
// Zoho Books clients' Banking page readings: their own routes and tables, so the Xero readings below are unchanged.
app.use(BASE_PATH + '/api/bank-screen/zoho', require('./src/routes/zohoBankScreen').createZohoBankScreenRouter({
  ...require('./src/db/queries'), ...require('./src/db/zohoBankScreenReadings'),
}));
// FreeAgent clients read through the practice login by the extension (no API app): their own page, routes and tables.
app.get(BASE_PATH + '/freeagent-clients', (req, res) => res.render('freeagentClients'));
app.use(BASE_PATH + '/api/bank-screen/freeagent', require('./src/routes/freeagentScreen').createFreeAgentScreenRouter({
  ...require('./src/db/queries'), ...require('./src/db/freeagentScreenReads'),
  drainCacheSaves: require('./src/db/xeroCacheStore').drain,
  defaultPracticeHost: () => String(process.env.FREEAGENT_PRACTICE_HOST || 'morethanaccountantsltd.freeagent.com').toLowerCase(),
  // The checks of one client, from the read just saved, as the client's normal sync (its usual period).
  startChecks: org => {
    const identifier = org.freeagent_company_id;
    const period = { type: org.period_type || getSetting('default_sync_period') || 'since_lock_date' };
    return startJob(`${identifier}:all:${period.type}::`, progress => syncNonXeroOrganisation(identifier, progress, { period }), {
      tenantId: identifier, orgId: org.id, mode: 'full', priority: true, payload: { period, source: 'freeagent_screen' },
    });
  },
}));
app.use(BASE_PATH + '/api/bank-screen', createBankScreenRouter({
  ...require('./src/db/queries'), ...require('./src/db/bankScreenReadings'),
  recomputeEvidenceIssues: require('./src/services/statementEvidence').recomputeEvidenceIssues,
}));
app.use(BASE_PATH, dashboardRoutes);

// Nightly sync at 2am
cron.schedule('0 2 * * *', async () => {
  console.log('[cron] Running nightly sync...');
  try {
    const orgs = (await getAllOrganisations()).filter(o => o.connection_status === 'connected');
    const period = { type: getSetting('default_sync_period') || 'since_lock_date' };
    for (const org of orgs) {
      const identifier = org.xero_tenant_id || org.freeagent_company_id;
      const runSync = org.freeagent_company_id
        ? progress => syncNonXeroOrganisation(identifier, progress, { period })
        : progress => syncOrganisation(identifier, progress, { period });
      try {
        await startJob(
          `${identifier}:all:${period.type}::`,
          runSync,
          {
            tenantId: identifier, orgId: org.id, mode: 'full',
            payload: { period, source: 'nightly' },
          }
        );
        console.log(`[cron] Enqueued: ${org.name}`);
      } catch (err) {
        console.error(`[cron] Failed to sync ${org.name}:`, err.message);
      }
    }
  } catch (err) {
    console.error('[cron] Nightly sync failed to start:', err.message);
  }
});

const PORT = process.env.PORT || 3000;

// bootstrapAdmin needs the staff table (now in MySQL) before anything can log in, so the server
// only starts accepting connections once it's confirmed done.
function startListening() {
  if (useLocalTlsServer) {
    const sslOptions = {
      key: fs.readFileSync(path.join(__dirname, 'certs/localhost-key.pem')),
      cert: fs.readFileSync(path.join(__dirname, 'certs/localhost-cert.pem')),
    };
    https.createServer(sslOptions, app).listen(PORT, () => {
      console.log(`Xero Dashboard running at https://localhost:${PORT}`);
    });
  } else {
    app.listen(PORT, () => {
      console.log(`Xero Dashboard running at http://localhost:${PORT} (NODE_ENV=${process.env.NODE_ENV || 'development'})`);
    });
  }
}

// bootstrapAdmin needs the staff table (now in MySQL) before anything can log in, so the server
// only starts accepting connections once it's confirmed done.
// Logs any stretch where the server could not answer for over 3 seconds, and what it was doing (eventLoopWatch.js).
require('./src/services/eventLoopWatch').startEventLoopWatch();

bootstrapAdmin().then(() => {
  // Adds akrio_staff_users.ledger_access if missing, in the background (never throws, never holds start-up;
  // until it is known to exist, staff access uses the assignments alone).
  require('./src/db/queries').staffLedgerColumnReady().catch(() => {});
}).then(() => restoreSettingsFromMysql()
  .then(count => console.log(`[settings] restored ${count} saved setting(s) from MySQL`))
  .catch(err => console.error('[settings] restore from MySQL failed:', err.message))
).then(() => {
  startListening();
  return restoreSnapshots()
    .then(r => { console.log(`[snapshot] restored ${r.restored} saved row(s) from MySQL`); startSnapshotSync(); })
    .catch(err => console.error('[snapshot] restore failed, saving disabled this run:', err.message))
    .then(() => { restoreFinished = true; console.log('[snapshot] start-up restore finished, serving all pages'); });
}).catch(error => {
  console.error('[bootstrap] Failed to start:', error);
  process.exit(1);
});
