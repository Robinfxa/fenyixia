import '../env.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import duckdb from 'duckdb';
import fs from 'node:fs';
import path from 'node:path';
import { SCHEMA_SQL } from './schema.js';

class AsyncMutex {
  private queue: Array<() => void> = [];
  private locked = false;

  async acquire(): Promise<() => void> {
    if (!this.locked) {
      this.locked = true;
      return () => this.release();
    }
    return new Promise((resolve) => {
      this.queue.push(() => {
        this.locked = true;
        resolve(() => this.release());
      });
    });
  }

  private release() {
    this.locked = false;
    const next = this.queue.shift();
    if (next) {
      next();
    }
  }
}

let dbInstance: duckdb.Database | null = null;
let writeConnection: duckdb.Connection | null = null;
let readConnection: duckdb.Connection | null = null;
let currentDbPath = '';
let dbReady = false;

const writeMutex = new AsyncMutex();
const activeContextStorage = new AsyncLocalStorage<DbContext>();

export interface DbContext {
  query<T = any>(sql: string, ...params: any[]): Promise<T[]>;
  queryOne<T = any>(sql: string, ...params: any[]): Promise<T | null>;
  run(sql: string, ...params: any[]): Promise<void>;
  transaction<T>(fn: (tx: DbContext) => Promise<T>): Promise<T>;
}

export function getDb(): duckdb.Database {
  if (!dbInstance) {
    throw new Error('Database not initialized. Call initDb() first.');
  }
  return dbInstance;
}

export function getConn(): duckdb.Connection {
  if (!writeConnection) {
    throw new Error('Database connection not initialized. Call initDb() first.');
  }
  return writeConnection;
}

export function getReadConn(): duckdb.Connection {
  if (!readConnection) {
    throw new Error('Database read connection not initialized. Call initDb() first.');
  }
  return readConnection;
}

export function getDbPath(): string {
  return currentDbPath;
}

export function isDbReady(): boolean {
  return dbReady && dbInstance !== null && writeConnection !== null && readConnection !== null;
}

function createConnContext(conn: duckdb.Connection): DbContext {
  const ctx: DbContext = {
    query: (sql, ...params) => {
      const cleanParams = params.map((p) => (p === undefined ? null : p));
      return new Promise((resolve, reject) => {
        conn.all(sql, ...cleanParams, (err, res) => {
          if (err) return reject(err);
          resolve(res as any);
        });
      });
    },
    queryOne: async (sql, ...params) => {
      const rows = await ctx.query(sql, ...params);
      return rows.length > 0 ? rows[0] : null;
    },
    run: (sql, ...params) => {
      const cleanParams = params.map((p) => (p === undefined ? null : p));
      return new Promise((resolve, reject) => {
        conn.run(sql, ...cleanParams, (err) => {
          if (err) return reject(err);
          resolve();
        });
      });
    },
    transaction: async () => {
      throw new Error('Nested transactions not supported');
    },
  };
  return ctx;
}

export async function query<T = any>(sql: string, ...params: any[]): Promise<T[]> {
  // If called inside an active transaction or runExclusive block, route to that connection
  const activeCtx = activeContextStorage.getStore();
  if (activeCtx) {
    return activeCtx.query<T>(sql, ...params);
  }

  // Otherwise execute on dedicated read connection (MVCC isolated from uncommitted writes)
  const conn = getReadConn();
  const cleanParams = params.map((p) => (p === undefined ? null : p));
  return new Promise((resolve, reject) => {
    conn.all(sql, ...cleanParams, (err, res) => {
      if (err) return reject(err);
      resolve(res as T[]);
    });
  });
}

export async function queryOne<T = any>(sql: string, ...params: any[]): Promise<T | null> {
  const rows = await query<T>(sql, ...params);
  return rows.length > 0 ? rows[0] : null;
}

export async function run(sql: string, ...params: any[]): Promise<void> {
  // Prevent mutex re-entrancy deadlock if db.run is accidentally called inside db.transaction
  const activeCtx = activeContextStorage.getStore();
  if (activeCtx) {
    return activeCtx.run(sql, ...params);
  }

  const unlock = await writeMutex.acquire();
  try {
    const conn = getConn();
    const cleanParams = params.map((p) => (p === undefined ? null : p));
    await new Promise<void>((resolve, reject) => {
      conn.run(sql, ...cleanParams, (err) => {
        if (err) return reject(err);
        resolve();
      });
    });
  } finally {
    unlock();
  }
}

export async function runExclusive<T>(fn: (ctx: DbContext) => Promise<T>): Promise<T> {
  const activeCtx = activeContextStorage.getStore();
  if (activeCtx) {
    return fn(activeCtx);
  }

  const unlock = await writeMutex.acquire();
  const ctx = createConnContext(getConn());
  try {
    return await activeContextStorage.run(ctx, () => fn(ctx));
  } finally {
    unlock();
  }
}

export async function transaction<T>(fn: (tx: DbContext) => Promise<T>): Promise<T> {
  if (activeContextStorage.getStore()) {
    throw new Error('Nested transactions not supported');
  }

  const unlock = await writeMutex.acquire();
  const conn = getConn();
  const txContext = createConnContext(conn);

  try {
    await new Promise<void>((resolve, reject) => {
      conn.run('BEGIN TRANSACTION', (err) => (err ? reject(err) : resolve()));
    });

    const result = await activeContextStorage.run(txContext, () => fn(txContext));

    await new Promise<void>((resolve, reject) => {
      conn.run('COMMIT', (err) => (err ? reject(err) : resolve()));
    });

    return result;
  } catch (error) {
    try {
      await new Promise<void>((resolve) => {
        conn.run('ROLLBACK', () => resolve());
      });
    } catch {
      // rollback error suppressed
    }
    throw error;
  } finally {
    unlock();
  }
}

export async function initDb(dbFilePath?: string): Promise<void> {
  const targetPath = dbFilePath || process.env.DB_PATH || './data/fenyixia.duckdb';
  currentDbPath = targetPath;
  dbReady = false;

  if (targetPath !== ':memory:') {
    const dir = path.dirname(targetPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  console.log(`Connecting to DuckDB at ${targetPath}...`);
  await new Promise<void>((resolve, reject) => {
    dbInstance = new duckdb.Database(targetPath, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
  writeConnection = dbInstance!.connect();
  readConnection = dbInstance!.connect();

  // Execute schema DDL statements on writeConnection
  const statements = SCHEMA_SQL.split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  for (const stmt of statements) {
    await new Promise<void>((resolve, reject) => {
      getConn().run(stmt, (err) => {
        if (err) {
          if (stmt.toUpperCase().startsWith('CREATE INDEX') || stmt.toUpperCase().startsWith('CREATE UNIQUE INDEX')) {
            console.warn(`Index creation deferred: ${stmt}`);
            return resolve();
          }
          console.error(`Error executing DDL: ${stmt}\n`, err);
          return reject(err);
        }
        resolve();
      });
    });
  }

  // Schema migration 1: users.avatar_url
  try {
    const cols = await query<{ name: string }>("PRAGMA table_info('users')");
    if (!cols.some((c) => c.name === 'avatar_url')) {
      await run('ALTER TABLE users ADD COLUMN avatar_url VARCHAR');
      await run('CHECKPOINT;');
    }
  } catch (err) {
    console.warn('Column check/alter skipped:', err);
  }

  // Schema migration 2: api_tokens.last_used_at
  try {
    const tokenCols = await query<{ name: string }>("PRAGMA table_info('api_tokens')");
    if (!tokenCols.some((c) => c.name === 'last_used_at')) {
      await run('ALTER TABLE api_tokens ADD COLUMN last_used_at TIMESTAMP');
      await run('CHECKPOINT;');
    }
  } catch (err) {
    console.warn('api_tokens column check/alter skipped:', err);
  }

  // Schema migration 3: invitations.status
  try {
    const invCols = await query<{ name: string }>("PRAGMA table_info('invitations')");
    if (invCols.length > 0 && !invCols.some((c) => c.name === 'status')) {
      await run("ALTER TABLE invitations ADD COLUMN status VARCHAR DEFAULT 'pending'");
      await run('CHECKPOINT;');
    }
  } catch (err) {
    console.warn('invitations status column migration skipped:', err);
  }

  // Schema migration 4: bill_items.qty INTEGER -> DECIMAL(10,3) (temporarily dropping/recreating secondary indexes)
  try {
    const itemCols = await query<{ name: string; type: string }>("PRAGMA table_info('bill_items')");
    const qtyCol = itemCols.find((c) => c.name === 'qty');
    if (qtyCol && qtyCol.type.toUpperCase() === 'INTEGER') {
      const depIndexes = await query<{ index_name: string; sql: string }>(
        "SELECT index_name, sql FROM duckdb_indexes() WHERE table_name = 'bill_items'"
      );
      for (const idx of depIndexes) {
        const safeName = String(idx.index_name).replace(/"/g, '""');
        await run(`DROP INDEX IF EXISTS "${safeName}"`);
      }
      await run('ALTER TABLE bill_items ALTER COLUMN qty SET DATA TYPE DECIMAL(10,3)');
      for (const idx of depIndexes) {
        if (idx.sql) {
          await run(idx.sql);
        }
      }
      await run('CHECKPOINT;');
    }

    // Idempotent repair for historical weighed items whose <0.5 qty was truncated to 0 by legacy INTEGER column
    const zeroQtyBills = await query<{
      bill_id: string;
      item_id: string;
      item_price: number;
      diff: number;
    }>(`
      SELECT
        b.id AS bill_id,
        MAX(CASE WHEN bi.qty = 0 AND bi.price > 0 THEN bi.id ELSE NULL END) AS item_id,
        MAX(CASE WHEN bi.qty = 0 AND bi.price > 0 THEN CAST(bi.price AS DOUBLE) ELSE NULL END) AS item_price,
        ROUND(CAST(b.total_amount AS DOUBLE) - SUM(CAST(bi.price AS DOUBLE) * CAST(bi.qty AS DOUBLE)), 2) AS diff
      FROM bills b
      JOIN bill_items bi ON bi.bill_id = b.id
      GROUP BY b.id, b.total_amount
      HAVING COUNT(CASE WHEN bi.qty = 0 AND bi.price > 0 THEN 1 END) = 1
         AND ROUND(CAST(b.total_amount AS DOUBLE) - SUM(CAST(bi.price AS DOUBLE) * CAST(bi.qty AS DOUBLE)), 2) > 0
    `);
    for (const row of zeroQtyBills) {
      if (row.item_id && row.item_price > 0 && row.diff > 0) {
        const recoveredQty = Math.round((row.diff / row.item_price) * 1000) / 1000;
        if (recoveredQty > 0 && Math.abs(Math.round(recoveredQty * row.item_price * 100) / 100 - row.diff) < 0.005) {
          await run('UPDATE bill_items SET qty = ? WHERE id = ?', recoveredQty, row.item_id);
          await run('CHECKPOINT;');
        }
      }
    }
  } catch (err) {
    console.warn('bill_items.qty decimal migration skipped:', err);
  }

  // Schema migration 5: deduplicate friendships & ensure unique pair index
  try {
    await run(`
      DELETE FROM friendships
      WHERE id NOT IN (
        SELECT MIN(id) FROM friendships GROUP BY user_a, user_b
      )
    `);
    await run('CREATE UNIQUE INDEX IF NOT EXISTS idx_friendships_pair ON friendships(user_a, user_b)');
  } catch (err) {
    console.warn('friendships unique index migration skipped:', err);
  }

  // Schema migration 6: settlement_cycles proof & snapshot columns
  try {
    const scCols = await query<{ name: string }>("PRAGMA table_info('settlement_cycles')");
    if (scCols.length > 0) {
      if (!scCols.some((c) => c.name === 'proof_image_url')) {
        await run('ALTER TABLE settlement_cycles ADD COLUMN proof_image_url VARCHAR');
      }
      if (!scCols.some((c) => c.name === 'proof_note')) {
        await run('ALTER TABLE settlement_cycles ADD COLUMN proof_note VARCHAR');
      }
      if (!scCols.some((c) => c.name === 'confirmed_by')) {
        await run('ALTER TABLE settlement_cycles ADD COLUMN confirmed_by VARCHAR');
      }
      if (!scCols.some((c) => c.name === 'snapshot_data')) {
        await run('ALTER TABLE settlement_cycles ADD COLUMN snapshot_data VARCHAR');
      }
      await run('CHECKPOINT;');
    }
  } catch (err) {
    console.warn('settlement_cycles column check/alter skipped:', err);
  }

  // Schema migration 7: bills.settlement_cycle_id & backfill
  try {
    const billCols = await query<{ name: string }>("PRAGMA table_info('bills')");
    if (billCols.length > 0 && !billCols.some((c) => c.name === 'settlement_cycle_id')) {
      await run('ALTER TABLE bills ADD COLUMN settlement_cycle_id VARCHAR');
      await run('CHECKPOINT;');
    }

    const confirmedCycles = await query<{ id: string; settled_bill_ids: string }>(
      "SELECT id, settled_bill_ids FROM settlement_cycles WHERE status = 'confirmed' AND settled_bill_ids IS NOT NULL"
    );
    for (const c of confirmedCycles) {
      try {
        const ids = JSON.parse(c.settled_bill_ids || '[]');
        if (Array.isArray(ids) && ids.length > 0) {
          for (const bid of ids) {
            await run('UPDATE bills SET settlement_cycle_id = ? WHERE id = ? AND settlement_cycle_id IS NULL', c.id, bid);
          }
        }
      } catch {}
    }

    try {
      await run('CREATE INDEX IF NOT EXISTS idx_bills_settlement_cycle ON bills(settlement_cycle_id)');
    } catch {}
  } catch (err) {
    console.warn('bills settlement_cycle_id migration/backfill skipped:', err);
  }

  // Seed default admin user ONLY if not already present — never overwrite existing credentials
  const adminEmail = (process.env.ADMIN_EMAIL || 'robinfxa@gmail.com').trim().toLowerCase();
  const existingAdmin = await queryOne('SELECT id FROM users WHERE lower(email) = ?', adminEmail);
  if (!existingAdmin) {
    const adminPinHash = 'd99f19ab39ac5e0931a4abf7f995f3a82c0d4a922f1113209c5d5ba6f49dc596';
    const adminId = '00000000-0000-0000-0000-000000000001';
    await run(
      `INSERT INTO users (id, name, email, emoji, color, pin_hash, password_hash, profile_completed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      adminId,
      'Robin (Admin)',
      adminEmail,
      '👑',
      '#6366F1',
      adminPinHash,
      adminPinHash,
      true
    );
    console.log(`Default admin user (${adminEmail}) seeded. Change the default PIN immediately!`);
  } else {
    console.log(`Admin user (${adminEmail}) already exists, credentials untouched.`);
  }

  try {
    await run('CHECKPOINT;');
  } catch (err) {
    console.warn('Initial checkpoint skipped:', err);
  }

  dbReady = true;
  console.log('DuckDB initialized successfully with dual-connection MVCC isolation.');
}

export async function closeDb(): Promise<void> {
  dbReady = false;
  if (writeConnection) {
    try {
      await run('CHECKPOINT;');
    } catch {}
    writeConnection = null;
  }
  readConnection = null;
  if (dbInstance) {
    await new Promise<void>((resolve) => {
      dbInstance!.close(() => resolve());
    });
    dbInstance = null;
  }
  currentDbPath = '';
}

export const db: DbContext = {
  query,
  queryOne,
  run,
  transaction,
};
