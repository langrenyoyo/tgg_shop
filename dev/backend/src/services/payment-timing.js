const { AsyncLocalStorage } = require('node:async_hooks');
const { performance } = require('node:perf_hooks');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const scopes = new AsyncLocalStorage();
const safeId = value => typeof value === 'string' && /^[a-zA-Z0-9:_-]{1,100}$/.test(value) ? value : '';
const STAGES = new Map([
  ['purchase.eligibility', 'application'], ['pospal.customer_lookup', 'pospal'],
  ['database.save', 'database'], ['lfwin.request', 'lfwin'],
  ['lfwin.sign', 'application'], ['lfwin.validate', 'application']
]);
const LF_PATHS = new Map([
  ['/payapi/mini/wxpay', 'mini_pay'], ['/payapi/pay/qrcode', 'qrcode_pay'], ['/payapi/trade/h5', 'h5_pay'],
  ['/payapi/trade/alipay', 'alipay_pay'], ['/payapi/pay/query_order', 'query'], ['/payapi/pay/close_order', 'close'],
  ['/payapi/pay/refund_order', 'refund'], ['/payapi/pay/query_refund', 'query_refund']
]);
function operation(req, url) {
  if (req.method !== 'POST') return '';
  if (url.pathname === '/api/orders') return 'order.create';
  if (/^\/api\/orders\/[^/]+\/payments$/.test(url.pathname)) return 'payment.create';
  if (/^\/api\/payments\/[^/]+\/lfwin$/.test(url.pathname)) return 'payment.initiate';
  if (/^\/api\/payments\/[^/]+\/lfwin\/query$/.test(url.pathname)) return 'payment.query';
  if (/^\/api\/payments\/[^/]+\/lfwin\/close$/.test(url.pathname)) return 'payment.close';
  if (url.pathname === '/api/payment-providers/lfwin/notify') return 'payment.notify';
  return '';
}
function bind(input = {}) {
  const scope = scopes.getStore();
  if (!scope || scope.closed) return;
  for (const key of ['orderId', 'payNo']) { const value = safeId(input[key]); if (value) scope[key] = value; }
}
function recordStatus(status) {
  const scope = scopes.getStore();
  if (scope && Number.isInteger(status) && status >= 100 && status <= 599) scope.status = status;
}
const round = n => Math.max(0, Math.round(n * 100) / 100);
function fields(meta = {}) {
  const result = {};
  if (['pg', 'sqlite', 'json', 'memory'].includes(meta.driver)) result.driver = meta.driver;
  if (LF_PATHS.has(meta.path)) result.operation = LF_PATHS.get(meta.path);
  return result;
}
function start(stage, meta) {
  const scope = scopes.getStore();
  if (!scope || scope.closed || !STAGES.has(stage) || scope.stages.length >= 256) return null;
  const now = performance.now();
  const row = { stage, category: STAGES.get(stage), offsetMs: round(now - scope.started), durationMs: 0, outcome: 'pending', ...fields(meta) };
  scope.stages.push(row);
  return outcome => { row.durationMs = round(performance.now() - now); row.outcome = outcome; };
}
// Keep sync functions sync; preserve the original rejection and return values.
function measureSync(stage, work, meta) {
  const finish = start(stage, meta);
  if (!finish) return work();
  try { const result = work(); finish(result?.ok === false ? 'rejected' : 'ok'); return result; }
  catch (error) { finish('error'); throw error; }
}
function measure(stage, work, meta) {
  const finish = start(stage, meta);
  if (!finish) return work();
  try {
    return Promise.resolve(work()).then(result => { finish(result?.ok === false ? 'rejected' : 'ok'); return result; }, error => { finish('error'); throw error; });
  } catch (error) { finish('error'); throw error; }
}
function unionMs(rows) {
  const ranges = rows.filter(row => row.outcome !== 'pending').map(row => [row.offsetMs, row.offsetMs + row.durationMs]).sort((a, b) => a[0] - b[0]);
  let total = 0, end = 0;
  for (const [a, b] of ranges) { total += Math.max(0, b - Math.max(a, end)); end = Math.max(end, b); }
  return round(total);
}
function summarize(scope) {
  const components = {};
  for (const category of ['pospal', 'database', 'lfwin']) {
    const rows = scope.stages.filter(row => row.category === category);
    components[category] = { count: rows.length, elapsedMs: unionMs(rows), errors: rows.filter(row => row.outcome === 'error' || row.outcome === 'rejected').length };
  }
  return components;
}
function createLog({ directory = process.env.TGG_PAYMENT_TIMING_LOG_DIR || path.resolve(__dirname, '../../data/payment-timing-logs'), maxBytes = 2 * 1024 * 1024 } = {}) {
  let tail = Promise.resolve(), queued = 0, lastWarning = 0;
  const file = n => path.join(directory, n ? `requests.jsonl.${n}` : 'requests.jsonl');
  const serialize = fn => { const job = tail.then(fn); tail = job.catch(() => {}); return job; };
  async function append(row) {
    if (queued >= 256) return false;
    queued++;
    try {
      return await serialize(async () => {
        const text = JSON.stringify(row) + '\n';
        if (Buffer.byteLength(text) > maxBytes) return false;
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        const size = await fs.stat(file(0)).then(s => s.size, e => { if (e.code === 'ENOENT') return 0; throw e; });
        if (size + Buffer.byteLength(text) > maxBytes) {
          await fs.rm(file(2), { force: true });
          for (const n of [1, 0]) await fs.rename(file(n), file(n + 1)).catch(e => { if (e.code !== 'ENOENT') throw e; });
        }
        await fs.appendFile(file(0), text, { mode: 0o600 });
        return true;
      });
    } catch {
      if (Date.now() - lastWarning > 60000) { lastWarning = Date.now(); console.warn('[payment-timing] storage unavailable'); }
      return false;
    } finally { queued--; }
  }
  async function query(filters = {}) {
    return serialize(async () => {
      const rows = [];
      for (const n of [2, 1, 0]) {
        let text;
        try { text = await fs.readFile(file(n), 'utf8'); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        for (const line of text.split('\n')) {
          try {
            const row = JSON.parse(line);
            if (['traceId', 'payNo', 'orderId', 'operation'].some(key => filters[key] && row[key] !== filters[key])) continue;
            if (filters.date && new Date(Date.parse(row.at) + 8 * 3600000).toISOString().slice(0, 10) !== filters.date) continue;
            if (Number(filters.minMs) > row.totalMs) continue;
            rows.push(row);
          } catch { /* A partial final line is not a complete diagnostic record. */ }
        }
      }
      const limit = Math.min(200, Math.max(1, Math.floor(Number(filters.limit) || 50)));
      return { rows: rows.slice(-limit).reverse(), matched: rows.length, limit };
    });
  }
  return { append, query, flush: () => tail };
}
const log = createLog();
async function run(req, res, url, work, sink = log) {
  const name = operation(req, url);
  if (!name) return work();
  const scope = { traceId: crypto.randomUUID(), at: new Date().toISOString(), operation: name, started: performance.now(), status: 0, stages: [], closed: false };
  res.setHeader?.('X-Payment-Trace-Id', scope.traceId);
  return scopes.run(scope, async () => {
    let failed = false;
    try { return await work(); }
    catch (error) {
      failed = true;
      const status = Number(error?.status || error?.statusCode);
      scope.status = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
      throw error;
    }
    finally {
      scope.closed = true;
      const totalMs = round(performance.now() - scope.started);
      const row = { at: scope.at, traceId: scope.traceId, operation: name, status: scope.status || 404,
        outcome: failed ? 'error' : (scope.status || 404) >= 400 ? 'rejected' : 'ok', totalMs, components: summarize(scope), stages: scope.stages.map(stage => ({ ...stage })),
        ...(scope.orderId ? { orderId: scope.orderId } : {}), ...(scope.payNo ? { payNo: scope.payNo } : {}) };
      // No saveState, no payment metadata, and no awaited diagnostic I/O on the payment path.
      try { Promise.resolve(sink.append(row)).catch(() => {}); } catch { /* Logging cannot change a payment result. */ }
    }
  });
}
module.exports = { run, measure, measureSync, bind, recordStatus, createLog, query: log.query, flush: log.flush };
