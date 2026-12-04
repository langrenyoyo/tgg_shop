// Read-only: imports only the timing log module, never the business store.
const timing = require('../src/services/payment-timing');
const names = new Map([['--trace-id', 'traceId'], ['--pay-no', 'payNo'], ['--order-id', 'orderId'], ['--date', 'date'],
  ['--operation', 'operation'], ['--min-ms', 'minMs'], ['--limit', 'limit']]);
async function main() {
  const filters = {}; let json = false;
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === '--json') { json = true; continue; }
    if (arg === '--help') {
      console.log('node scripts/payment-timing-report.js [--pay-no PAY...] [--order-id TGG_...] [--trace-id UUID] [--date YYYY-MM-DD] [--operation payment.initiate] [--min-ms 1000] [--limit 50] [--json]');
      return;
    }
    if (!names.has(arg) || !process.argv[i + 1] || process.argv[i + 1].startsWith('--')) throw new Error('Invalid arguments; use --help');
    filters[names.get(arg)] = process.argv[++i];
  }
  const result = await timing.query(filters);
  if (json) { console.log(JSON.stringify(result, null, 2)); return; }
  console.log(`Matched ${result.matched}; showing latest ${result.rows.length}. Times: Asia/Shanghai. Durations: ms.`);
  for (const row of result.rows) {
    console.log('\n' + new Date(row.at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) + ' ' + row.operation
      + ' HTTP ' + row.status + ' total=' + row.totalMs + ' trace=' + row.traceId);
    if (row.orderId || row.payNo) console.log('order=' + (row.orderId || '-') + ' payment=' + (row.payNo || '-'));
    console.table(row.stages.map(stage => ({ stage: stage.stage, operation: stage.operation || '', driver: stage.driver || '',
      startMs: stage.offsetMs, durationMs: stage.durationMs, outcome: stage.outcome })));
    console.log('components=' + JSON.stringify(row.components));
  }
}
main().catch(error => { console.error(error.message === 'Invalid arguments; use --help' ? error.message : 'Cannot read payment timing logs: ' + (error.code || error.name)); process.exitCode = 1; });
