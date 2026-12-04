process.env.TGG_STORE_MODE = 'memory';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm'), path = require('node:path');
const { createRequire } = require('node:module');
const { createSeed } = require('../../src/data/seed');
const goodsPayment = require('../helpers/goods-payment');
const filename = path.resolve(__dirname, '../../src/services/payment-service.js');
const originalRequire = createRequire(filename);
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { resolve, reject, promise }; };
function fixture(save) {
  const state = createSeed(), payment = goodsPayment(state), snapshots = [];
  const context = { module: { exports: {} }, process, setTimeout, require(name) {
    if (name === '../data/store') return { ...originalRequire(name), saveState() {
      snapshots.push(structuredClone(state)); return save ? save(snapshots.length) : Promise.resolve();
    } };
    return originalRequire(name);
  } };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  return { state, payment, snapshots, service: context.module.exports };
}

test('LFWin request waits for durable sending intent, response waits for second save, with exactly two snapshots', async () => {
  const intent = deferred(), response = deferred();
  const f = fixture(n => n === 1 ? intent.promise : response.promise);
  let calls = 0, completed = false;
  const pending = f.service.initiateLfwinPayment(f.state, f.payment.payNo, {}, {
    async createPayment() { calls++; assert.equal(f.snapshots[0].paymentLedger[0].metadata.lfwin.submissionState, 'sending'); return { orderid: 'remote' }; }
  }).then(value => { completed = true; return value; });
  await new Promise(setImmediate); assert.equal(calls, 0);
  intent.resolve(); await new Promise(setImmediate);
  assert.equal(calls, 1); assert.equal(completed, false); assert.equal(f.snapshots.length, 2);
  response.resolve(); assert.equal((await pending).ok, true);
  assert.equal(f.snapshots[1].paymentLedger[0].metadata.lfwin.submissionState, 'submitted');
});

test('failed intent persistence never contacts LFWin', async () => {
  const f = fixture(() => Promise.reject(Error('intent not durable')));
  let calls = 0;
  await assert.rejects(f.service.initiateLfwinPayment(f.state, f.payment.payNo, {}, { async createPayment() { calls++; } }), /intent not durable/);
  assert.equal(calls, 0);
});

test('paid query merges provider identity and settlement into one durable snapshot and duplicate query does not settle twice', async () => {
  const f = fixture(); f.payment.metadata.lfwin = { submissionState: 'unknown' };
  const client = { verifyNotification: () => true, queryPayment: async () => ({ mch_orderid: f.payment.payNo, orderid: 'remote', paystatus: '1', paymoney: f.payment.amount }) };
  const first = await f.service.queryLfwinPayment(f.state, f.payment.payNo, client);
  assert.equal(first.ok, true); assert.equal(f.snapshots.length, 1);
  const durable = f.snapshots[0], paid = durable.paymentLedger.find(p => p.payNo === f.payment.payNo);
  assert.equal(paid.status, 'paid'); assert.equal(paid.metadata.lfwin.providerOrderNo, 'remote');
  assert.equal(durable.orders.find(o => o.id === paid.orderId).status, 'paid');
  const stock = f.state.products.map(p => p.stock), logs = f.state.orderStatusLogs.length;
  assert.equal((await f.service.queryLfwinPayment(f.state, f.payment.payNo, client)).idempotent, true);
  assert.deepEqual(f.state.products.map(p => p.stock), stock); assert.equal(f.state.orderStatusLogs.length, logs);
  assert.equal(f.snapshots.length, 2);
});

test('pending query saves recovered identity once and subsequent unchanged query avoids saving', async () => {
  const f = fixture(); f.payment.metadata.lfwin = { submissionState: 'unknown' };
  const client = { queryPayment: async () => ({ mch_orderid: f.payment.payNo, orderid: 'remote', paystatus: '0' }) };
  assert.equal((await f.service.queryLfwinPayment(f.state, f.payment.payNo, client)).ok, true);
  assert.equal(f.snapshots.length, 1);
  await f.service.queryLfwinPayment(f.state, f.payment.payNo, client);
  assert.equal(f.snapshots.length, 1);
});
