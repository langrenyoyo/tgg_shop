const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const labels = { rewarded: '激励视频', interstitial: '插屏', feed: '信息流', fallback: '切换信息流', FEED_NOT_COMPLETED: '信息流未完成配置的展示时长', FALLBACK_NOT_ALLOWED: '不能切换信息流', created: '创建成功', load_start: '开始加载', load_success: '加载成功',
  show_start: '请求展示', show_success: '展示调用成功', close: '关闭', error: 'SDK 错误', cancel: '取消', timeout: '超时', unsupported: '不支持',
  accepted: '服务端通过', rejected: '服务端拒绝', create: '创建', load: '加载', show: '展示', active: '播放',
  start: '开始签到', round: '获取本轮', begin: '开始步骤', step: '核对步骤', claim: '领取积分',
  release: '正式版', trial: '体验版', develop: '开发版',
  STEP_TOKEN_INVALID: '步骤令牌无效', STEP_TOO_EARLY: '观看时间不足', STEP_NOT_COMPLETED: '未完整观看', SIGNIN_BUSY: '同用户请求处理中',
  SESSION_CHANGED: '日期或会话变化', ATTEMPT_EXPIRED: '本轮已失效', STEP_ORDER_INVALID: '步骤顺序错误', ROUND_COOLDOWN: '轮间等待',
  VERIFIER_UNAVAILABLE: '核对服务暂不可用', RECEIPT_MISSING: '尚未确认完成', RECEIPT_REUSED: '完成凭据已使用',
  SIGNIN_REJECTED: '签到条件未满足', INTERNAL_ERROR: '内部处理失败', OK: '通过' };
const sdkErrors = { 1000: '广告服务暂不可用', 1001: '参数错误', 1002: '广告位无效', 1003: '广告内部错误', 1004: '暂无可展示广告',
  1005: '审核中', 1006: '审核未通过', 1007: '广告能力受限', 1008: '广告位已关闭',
  2001: '启动后展示受限', 2002: '展示间隔过短', 2003: '上一广告未完全关闭', 2004: '渲染失败', 2005: '页面已变化' };
const label = value => labels[value] || value || '—';
export function signinDiagnosticsPanel() {
  return `<section class="panel" data-signin-diagnostics><div class="panel-head"><h2>签到广告诊断</h2><span>手机端事件与服务端核对记录</span></div>
    <p class="note">手机端记录需要更新小程序后采集；历史缺失记录无法补录。手机端展示回调仅用于排查，不作为积分发放凭据。日志按容量轮换，最多保留约 6 MiB，每次显示最新 100 条。</p>
    <div class="config-form">
      <label>日期（北京时间）<input type="date" data-ad-filter="date"></label>
      <label>广告类型<select data-ad-filter="adType"><option value="">全部</option><option value="rewarded">激励视频</option><option value="interstitial">插屏</option><option value="feed">信息流</option></select></label>
      <label>记录来源<select data-ad-filter="source"><option value="">全部</option><option value="client">手机端</option><option value="server">服务端</option></select></label>
      <label>小程序版本<select data-ad-filter="envVersion"><option value="">全部</option><option value="release">正式版</option><option value="trial">体验版</option><option value="develop">开发版</option></select></label>
      <label>版本号<input data-ad-filter="appVersion" maxlength="40" placeholder="例如 1.0.0"></label>
      <label>用户标识<input data-ad-filter="userRef" maxlength="12" placeholder="日志内的匿名标识"></label>
      <label>签到会话<input data-ad-filter="sessionId" maxlength="100"></label>
      <label class="check"><input type="checkbox" data-ad-filter="errors">仅看异常</label>
    </div><button type="button" class="action" data-signin-diagnostics-query>查询 / 刷新</button>
    <div data-signin-diagnostic-results aria-live="polite"><p class="note">点击查询查看最近记录。</p></div></section>`;
}
export function renderSigninDiagnostics(result) {
  const rows = Array.isArray(result?.rows) ? result.rows : [];
  return `<p class="note">本次显示 ${rows.length} 条，当前保留日志中匹配 ${Number(result?.matched) || 0} 条。时间为北京时间。</p>
    <div class="table-wrap"><table><thead><tr><th>时间 / 来源</th><th>用户 / 会话</th><th>轮次 / 广告 / 步骤</th><th>阶段 / 事件</th><th>结果 / 错误码</th><th>版本 / 设备</th><th>耗时</th></tr></thead><tbody>${rows.map(row => {
      const at = new Date(row.at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
      const error = row.source === 'server' ? `${row.status} ${label(row.code)}` : row.errCode != null ? `${row.errCode} ${sdkErrors[row.errCode] || 'SDK 错误'}` : row.event === 'close' && row.adType === 'rewarded' ? row.isEnded ? '完整观看' : '未完整观看' : '—';
      return `<tr><td>${escape(at)}<br>${row.source === 'server' ? '服务端' : '手机端'}</td>
        <td>${escape(row.userRef)}<br><small>${escape(row.sessionId)}</small></td>
        <td>${escape(row.round ?? '—')} / ${escape(label(row.adType))}<br><small title="${escape(row.attemptId)}">${escape(row.stepId || '—')}</small></td>
        <td>${escape(label(row.action || row.phase))}<br>${escape(label(row.event))}</td><td>${escape(error)}</td>
        <td>${escape(label(row.envVersion))} ${escape(row.appVersion)}<br>${escape(row.platform)} ${escape(row.wechatVersion)}<br><small>SDK ${escape(row.sdkVersion || '—')}</small></td>
        <td>${escape(row.elapsedMs)} ms</td></tr>`;
    }).join('') || '<tr><td colspan="7">暂无匹配记录</td></tr>'}</tbody></table></div>`;
}
export function signinDiagnosticsClick(event, { api }) {
  const button = event.target.closest('[data-signin-diagnostics-query]');
  if (!button || button.disabled) return false;
  const panel = button.closest('[data-signin-diagnostics]'), target = panel.querySelector('[data-signin-diagnostic-results]');
  const filters = new URLSearchParams();
  panel.querySelectorAll('[data-ad-filter]').forEach(input => {
    const value = input.type === 'checkbox' ? input.checked ? '1' : '' : input.value.trim();
    if (value) filters.set(input.dataset.adFilter, value);
  });
  button.disabled = true;
  target.textContent = '正在查询…';
  api('/api/admin/coin-signin/ad-events?' + filters).then(result => {
    if (panel.isConnected) target.innerHTML = renderSigninDiagnostics(result);
  }).catch(error => { if (panel.isConnected) target.textContent = error.message || '查询失败，请重试'; })
    .finally(() => { button.disabled = false; });
  return true;
}
