const crypto = require('crypto');
const zlib = require('zlib');
const { promisify } = require('util');
const { getDb } = require('./schema');
const { getPool } = require('./mysqlPool');

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

// The container's SQLite file is wiped on every deploy (no persistent volume). Rather than rewrite
// every query to MySQL, the tables that hold reviewer work and check results are copied into MySQL
// (akrio_sqlite_snapshot, gzip'd JSON in chunks) and loaded back into SQLite at start-up.
//
// - REVIEW tables are people's work (dismissals, notes, exclusions, statement evidence, insight
//   settings): saved every cycle (~15s) whenever they change, and again on shutdown.
// - RESULT tables are re-derivable by a sync but slow to rebuild (check results, counts): saved
//   every ~10 minutes and on shutdown. The small ones (counts, per-day figures, insight figures) are also saved
//   about a minute after a sync finishes (requestResultSave), and first on shutdown. Until 22 Nov 2026 a container
//   stopped within ten minutes of a sync lost that sync's per-day figures: the shutdown save had 20 seconds and
//   spent them on the large tables first (35 clients kept the previous day's Panorama figures after one restart).
// - Caches (xero_entity_cache, bank item cache, chart of accounts, insight_cache) are not saved.
//
// During a rolling deploy two containers overlap. A lease row decides which one saves; the other
// follows and pulls whatever the leader saved, so the new container ends up with the old one's last
// changes instead of overwriting them.
const REVIEW_TABLES = [
  'finding_review_states', 'finding_review_audit', 'finding_line_reviews', 'finding_notes',
  'contact_exclusions', 'bank_account_exclusions', 'statement_imports', 'statement_lines',
  'insight_account_mappings', 'insight_category_settings', 'insight_widget_visibility',
  'insight_settings_kv', 'insight_corp_tax_rate_bands', 'insight_corp_tax_adjustments',
  // per-account check settings (capital / misallocated / purchase-tax lists) live as columns here
  'chart_of_accounts_cache',
  'validation_gate_assurances', 'validation_snapshots', 'validation_snapshot_checks',
  'companies_house_profile', 'filed_accounts', 'filed_accounts_extractions',
];
// insight_cache holds the Insight tab's figures (P&L, balance sheet KPIs). It was missing here, so every deploy
// emptied the Insight tab for all clients until the next nightly sync.
const SMALL_RESULT_TABLES = ['transaction_counts', 'bank_reconciliation', 'transaction_daily', 'transaction_daily_meta', 'insight_cache', 'period_views'];
const LARGE_RESULT_TABLES = ['issues', 'issue_findings'];
const RESULT_TABLES = [...LARGE_RESULT_TABLES, ...SMALL_RESULT_TABLES];
const ALL_TABLES = [...REVIEW_TABLES, ...RESULT_TABLES];

const CYCLE_MS = Number(process.env.SNAPSHOT_CYCLE_MS) || 15 * 1000;
const RESULT_EVERY_MS = Number(process.env.SNAPSHOT_RESULTS_MS) || 10 * 60 * 1000;
// After a sync, the small result tables are saved at the next cycle at least this long after their last save, so a
// run of syncs (the nightly) saves them about once a minute rather than after every client.
const SMALL_RESULTS_MIN_GAP_MS = Number(process.env.SNAPSHOT_SMALL_RESULTS_GAP_MS) || 60 * 1000;
// The container is given 60 seconds to stop (ECS stopTimeout); the shutdown save must finish inside that.
const SHUTDOWN_SAVE_MS = Number(process.env.SNAPSHOT_SHUTDOWN_MS) || 50 * 1000;
const LEASE_SECONDS = 45;
const PAGE_ROWS = 2000;
const CHUNK_RAW_BYTES = 3 * 1024 * 1024;

const instanceId = crypto.randomBytes(8).toString('hex');
const knownHash = new Map(); // table -> hash last saved or loaded
const seenNonEmpty = new Set(); // tables that have had rows in this process
const remoteRows = new Map(); // table -> rows in the saved copy, as last seen
let isLeader = false;
let timer = null;
let lastResultsRun = 0;
let lastSmallResultsRun = 0;
let smallResultsPending = false;
let running = false;

const enabled = () => !!process.env.AKRIO_DB_USER;
const tick = () => new Promise(resolve => setImmediate(resolve));

async function ensureTables() {
  const pool = getPool();
  await pool.query(`CREATE TABLE IF NOT EXISTS akrio_sqlite_snapshot (
    table_name VARCHAR(64) NOT NULL,
    chunk_no INT NOT NULL,
    row_count INT NOT NULL,
    data_hash CHAR(40) NOT NULL,
    payload LONGBLOB NOT NULL,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (table_name, chunk_no)
  ) ENGINE=InnoDB`);
  await pool.query(`CREATE TABLE IF NOT EXISTS akrio_snapshot_lease (
    id TINYINT NOT NULL PRIMARY KEY,
    instance_id VARCHAR(32) NOT NULL,
    heartbeat DATETIME(3) NOT NULL
  ) ENGINE=InnoDB`);
}

function tableExists(db, table) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
}

// Read a whole table in pages (yielding between pages) into gzip'd chunks plus a content hash.
async function readTable(table) {
  const db = getDb();
  const hash = crypto.createHash('sha1');
  const chunks = [];
  let batch = [];
  let batchBytes = 0;
  let total = 0;
  const flush = async () => {
    if (!batch.length) return;
    const json = JSON.stringify(batch);
    hash.update(json);
    chunks.push({ payload: await gzip(Buffer.from(json)), rows: batch.length });
    batch = [];
    batchBytes = 0;
  };
  const page = db.prepare(`SELECT rowid AS __rid, * FROM "${table}" WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE_ROWS}`);
  let after = 0;
  for (;;) {
    const rows = page.all(after);
    if (!rows.length) break;
    for (const row of rows) {
      after = row.__rid;
      delete row.__rid;
      const size = JSON.stringify(row).length;
      if (batchBytes + size > CHUNK_RAW_BYTES) await flush();
      batch.push(row);
      batchBytes += size;
      total += 1;
    }
    await tick();
  }
  await flush();
  return { chunks, total, hash: hash.digest('hex') };
}

// The table as it is now, or null when it need not (or must not) be saved.
async function snapshotToSave(table) {
  const db = getDb();
  if (!tableExists(db, table)) return null;
  const snap = await readTable(table);
  if (snap.total > 0) seenNonEmpty.add(table);
  if (knownHash.get(table) === snap.hash) return null;
  // Never replace a saved table with an empty one unless this process has seen it hold rows
  // (guards against a fresh, not-yet-restored container wiping the saved copy).
  if (snap.total === 0 && !seenNonEmpty.has(table) && (remoteRows.get(table) || 0) > 0) return null;
  return { table, snap };
}

// Writes the given tables' copies in ONE MySQL transaction: all of them are saved, or (on an error, or the process
// stopping part-way) none, and the copy saved before stays whole.
async function writeSnapshots(items) {
  if (!items.length) return 0;
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    for (const { table, snap } of items) {
      await conn.query('DELETE FROM akrio_sqlite_snapshot WHERE table_name = ?', [table]);
      if (!snap.chunks.length) {
        await conn.query(
          'INSERT INTO akrio_sqlite_snapshot (table_name, chunk_no, row_count, data_hash, payload) VALUES (?, 0, 0, ?, ?)',
          [table, snap.hash, await gzip(Buffer.from('[]'))]
        );
      }
      for (let i = 0; i < snap.chunks.length; i++) {
        await conn.query(
          'INSERT INTO akrio_sqlite_snapshot (table_name, chunk_no, row_count, data_hash, payload) VALUES (?, ?, ?, ?, ?)',
          [table, i, snap.chunks[i].rows, snap.hash, snap.chunks[i].payload]
        );
      }
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
  for (const { table, snap } of items) {
    knownHash.set(table, snap.hash);
    remoteRows.set(table, snap.total);
  }
  return items.length;
}

async function saveTable(table) {
  const item = await snapshotToSave(table);
  return item ? (await writeSnapshots([item])) > 0 : false;
}

// issues and issue_findings (the check counts and the rows behind them) are saved together or not at all. Saved one
// after the other, the shutdown save (50 seconds) finished issues but not the ~10M findings, so a client whose results
// had changed just before a restart came back with the new counts and no rows behind them (7 Dec 2026; also 21 Oct).
async function saveTablesTogether(tables) {
  const items = [];
  for (const table of tables) {
    const item = await snapshotToSave(table);
    if (item) items.push(item);
  }
  return writeSnapshots(items);
}

async function remoteHashes() {
  const [rows] = await getPool().query(
    'SELECT table_name, MAX(data_hash) AS data_hash, SUM(row_count) AS rows_total FROM akrio_sqlite_snapshot GROUP BY table_name'
  );
  const out = new Map();
  for (const r of rows) out.set(r.table_name, { hash: r.data_hash, rows: Number(r.rows_total) });
  return out;
}

// The column that is the table's rowid (an INTEGER PRIMARY KEY), or null.
function rowidColumn(db, table) {
  const pk = db.prepare(`PRAGMA table_info("${table}")`).all().filter(c => c.pk > 0);
  return pk.length === 1 && String(pk[0].type).toUpperCase() === 'INTEGER' ? pk[0].name : null;
}

const DELETE_BATCH_ROWS = 5000;

// Deletes the rows with lo < rowid < hi, a batch at a time, letting other work run between batches.
async function deleteRowidRange(db, table, lo, hi) {
  if (!(hi > lo + 1)) return 0;
  const lastOfBatch = db.prepare(
    `SELECT MAX(rowid) AS top FROM (SELECT rowid FROM "${table}" WHERE rowid > ? AND rowid < ? ORDER BY rowid LIMIT ${DELETE_BATCH_ROWS})`
  );
  const del = db.prepare(`DELETE FROM "${table}" WHERE rowid > ? AND rowid <= ?`);
  let removed = 0;
  for (;;) {
    const top = lastOfBatch.get(lo, hi).top;
    if (top == null) break;
    removed += del.run(lo, top).changes;
    lo = top;
    await tick();
  }
  return removed;
}

async function loadTable(table, hash) {
  const db = getDb();
  if (!tableExists(db, table)) return 0;
  const columns = new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map(c => c.name));
  // One saved chunk (about 3 MB of rows) is read, unpacked and written at a time. Loading the whole table
  // at once held every chunk plus every row in memory together; with over a million saved findings that
  // ran the 1 GB container out of memory during start-up, so the new version never came up.
  const [chunkRows] = await getPool().query(
    'SELECT chunk_no FROM akrio_sqlite_snapshot WHERE table_name = ? ORDER BY chunk_no', [table]
  );
  // A table that already has rows (a container following the leader's newer copy) is brought into line with the saved
  // copy chunk by chunk: rows that are the same are left alone, changed or new ones are written and ones the copy no
  // longer has are deleted, a range at a time. It used to be emptied with one DELETE first; for issue_findings
  // (~13M rows) that held the server for 134-141 s on every start where the old container saved the check results
  // while the new one was restoring (6-7 Dec 2026: the load balancer gave up and replaced the container at 14:27), and
  // the page showed missing findings until the reload finished. Rows are saved in rowid order, so the chunks come in
  // that order too. Rows added locally after the pull started (a sync running here meanwhile) are kept, as before.
  const idCol = rowidColumn(db, table);
  const startTop = idCol ? db.prepare(`SELECT MAX(rowid) AS top FROM "${table}"`).get().top : null;
  const merge = startTop != null;
  if (!merge) db.prepare(`DELETE FROM "${table}"`).run();
  const localInRange = merge ? db.prepare(`SELECT * FROM "${table}" WHERE rowid >= ? AND rowid <= ?`) : null;
  const columnList = [...columns];
  const deleteOne = merge ? db.prepare(`DELETE FROM "${table}" WHERE rowid = ?`) : null;
  let total = 0;
  let insert = null;
  let insertCols = null;
  let doneUpTo = 0; // with merge: every local row at or below this rowid matches the saved copy
  for (const { chunk_no: chunkNo } of chunkRows) {
    const [[chunk]] = await getPool().query(
      'SELECT payload FROM akrio_sqlite_snapshot WHERE table_name = ? AND chunk_no = ?', [table, chunkNo]
    );
    const rows = JSON.parse((await gunzip(chunk.payload)).toString());
    const write = row => {
      const cols = Object.keys(row).filter(c => columns.has(c));
      const key = cols.join(',');
      if (key !== insertCols) {
        insert = db.prepare(`INSERT OR REPLACE INTO "${table}" (${cols.map(c => `"${c}"`).join(',')}) VALUES (${cols.map(() => '?').join(',')})`);
        insertCols = key;
      }
      insert.run(...cols.map(c => row[c]));
    };
    const ids = merge ? rows.map(r => r[idCol]).filter(id => Number.isInteger(id)) : [];
    if (merge && ids.length) {
      let first = ids[0];
      let last = ids[0];
      for (const id of ids) { if (id < first) first = id; if (id > last) last = id; }
      // Local rows between the previous chunk and this one that the copy does not have.
      if (first > doneUpTo + 1) await deleteRowidRange(db, table, doneUpTo, Math.min(first, startTop + 1));
      db.transaction(() => {
        const local = new Map(localInRange.all(first, last).map(r => [r[idCol], r]));
        const saved = new Set(ids);
        for (const id of local.keys()) if (!saved.has(id) && id <= startTop) deleteOne.run(id);
        for (const row of rows) {
          const mine = local.get(row[idCol]);
          // Same row: every column equal, and none missing from the copy (a missing one would be reset to its default).
          if (mine && columnList.every(c => c in row && mine[c] === row[c])) continue;
          write(row);
        }
      })();
      doneUpTo = Math.max(doneUpTo, last);
    } else {
      db.transaction(() => { for (const row of rows) write(row); })();
    }
    total += rows.length;
    // Raised chunk by chunk, not only after the whole (minutes-long) load, so a sync inserting an issue in between
    // is not given an id a chunk just loaded uses.
    if (table === 'issue_findings') raiseIssueIdCounter(db);
    await tick();
  }
  // Local rows after the copy's last one, up to where the table ended when the pull started.
  if (merge) await deleteRowidRange(db, table, doneUpTo, startTop + 1);
  knownHash.set(table, hash);
  remoteRows.set(table, total);
  if (total) seenNonEmpty.add(table);
  return total;
}

// issues and issue_findings are saved separately (issue_findings, ~10M rows, takes minutes), so the two restored copies
// can come from different moments. A saved finding may name an issue id the restored issues do not have (yet): it may
// belong to an issue a later copy of issues brings in, so it is kept. To stop a new issue ever being given such an id
// (it then showed the old finding as its own), the issues id counter is moved past every id a finding names.
// insertIssue also clears any finding already carrying a new issue's id.
function raiseIssueIdCounter(db = getDb()) {
  if (!tableExists(db, 'issues') || !tableExists(db, 'issue_findings')) return 0;
  const top = db.prepare(`
    SELECT MAX(COALESCE((SELECT MAX(id) FROM issues), 0), COALESCE((SELECT MAX(issue_id) FROM issue_findings), 0),
      COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'issues'), 0)) AS top
  `).get().top;
  if (top > 0) {
    db.transaction(() => {
      const changed = db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'issues' AND seq < ?").run(top, top).changes;
      const exists = db.prepare("SELECT 1 FROM sqlite_sequence WHERE name = 'issues'").get();
      if (!changed && !exists) db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('issues', ?)").run(top);
    })();
  }
  return top;
}

// Saved findings whose issue is gone were never cleaned up: each restart could restore findings of issues a later
// sync had already replaced, and they stayed for good (about five in six of the ~10M saved findings), which made
// every save and restore of issue_findings slow enough to miss the shutdown deadline. The leader removes them in
// small batches. Only ids at or below the highest issue id are touched: ids are handed out in increasing order, so
// a missing issue with a lower id was deleted, whereas a finding above it may belong to an issue that a newer copy
// of issues (saved before issue_findings) has not brought in yet.
const PRUNE_EVERY_MS = Number(process.env.SNAPSHOT_PRUNE_MS) || 60 * 60 * 1000;
const PRUNE_BATCH_IDS = 2000;
const PRUNE_MAX_BATCHES = 50;
let lastPruneRun = 0;
async function pruneOrphanFindings(db = getDb(), { maxBatches = PRUNE_MAX_BATCHES } = {}) {
  if (!tableExists(db, 'issues') || !tableExists(db, 'issue_findings')) return 0;
  const top = db.prepare('SELECT MAX(id) AS top FROM issues').get().top;
  if (!top) return 0;
  const findIds = db.prepare(`
    SELECT DISTINCT f.issue_id FROM issue_findings f
    WHERE f.issue_id > ? AND f.issue_id <= ? AND NOT EXISTS (SELECT 1 FROM issues i WHERE i.id = f.issue_id)
    ORDER BY f.issue_id LIMIT ${PRUNE_BATCH_IDS}
  `).pluck();
  const del = db.prepare('DELETE FROM issue_findings WHERE issue_id = ? AND NOT EXISTS (SELECT 1 FROM issues WHERE id = ?)');
  let removed = 0;
  let after = 0; // each batch carries on from the last id the one before looked at
  for (let batch = 0; batch < maxBatches; batch++) {
    const ids = findIds.all(after, top);
    if (!ids.length) break;
    after = ids[ids.length - 1];
    db.transaction(() => { for (const id of ids) removed += del.run(id, id).changes; })();
    await tick();
    if (ids.length < PRUNE_BATCH_IDS) break;
  }
  if (removed) console.log(`[snapshot] removed ${removed} finding(s) whose check result no longer exists`);
  return removed;
}

// Start-up: fill any empty local table from the saved copy.
async function restoreSnapshots() {
  if (!enabled()) return { restored: 0 };
  await ensureTables();
  const remote = await remoteHashes();
  const db = getDb();
  let restored = 0;
  let issuesLoaded = false;
  for (const table of ALL_TABLES) {
    const saved = remote.get(table);
    if (!saved || !tableExists(db, table)) continue;
    remoteRows.set(table, saved.rows);
    const local = db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n;
    if (local === 0 && saved.rows > 0) {
      restored += await loadTable(table, saved.hash);
      if (LARGE_RESULT_TABLES.includes(table)) issuesLoaded = true;
    } else if (local > 0) seenNonEmpty.add(table);
  }
  if (issuesLoaded) raiseIssueIdCounter(db);
  return { restored };
}

// Returns true when this container holds the lease and may save.
async function acquireLease() {
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    const [[row]] = await conn.query(
      `SELECT instance_id, heartbeat >= NOW(3) - INTERVAL ${LEASE_SECONDS} SECOND AS live FROM akrio_snapshot_lease WHERE id = 1 FOR UPDATE`
    ).then(([r]) => [r.length ? r : [undefined]]);
    let mine = false;
    if (!row) {
      await conn.query('INSERT INTO akrio_snapshot_lease (id, instance_id, heartbeat) VALUES (1, ?, NOW(3))', [instanceId]);
      mine = true;
    } else if (row.instance_id === instanceId || !Number(row.live)) {
      await conn.query('UPDATE akrio_snapshot_lease SET instance_id = ?, heartbeat = NOW(3) WHERE id = 1', [instanceId]);
      mine = true;
    }
    await conn.commit();
    return mine;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

async function releaseLease() {
  await getPool().query('DELETE FROM akrio_snapshot_lease WHERE id = 1 AND instance_id = ?', [instanceId]);
}

// Pull anything the leader saved that differs from what this container last saw.
async function pullChanges() {
  const remote = await remoteHashes();
  let pulled = 0;
  let issuesLoaded = false;
  for (const table of ALL_TABLES) {
    const saved = remote.get(table);
    if (!saved || knownHash.get(table) === saved.hash) continue;
    // An empty saved copy must not wipe local rows this process has never synced.
    if (saved.rows === 0 && !knownHash.has(table) && tableExists(getDb(), table)
      && getDb().prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n > 0) continue;
    pulled += await loadTable(table, saved.hash);
    if (LARGE_RESULT_TABLES.includes(table)) issuesLoaded = true;
  }
  if (issuesLoaded) raiseIssueIdCounter();
  return pulled;
}

// Returns how many tables were written; `failed` counts tables whose save threw. With `keepLease`, the lease is renewed
// before each table and saving stops if another container has taken it over (used by the shutdown save, which can
// run longer than the lease).
async function saveTables(tables, { keepLease = false } = {}) {
  let saved = 0;
  let failed = 0;
  if (tables === LARGE_RESULT_TABLES) {
    if (keepLease && !(await acquireLease().catch(() => false))) { isLeader = false; saveTables.lastFailed = 1; return 0; }
    const started = Date.now();
    try {
      saved = await saveTablesTogether(tables);
      // One line per save of the check results, so a restart's effect can be checked in the log.
      if (saved) console.log(`[snapshot] saved ${tables.join(' + ')} together: ${tables.map(t => remoteRows.get(t) ?? '?').join(' / ')} rows in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    }
    catch (err) { failed = 1; console.error(`[snapshot] saving ${tables.join(' + ')} failed (neither was saved):`, err.message); }
    saveTables.lastFailed = failed;
    return saved;
  }
  for (const table of tables) {
    if (keepLease && !(await acquireLease().catch(() => false))) { isLeader = false; failed += 1; break; }
    try { if (await saveTable(table)) saved += 1; }
    catch (err) { failed += 1; console.error(`[snapshot] saving ${table} failed:`, err.message); }
  }
  saveTables.lastFailed = failed;
  return saved;
}

async function runCycle({ force = false } = {}) {
  if (!enabled() || running) return;
  running = true;
  try {
    const leader = await acquireLease();
    if (!leader) {
      isLeader = false;
      await pullChanges();
      return;
    }
    if (!isLeader) { await pullChanges(); isLeader = true; }
    await saveTables(REVIEW_TABLES);
    if (force || Date.now() - lastResultsRun >= RESULT_EVERY_MS) {
      smallResultsPending = false;
      await saveTables(SMALL_RESULT_TABLES);
      // pruneOrphanFindings is not run on a timer: its scan of the ~10M saved findings held the server for 10-19 s
      // every hour (25-26 Nov 2026) and found almost nothing (25 rows). insertIssue and raiseIssueIdCounter already
      // stop a stale finding being shown.
      await saveTables(LARGE_RESULT_TABLES);
      lastResultsRun = Date.now();
      lastSmallResultsRun = lastResultsRun;
    } else if (smallResultsPending && Date.now() - lastSmallResultsRun >= SMALL_RESULTS_MIN_GAP_MS) {
      smallResultsPending = false;
      await saveTables(SMALL_RESULT_TABLES);
      if (saveTables.lastFailed) smallResultsPending = true; // try again at the next cycle
      lastSmallResultsRun = Date.now();
    }
  } catch (err) {
    console.error('[snapshot] cycle failed:', err.message);
  } finally {
    running = false;
  }
}

function startSnapshotSync() {
  if (!enabled() || timer) return;
  lastResultsRun = Date.now();
  timer = setInterval(() => runCycle(), CYCLE_MS);
  timer.unref();
  const shutdown = async signal => {
    console.log(`[snapshot] ${signal} received, saving before exit`);
    clearInterval(timer);
    const deadline = new Promise(resolve => setTimeout(resolve, SHUTDOWN_SAVE_MS));
    await Promise.race([
      (async () => {
        while (running) await new Promise(r => setTimeout(r, 100));
        // Small result tables first: they are the ones a sync just changed and they save in seconds; the large
        // check-result tables can take longer than the time left.
        // The lease is renewed before every table: the save can run past the 45-second lease, and a new container
        // must not take over and save while this one is still writing.
        if (isLeader) {
          for (const tables of [SMALL_RESULT_TABLES, REVIEW_TABLES, LARGE_RESULT_TABLES]) {
            await saveTables(tables, { keepLease: true });
            if (!isLeader) break;
          }
          if (isLeader) await releaseLease();
        }
      })().catch(err => console.error('[snapshot] shutdown save failed:', err.message)),
      deadline,
    ]);
    process.exit(0);
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

// Called when a sync has finished: its counts and per-day figures are saved at the next cycle (within about a
// minute), not up to ten minutes later.
function requestResultSave() {
  smallResultsPending = true;
}

module.exports = {
  REVIEW_TABLES, RESULT_TABLES, SMALL_RESULT_TABLES, LARGE_RESULT_TABLES, restoreSnapshots, startSnapshotSync, runCycle,
  saveTable, saveTablesTogether, loadTable, requestResultSave, raiseIssueIdCounter, pruneOrphanFindings,
  _resetForTests: () => { knownHash.clear(); seenNonEmpty.clear(); remoteRows.clear(); isLeader = false; lastSmallResultsRun = 0; smallResultsPending = false; lastPruneRun = 0; },
};
