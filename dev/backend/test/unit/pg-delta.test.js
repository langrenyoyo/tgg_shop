const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.resolve(__dirname, '../../src/data/pg-store.js'), 'utf8');

function fixture(initial = { orders: [], logs: ['unchanged-history'], obsolete: 1 }) {
  let durable = structuredClone(initial), version = 10, fail = false;
  const queries = [], writes = [];
  class Pool {
    async connect() { return { release() {}, async query(sql, params = []) {
      queries.push({ sql, params: structuredClone(params) });
      if (/^\s*CREATE/.test(sql)) return { rowCount: 0, rows: [] };
      if (fail) throw Error('database unavailable');
      const row = () => ({ rowCount: 1, rows: [{ state_json: structuredClone(durable), row_version: String(version) }] });
      if (sql.startsWith('SELECT state_json')) return row();
      if (sql.startsWith('SELECT xmin')) return params[1] === String(version) ? row() : { rowCount: 0, rows: [] };
      assert.match(sql, /^UPDATE/);
      assert.equal(params.length, 4);
      if (params[3] !== String(version)) return { rowCount: 0, rows: [] };
      for (const key of params[2]) delete durable[key];
      Object.assign(durable, JSON.parse(params[1]));
      writes.push(structuredClone(durable)); version++;
      return row();
    } }; }
    async end() {}
  }
  function instance(normalizeState = state => state) {
    const context = { module: { exports: {} }, process: { env: { TGG_PG_URL: 'postgres://isolated' } }, require(name) {
      if (name === 'pg') return { Pool };
      if (name === './seed') return { createSeed: () => ({}) };
      if (name === './state-normalizer') return { normalizeState };
      throw Error(name);
    } };
    vm.runInNewContext(source, context);
    return context.module.exports;
  }
  return { instance, queries, writes, durable: () => structuredClone(durable), fail: value => { fail = value; }, external: () => { durable.external = true; version++; } };
}

test('production delta saves capture ordered snapshots, omit unchanged history, delete keys and preserve null/arrays', async () => {
  const f = fixture(), store = f.instance(), state = await store.initPgState();
  state.orders.push({ id: 'first', status: 'sending' });
  delete state.obsolete; state.nullable = null; state.omitted = undefined;
  const first = store.savePgState(state);
  state.orders[0].status = 'submitted'; state.items = [null, 3];
  const second = store.savePgState(state);
  state.orders[0].status = 'unpersisted';
  await Promise.all([first, second]);
  assert.equal(f.writes[0].orders[0].status, 'sending');
  assert.equal(f.durable().orders[0].status, 'submitted');
  assert.equal(f.durable().nullable, null); assert.deepEqual(f.durable().items, [null, 3]);
  assert.equal(Object.hasOwn(f.durable(), 'obsolete'), false); assert.equal(Object.hasOwn(f.durable(), 'omitted'), false);
  for (const query of f.queries.filter(q => q.sql.startsWith('UPDATE'))) {
    assert.match(query.sql, /xmin::text = \$4/);
    assert.equal(query.params[1].includes('unchanged-history'), false);
    assert.equal(query.params[1].includes('"logs"'), false);
  }
  const reloaded = await f.instance().initPgState();
  assert.equal(reloaded.orders[0].status, 'submitted');
});

test('identical snapshots avoid UPDATE while still rejecting external writers, including later queued saves', async () => {
  const f = fixture(), store = f.instance(), state = await store.initPgState();
  await store.savePgState(state);
  assert.equal(f.writes.length, 0);
  assert.ok(f.queries.some(q => q.sql.startsWith('SELECT xmin')));
  f.external();
  await assert.rejects(store.savePgState(state), { code: 'STATE_WRITE_CONFLICT' });
  state.orders.push({ id: 'stale' });
  await assert.rejects(store.savePgState(state), { code: 'STATE_WRITE_CONFLICT' });
  assert.equal(store.hasPgWriteConflict(), true); assert.equal(store.isPgReady(), false);
  assert.deepEqual(f.durable().orders, []); assert.equal(f.durable().external, true);
});

test('delta failure leaves baseline unchanged, next snapshot retries all outstanding changes', async () => {
  const f = fixture(), store = f.instance(), state = await store.initPgState();
  f.fail(true); state.orders.push({ id: 'recover' }); delete state.obsolete;
  await assert.rejects(store.savePgState(state), /database unavailable/);
  f.fail(false); state.nullable = null; await store.savePgState(state);
  assert.equal(f.durable().orders[0].id, 'recover'); assert.equal(Object.hasOwn(f.durable(), 'obsolete'), false);
  assert.equal(f.durable().nullable, null); assert.equal(store.isPgReady(), true);
});

test('initial normalization uses the guarded delta and detects stale writers', async () => {
  const f = fixture();
  const store = f.instance(state => { state.normalized = true; return state; });
  const state = await store.initPgState();
  assert.equal(state.normalized, true); assert.equal(f.durable().normalized, true);
  assert.deepEqual(JSON.parse(f.queries.find(q => q.sql.startsWith('UPDATE')).params[1]), { normalized: true });
  const stale = f.instance(), staleState = await stale.initPgState();
  state.orders.push({ id: 'new' }); await store.savePgState(state);
  staleState.orders.push({ id: 'stale' });
  await assert.rejects(stale.savePgState(staleState), { code: 'STATE_WRITE_CONFLICT' });
  assert.equal(f.durable().orders[0].id, 'new');
});
