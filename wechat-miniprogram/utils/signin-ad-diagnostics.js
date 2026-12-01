const { request } = require('./api');
let owner = '', pending = [], sending = false, timer, retryTimer, serial = 0;
function sameOwner(id) { return id && wx.getStorageSync('tgg_user')?.id === id && Boolean(wx.getStorageSync('tgg_token')); }
function reset(id) {
  if (owner === id) return;
  owner = id; pending = []; clearTimeout(timer); clearTimeout(retryTimer);
}
function metadata() {
  let app = {}, device = {}, system = {};
  try { app = wx.getAccountInfoSync?.().miniProgram || {}; } catch {}
  try { device = wx.getDeviceInfo?.() || {}; } catch {}
  try { system = wx.getAppBaseInfo?.() || wx.getSystemInfoSync?.() || {}; } catch {}
  return { envVersion: app.envVersion || '', appVersion: app.version || '', platform: device.platform || system.platform || '',
    sdkVersion: system.SDKVersion || '', wechatVersion: system.version || '' };
}
async function flush(allowRetry = true) {
  clearTimeout(timer);
  if (sending || !pending.length) return;
  if (!sameOwner(owner)) { reset(''); return; }
  const first = pending[0], batch = pending.filter(item => item.token === first.token).slice(0, 32), sendingOwner = owner;
  sending = true;
  let success = false;
  try {
    await request('/api/coin-signin/ad-events', { method: 'POST', authRequired: true, timeout: 5000,
      data: { diagnosticToken: first.token, metadata: first.metadata, events: batch.map(item => item.event) } });
    success = true;
    if (owner === sendingOwner) {
      const ids = new Set(batch.map(item => item.id)); pending = pending.filter(item => !ids.has(item.id));
    }
  } catch { /* Keep a bounded queue; a diagnostic failure must never affect rewards. */ }
  finally { sending = false; }
  if (!sameOwner(owner)) { reset(''); return; }
  if (pending.length && (success || owner !== sendingOwner)) timer = setTimeout(() => flush(), 200);
  else if (pending.length && allowRetry) { clearTimeout(retryTimer); retryTimer = setTimeout(() => flush(false), 1500); }
}
function createSigninAdReporter(diagnosticToken, userId) {
  if (!diagnosticToken || !sameOwner(userId)) return undefined;
  reset(userId);
  const info = metadata();
  return event => {
    if (!sameOwner(userId) || owner !== userId) return;
    pending.push({ id: ++serial, token: diagnosticToken, metadata: info, event });
    if (pending.length > 64) pending.splice(0, pending.length - 64);
    clearTimeout(timer);
    if (['close', 'error', 'cancel', 'timeout', 'unsupported'].includes(event.event)) void flush();
    else timer = setTimeout(() => flush(), 200);
  };
}
module.exports = { createSigninAdReporter };
