const { Pool } = require("pg");
const { createSeed } = require("./seed");
const { normalizeState } = require("./state-normalizer");

const DEFAULT_STATE_ID = process.env.TGG_PG_STATE_ID || "main";
const DEFAULT_SCHEMA = process.env.TGG_PG_SCHEMA || "public";
const USE_LITERAL_SQL = process.env.TGG_PG_MEM === "1";

let pool;
let initialized = false;
let saveChain = Promise.resolve();
let expectedPayload = null;
let expectedEntries = null;
let expectedVersion = null;
let writeConflict = false;

function getPool() {
  if (pool) return pool;
  const connectionString = process.env.TGG_PG_URL || process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("Missing TGG_PG_URL or DATABASE_URL");
  }
  pool = new Pool({ connectionString, max: Number(process.env.TGG_PG_POOL_SIZE || 5) });
  return pool;
}

async function initPgState() {
  const database = getPool();
  const client = await database.connect();
  try {
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(DEFAULT_SCHEMA)}`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${qualifiedTable("app_state")} (
        state_id TEXT PRIMARY KEY,
        state_json ${USE_LITERAL_SQL ? "TEXT" : "JSONB"} NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    const result = USE_LITERAL_SQL
      ? await client.query(`SELECT state_json FROM ${qualifiedTable("app_state")} WHERE state_id = ${sqlLiteral(DEFAULT_STATE_ID)}`)
      : await client.query(`SELECT state_json, xmin::text AS row_version FROM ${qualifiedTable("app_state")} WHERE state_id = $1`, [DEFAULT_STATE_ID]);
    if (result.rowCount) {
      const storedState = parseStateJson(result.rows[0].state_json);
      const storedPayload = USE_LITERAL_SQL ? result.rows[0].state_json : JSON.stringify(storedState);
      if (!USE_LITERAL_SQL) {
        expectedVersion = rowVersion(result);
        expectedEntries = snapshotEntries(storedState);
      }
      const normalizedState = normalizeState(storedState);
      const normalizedPayload = JSON.stringify(normalizedState);
      expectedPayload = storedPayload;
      if (normalizedPayload !== storedPayload) {
        const normalizedResult = USE_LITERAL_SQL
          ? await client.query(`UPDATE ${qualifiedTable("app_state")} SET state_json = ${sqlLiteral(normalizedPayload)}, updated_at = NOW() WHERE state_id = ${sqlLiteral(DEFAULT_STATE_ID)} AND state_json = ${sqlLiteral(storedPayload)}`)
          : await writeSnapshot(client, snapshotEntries(normalizedState));
        if (normalizedResult.rowCount !== 1) {
          writeConflict = true;
          const error = new Error("Stored state changed in another writer; reload and reconcile before retrying");
          error.code = "STATE_WRITE_CONFLICT";
          throw error;
        }
        expectedPayload = normalizedPayload;
      }
      initialized = true;
      writeConflict = false;
      return normalizedState;
    }
    const seed = createSeed();
    if (USE_LITERAL_SQL) {
      await client.query(
        `INSERT INTO ${qualifiedTable("app_state")} (state_id, state_json, updated_at) VALUES (${sqlLiteral(DEFAULT_STATE_ID)}, ${sqlLiteral(JSON.stringify(seed))}, NOW())`
      );
    } else {
      expectedVersion = null;
      expectedEntries = null;
      await writeSnapshot(client, snapshotEntries(seed));
    }
    initialized = true;
    expectedPayload = JSON.stringify(seed);
    writeConflict = false;
    return normalizeState(seed);
  } finally {
    client.release();
  }
}

async function savePgState(state) {
  // Capture now, not when the queued write starts: payment intent and its
  // provider result must remain separate, ordered durable snapshots.
  const payload = USE_LITERAL_SQL ? JSON.stringify(state) : null;
  const entries = USE_LITERAL_SQL ? null : snapshotEntries(state);
  // Each caller observes its own failure; the next attempt must still execute.
  saveChain = saveChain.catch(() => {}).then(async () => {
    let client;
    try {
      if (writeConflict) throw conflictError();
      client = await getPool().connect();
      let result;
      if (!USE_LITERAL_SQL) {
        result = await writeSnapshot(client, entries);
      } else if (expectedPayload === null) {
        result = await client.query(`INSERT INTO ${qualifiedTable("app_state")} (state_id, state_json, updated_at) VALUES (${sqlLiteral(DEFAULT_STATE_ID)}, ${sqlLiteral(payload)}, NOW()) ON CONFLICT (state_id) DO NOTHING`);
      } else {
        result = await client.query(`UPDATE ${qualifiedTable("app_state")} SET state_json = ${sqlLiteral(payload)}, updated_at = NOW() WHERE state_id = ${sqlLiteral(DEFAULT_STATE_ID)} AND state_json = ${sqlLiteral(expectedPayload)}`);
      }
      if (result.rowCount !== 1) {
        writeConflict = true;
        const error = new Error("Stored state changed in another writer; reload and reconcile before retrying");
        error.code = "STATE_WRITE_CONFLICT";
        throw error;
      }
      expectedPayload = payload;
      initialized = true;
    } catch (error) {
      initialized = false;
      throw error;
    } finally {
      if (client) client.release();
    }
  });
  return saveChain;
}

function conflictError() {
  writeConflict = true;
  const error = new Error("Stored state changed in another writer; reload and reconcile before retrying");
  error.code = "STATE_WRITE_CONFLICT";
  return error;
}

function rowVersion(result) {
  const version = result.rows?.[0]?.row_version;
  if (result.rowCount !== 1 || typeof version !== "string" || !/^\d+$/.test(version)) throw conflictError();
  return version;
}

function snapshotEntries(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) throw new TypeError("State must be an object");
  const entries = new Map();
  for (const key of Object.keys(state)) {
    const value = JSON.stringify(state[key]);
    if (value !== undefined) entries.set(key, value);
  }
  return entries;
}

function entriesJson(entries) {
  return `{${Array.from(entries, ([key, value]) => `${JSON.stringify(key)}:${value}`).join(",")}}`;
}

async function writeSnapshot(client, entries) {
  let result;
  if (expectedEntries === null) {
    result = await client.query(`INSERT INTO ${qualifiedTable("app_state")} (state_id, state_json, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (state_id) DO NOTHING RETURNING xmin::text AS row_version`, [DEFAULT_STATE_ID, entriesJson(entries)]);
  } else {
    const changed = new Map(Array.from(entries).filter(([key, value]) => expectedEntries.get(key) !== value));
    const removed = Array.from(expectedEntries.keys()).filter(key => !entries.has(key));
    if (!changed.size && !removed.length) {
      // Even a no-op must detect a competing writer before acknowledging it.
      result = await client.query(`SELECT xmin::text AS row_version FROM ${qualifiedTable("app_state")} WHERE state_id = $1 AND xmin::text = $2`, [DEFAULT_STATE_ID, expectedVersion]);
    } else {
      result = await client.query(`UPDATE ${qualifiedTable("app_state")} SET state_json = (state_json - $3::text[]) || $2::jsonb, updated_at = NOW() WHERE state_id = $1 AND xmin::text = $4 RETURNING xmin::text AS row_version`, [DEFAULT_STATE_ID, entriesJson(changed), removed, expectedVersion]);
    }
  }
  const version = rowVersion(result);
  expectedVersion = version;
  expectedEntries = entries;
  return result;
}

async function flushPgState() {
  await saveChain;
}

async function closePgPool() {
  if (!pool) return;
  // pg-mem's wire adapter rejects the PostgreSQL Terminate message. The
  // isolated smoke process closes its listener after the child exits, so do
  // not send an unsupported termination packet in that test-only mode.
  if (process.env.TGG_PG_MEM !== "1") await pool.end();
  pool = null;
  initialized = false;
  expectedPayload = null;
  expectedEntries = null;
  expectedVersion = null;
}

function isPgReady() {
  return initialized;
}

function hasPgWriteConflict() { return writeConflict; }

function qualifiedTable(tableName) {
  return `${quoteIdentifier(DEFAULT_SCHEMA)}.${quoteIdentifier(tableName)}`;
}

function quoteIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function cloneState(value) {
  return value && typeof value === "object" ? JSON.parse(JSON.stringify(value)) : value;
}

function parseStateJson(value) {
  if (value && typeof value === "string") return JSON.parse(value);
  return cloneState(value);
}

function sqlLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

module.exports = {
  initPgState,
  savePgState,
  flushPgState,
  closePgPool,
  isPgReady,
  hasPgWriteConflict
};
