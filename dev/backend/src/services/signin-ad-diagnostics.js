const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { authSecret } = require('../config/runtime-safety');
const EVENTS = new Set(['created', 'load_start', 'load_success', 'show_start', 'show_success', 'close', 'error', 'cancel', 'timeout', 'unsupported']);
const PHASES = new Set(['create', 'load', 'show', 'active']);
const safeId = value => typeof value === 'string' && /^[a-zA-Z0-9:_-]{1,100}$/.test(value) ? value : '';
const version = value => typeof value === 'string' && /^[a-zA-Z0-9._-]{1,40}$/.test(value) ? value : '';
const userRef = value => crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
const signature = payload => crypto.createHmac('sha256', authSecret()).update('tgg:signin-ad-diagnostic:v1:' + payload).digest('base64url');
function issueToken(context, now = Date.now()) {
  if (!authSecret()) return '';
  const payload = Buffer.from(JSON.stringify({ ...context, issuedAt: now, expiresAt: now + 86400000 })).toString('base64url');
  return payload + '.' + signature(payload);
}
function verifyToken(token, userId, now = Date.now()) {
  if (!authSecret() || typeof token !== 'string' || token.length > 2048 || !/^[\w-]+\.[\w-]+$/.test(token)) return null;
  const [payload, supplied] = token.split('.'), expected = signature(payload);
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) return null;
  try {
    const c = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return c.userId === userId && Number.isFinite(c.issuedAt) && c.issuedAt <= now + 60000 && c.expiresAt > now ? c : null;
  } catch { return null; }
}
function metadata(input = {}) {
  input ||= {};
  return { envVersion: ['develop', 'trial', 'release'].includes(input.envVersion) ? input.envVersion : '',
    appVersion: version(input.appVersion), sdkVersion: version(input.sdkVersion), wechatVersion: version(input.wechatVersion),
    platform: ['android', 'ios', 'devtools', 'windows', 'mac'].includes(input.platform) ? input.platform : '' };
}
// Three rotating files, at most 6 MiB in total. No tokens, request bodies or PII.
function createLog({ directory = process.env.TGG_SIGNIN_AD_LOG_DIR || path.resolve(__dirname, '../../data/signin-ad-logs'), maxBytes = 2 * 1024 * 1024 } = {}) {
  let tail = Promise.resolve(), pending = 0, lastWarning = 0;
  const file = n => path.join(directory, n ? `events.jsonl.${n}` : 'events.jsonl');
  function serialized(fn) { const job = tail.then(fn); tail = job.catch(() => {}); return job; }
  async function append(rows) {
    if (pending >= 256) return false;
    pending++;
    try {
      return await serialized(async () => {
        const text = rows.map(row => JSON.stringify(row) + '\n').join('');
        if (!text || Buffer.byteLength(text) > maxBytes) return false;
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
      if (Date.now() - lastWarning > 60000) { lastWarning = Date.now(); console.warn('[signin-ad-diagnostics] storage unavailable'); }
      return false;
    } finally { pending--; }
  }
  async function query(filters = {}) {
    return serialized(async () => {
      const rows = [];
      for (const n of [2, 1, 0]) {
        let text;
        try { text = await fs.readFile(file(n), 'utf8'); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
        for (const line of text.split('\n')) {
          try {
            const row = JSON.parse(line);
            if (filters.date && new Date(Date.parse(row.at) + 8 * 3600000).toISOString().slice(0, 10) !== filters.date) continue;
            if (['source', 'adType', 'userRef', 'sessionId', 'appVersion', 'envVersion'].some(key => filters[key] && row[key] !== filters[key])) continue;
            if (filters.errors === '1' && !['error', 'timeout', 'unsupported'].includes(row.event) && !(row.status >= 400) && !(row.event === 'close' && row.adType === 'rewarded' && row.isEnded === false)) continue;
            rows.push(row);
          } catch { /* Ignore a partial final line after an interrupted write. */ }
        }
      }
      const limit = Math.min(200, Math.max(1, Number(filters.limit) || 100));
      return { rows: rows.slice(-limit).reverse(), matched: rows.length, limit, bounded: true };
    });
  }
  async function accept(userId, input, now = Date.now()) {
    const context = verifyToken(input?.diagnosticToken, userId, now);
    if (!context) return { ok: false, status: 403, error: '广告诊断上下文无效或已过期' };
    const events = input?.events;
    if (!Array.isArray(events) || !events.length || events.length > 32 || events.some(e => !e || !EVENTS.has(e.event)
      || !PHASES.has(e.phase) || !Number.isSafeInteger(e.elapsedMs) || e.elapsedMs < 0 || e.elapsedMs > 86400000
      || e.errCode != null && (!Number.isSafeInteger(e.errCode) || Math.abs(e.errCode) > 1000000)
      || e.isEnded != null && typeof e.isEnded !== 'boolean')) return { ok: false, status: 400, error: '广告诊断事件格式无效' };
    const rows = events.map(e => ({ at: new Date(now).toISOString(), source: 'client', userRef: userRef(userId),
      sessionId: context.sessionId, attemptId: context.attemptId, stepId: context.stepId, adType: context.adType,
      adUnitId: context.adUnitId, round: context.round, ...metadata(input.metadata), event: e.event, phase: e.phase,
      elapsedMs: e.elapsedMs, errCode: e.errCode ?? null, ...(typeof e.isEnded === 'boolean' ? { isEnded: e.isEnded } : {}) }));
    return await append(rows) ? { ok: true, accepted: rows.length } : { ok: false, status: 503, error: '广告诊断暂不可用' };
  }
  async function server(state, user, action, input, result, elapsedMs) {
    try {
      const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
      const session = state.coinSignin?.sessions.find(s => s.userId === user.id && (input?.sessionId ? s.id === input.sessionId : s.date === today));
      const attempt = session?.attempt && session.attempt.id === input?.attemptId ? session.attempt : null;
      const step = attempt?.steps.find(s => s.id === input?.stepId);
      return append([{ at: new Date().toISOString(), source: 'server', userRef: userRef(user.id), action,
        event: result.ok ? 'accepted' : 'rejected', status: result.ok ? 200 : result.status || 500,
        code: result.ok ? 'OK' : safeId(result.code) || (result.status >= 500 ? 'INTERNAL_ERROR' : 'SIGNIN_REJECTED'), elapsedMs: Math.max(0, elapsedMs),
        sessionId: session?.id || '', attemptId: attempt?.id || '', stepId: step?.id || '', adType: step?.feedFallback ? 'feed' : step?.type || '',
        round: session ? session.completedRounds + (attempt?.completed ? 0 : 1) : null,
        completedRounds: session?.completedRounds ?? null, nextStep: attempt?.nextStep ?? null }]);
    } catch { return false; }
  }
  return { accept, server, query };
}
module.exports = { issueToken, verifyToken, createLog, ...createLog() };
