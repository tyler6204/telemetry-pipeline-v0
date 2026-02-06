import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { logger } from '../utils/logger';

let db: Database.Database | null = null;

/** get the db instance, blows up if you forgot to call initDb() */
export function getDb(): Database.Database {
  if (!db) {
    throw new Error('Database not initialized. Call initDb() first.');
  }
  return db;
}

/** spin up sqlite with WAL mode + foreign keys, run any new migrations */
export function initDb(dbPath?: string): Database.Database {
  const resolvedPath = dbPath || process.env.DATABASE_PATH || './data/telemetry.db';

  const dir = path.dirname(resolvedPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  logger.info('Initializing database', { path: resolvedPath });

  db = new Database(resolvedPath);

  // WAL for concurrent reads, foreign keys because we're not animals, busy timeout so we don't
  // instantly fail if another connection is writing
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  runMigrations();

  logger.info('Database initialized successfully');
  return db;
}

/** wrap something in a transaction, auto rolls back if it throws */
export function inTransaction<T>(fn: () => T): T {
  return getDb().transaction(fn)();
}

/**
 * runs .sql files from migrations/ in order, skips ones we've already run.
 * each migration + its tracking record are wrapped in a transaction so if
 * something fails halfway through we don't end up in a weird state.
 */
function runMigrations(): void {
  const database = getDb();

  // make sure the tracking table exists first
  database.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      filename TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  const migrationsDir = path.join(__dirname, '../../migrations');

  if (!fs.existsSync(migrationsDir)) {
    logger.warn('No migrations directory found', { path: migrationsDir });
    return;
  }

  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const applied = new Set(
    (database.prepare('SELECT filename FROM _migrations').all() as { filename: string }[]).map(
      (r) => r.filename,
    ),
  );

  for (const file of files) {
    if (applied.has(file)) {
      logger.debug('Migration already applied, skipping', { file });
      continue;
    }

    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf-8');
    logger.info('Running migration', { file });

    // run the sql + mark it as done in one shot
    database.transaction(() => {
      database.exec(sql);
      database.prepare('INSERT INTO _migrations (filename) VALUES (?)').run(file);
    })();
  }
}

/** close the db, safe to call multiple times */
export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
    logger.info('Database closed');
  }
}
