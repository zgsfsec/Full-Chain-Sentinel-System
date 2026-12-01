const paths = {
  shield: '<path d="M12 3 4 6v6c0 5 8 9 8 9s8-4 8-9V6Z"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>',
  chevron: '<path d="m8 10 4 4 4-4"/>',
  left: '<path d="m12 5-7 7 7 7M5 12h14"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  robot: '<rect x="4" y="7" width="16" height="13" rx="4"/><path d="M12 7V3M10 3h4M8 12v3M16 12v3M2 11v5M22 11v5"/>',
  branch: '<rect x="9" y="2" width="6" height="6" rx="1"/><rect x="2" y="16" width="6" height="6" rx="1"/><rect x="16" y="16" width="6" height="6" rx="1"/><path d="M12 8v4M5 16v-4h14v4"/>',
  settings: '<path d="m10 3-1 3-3 1-3 3 2 2-2 3 3 3 3-1 1 4h4l1-4 3 1 3-3-2-3 2-2-3-3-3-1-1-3Z"/><circle cx="12" cy="12" r="3"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5 19 19M5 19l1.5-1.5M17.5 6.5 19 5"/>',
  refresh: '<path d="M20 8a8 8 0 1 0 0 8M20 3v5h-5"/>',
  file: '<path d="M14 3H5v18h14V8Zm0 0v5h5M8 12h8M8 16h5"/>',
  paperclip: '<path d="m8 13 7-7a3 3 0 0 1 4 4L9 20a5 5 0 0 1-7-7L13 2M6 15l9-9"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8" cy="8" r="1"/><path d="m3 17 5-5 5 5 3-3 5 5"/>',
  arrow: '<path d="M12 20V4m-6 6 6-6 6 6"/>',
  pause: '<path d="M8 5v14M16 5v14"/>',
  play: '<path d="m8 4 12 8-12 8Z"/>',
  terminal: '<path d="m5 6 6 6-6 6M13 18h6"/>',
  bell: '<path d="M5 17h14l-2-3V9a5 5 0 0 0-10 0v5ZM10 21h4"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
};
const icon = (name, className = '') => `<svg viewBox="0 0 24 24" aria-hidden="true" class="${className}">${paths[name] || paths.target}</svg>`;
const layout = document.body.dataset.layout || 'a';
const designs = {
  a: { title: '标题栏入口', file: 'a-header.html', note: '目标状态移入对话标题栏，详情按需打开；对话保持完整宽度和高度。', extra: '推荐：以阅读和对话为主', panel: 'goal-drawer' },
  b: { title: '右侧目标栏', file: 'b-sidebar.html', note: '目标移到右侧，可常驻查看进度，也可一键收成窄工具栏。', extra: '适合：长任务中持续关注进度', panel: 'side-goal' },
  c: { title: '输入区折叠', file: 'c-composer.html', note: '状态合并到输入区的持续目标按钮，点击向上展开，离开即可收起。', extra: '适合：希望界面尽量安静', panel: 'goal-popover' },
};
let state = 'completed';
let roundLimit = 5;
let roundsUsed = 0;
let detailOpen = layout === 'b' && window.innerWidth > 620;
let lastTrigger;
let toastTimer;
const objective = '对已完成的 nps 服务端源码审计成果做攻击链串联与遗漏面复核，输出可支撑红队报告与修复排序的攻击路径分析。';
const stateText = () => ({ completed: '已完成', active: '运行中', paused: '已暂停', cleared: '未设置' })[state];

function trigger() {
  if (state === 'cleared') return `<button class="goal-trigger new-goal-entry" data-action="new">${icon('target')}持续目标${icon('plus', 'chevron')}</button>`;
  return `<button class="goal-trigger" data-action="toggle" aria-expanded="${detailOpen}" aria-controls="goal-details">${icon('target')}<span>持续目标</span><span class="trigger-divider"></span><span class="trigger-status"><i class="dot"></i>${stateText()}</span>${layout === 'a' ? '<small>2 条发现</small>' : ''}${icon('chevron', 'chevron')}</button>`;
}

function detail() {
  const isActive = state === 'active';
  const isPaused = state === 'paused';
  return `<section id="goal-details" class="goal-detail ${designs[layout].panel}" aria-label="持续目标详情" ${detailOpen && state !== 'cleared' ? '' : 'hidden'} ${layout === 'a' ? 'role="dialog" aria-modal="true" tabindex="-1"' : ''}>
    <header class="detail-heading">${icon('target')}<h2>持续目标</h2><button class="icon-button" data-action="close" aria-label="收起目标详情">${icon(layout === 'b' ? 'chevron' : 'close')}</button></header>
    <div class="detail-scroll">
      <div class="detail-title-line"><span>nps 服务端源码审计</span><span class="status-tag"><i class="dot"></i>${stateText()}</span></div>
      <p class="objective">${objective}</p>
      <dl class="goal-metrics">
        <div><dt>自动续跑</dt><dd>${roundsUsed} <small>/ ${roundLimit} 轮</small></dd></div>
        <div><dt>执行耗时</dt><dd>16m <small>10s</small></dd></div>
        <div><dt>主代理用量</dt><dd>9.3M <small>Token</small></dd></div>
        <div><dt>中枢发现</dt><dd>2 <small>条</small></dd></div>
      </dl>
      ${isPaused ? '<div class="progress-note">操作员已暂停。保留当前进度，继续后从未完成项开始。</div>' : ''}
      <section class="detail-section"><h3>${isActive ? '当前进度' : '已完成'}</h3><ul class="checklist"><li>${icon('check')}<span>核对已有专项结论，完成攻击路径串联</span></li><li>${icon('check')}<span>复核安装配置与客户端密钥风险</span></li><li>${icon('check')}<span>${isActive ? '已整理证据，正在复核报告引用' : '补充 2 条发现，证据已归档'}</span></li></ul></section>
      ${layout !== 'c' ? `<section class="detail-section"><h3>验收标准</h3><ul class="checklist"><li>${icon('check')}<span>每条攻击路径有可追溯的证据</span></li><li>${icon('check')}<span>修复优先级与影响范围逐条对应</span></li></ul></section>` : ''}
      <section class="detail-section"><h3>${isActive ? '接下来' : '最近一轮'}</h3><div class="progress-note">${isActive ? '验证报告引用与归档证据是否一致，确认后提交最终结论。' : '保留已有专项结论，补充配置与密钥风险；相关记录已完成去重。'}</div></section>
      ${layout !== 'c' ? '<section class="detail-section"><h3>执行记录</h3><div class="round"><strong>初始运行</strong><p>22:20:39 开始 · 16m10s · 28 次工具调用</p><p>完成攻击路径复核与证据整理。</p></div></section>' : ''}
    </div>
    <footer class="detail-footer">${isActive ? `<button class="button" data-action="pause">${icon('pause')}暂停目标</button>` : isPaused ? `<button class="button primary" data-action="resume">${icon('play')}继续 +3 轮</button>` : '<span class="status-tag">全部验收已完成</span>'}<button class="button secondary" data-action="clear">清除目标</button></footer>
  </section>`;
}

const sessions = [
  'nps 默认凭据与无凭据接入', 'nps 中枢记录质量复核', 'nps 服务端攻击链串联',
  'nps bridge 协议与认证', 'nps 服务端密码学凭据', 'nps 服务端 Web 端审计', 'nps 服务端逻辑漏洞复核',
];
document.body.innerHTML = `
  <header class="preview-bar">
    <div class="preview-label">持续目标 · 布局预览<small>独立 HTML</small></div>
    <nav class="versions" aria-label="预览方案">${Object.entries(designs).map(([key, value]) => `<a href="${value.file}" class="${layout === key ? 'active' : ''}" ${layout === key ? 'aria-current="page"' : ''}><span class="letter">${key.toUpperCase()}</span>${value.title}${key === 'a' ? '（推荐）' : ''}</a>`).join('')}</nav>
    <div class="preview-controls"><label for="demo-state">模拟目标状态</label><select id="demo-state" aria-label="模拟目标状态"><option value="completed">已完成</option><option value="active">运行中</option><option value="paused">已暂停</option></select><button class="icon-button" data-action="reset" aria-label="重置预览" title="重置预览">${icon('refresh')}</button></div>
  </header>
  <div class="design-note"><strong>${designs[layout].note}</strong><span class="second-note">${designs[layout].extra}</span></div>
  <div class="app layout-${layout}" data-state="completed">
    <aside class="sidebar" aria-label="会话列表">
      <div class="brand"><span class="brandmark">${icon('shield')}</span>全链哨兵<button class="icon-button" data-action="sidebar" aria-label="收起会话栏">${icon('menu')}</button></div>
      <div class="sidebar-body"><div class="back">${icon('left')}全部功能</div><div class="session-title">会话<span>23</span><button class="plus" data-toast="当前为布局预览，不会新建真实会话" aria-label="新建会话">${icon('plus')}</button></div><div class="search">${icon('search')}搜索会话</div><div class="group-title">${icon('chevron')}对话<span>1</span></div><div class="session-item"><i class="dot gray"></i><span>hello，你好</span></div><div class="group-title">${icon('chevron')}渗透测试<span>11</span></div><div class="group-title">${icon('chevron')}nps_Server<span>11</span></div>${sessions.map((text, i) => `<div class="session-item ${i === 2 ? 'active' : ''}"><i class="dot"></i><span>${text}</span></div>`).join('')}</div>
      <div class="sidebar-foot"><i class="dot"></i>已连接<span>v2.3.6</span></div>
    </aside>
    <main class="workspace">
      <header class="topbar"><button class="project-picker" data-toast="预览项目：nps"><i class="dot"></i>nps${icon('chevron')}</button><span class="top-divider"></span><strong>对话</strong><span class="mode-tag">自动执行</span><div class="top-right"><button class="link-button" data-toast="当前为布局预览">${icon('branch')} 工作链路</button><button class="icon-button" data-toast="预览采用当前浅色主题" aria-label="主题">${icon('sun')}</button><span class="connected"><i class="dot"></i>已连接</span><span class="language">EN</span><span class="avatar">A</span><span class="admin-label">admin</span></div></header>
      <section class="chat-panel" aria-label="对话工作区">
        <header class="chat-heading"><h1>对话</h1><span class="conversation-name">nps 服务端攻击链串联与遗漏面复核</span><div class="header-slot">${layout === 'a' ? trigger() : ''}</div></header>
        <div class="toolbar"><div class="segmented"><span>审批模式</span><span>AI 审批</span><span class="selected">自动执行</span></div><span><span class="toolbar-label">主模型</span><strong>minimax</strong>⌄</span><span><span class="toolbar-label">思考</span>关闭⌄</span><span>其他⌄</span><span>未标记⌄</span><span class="preset">源码审计 Agent</span></div>
        <div class="chat-layout">
          <div class="conversation">
            <div class="transcript" tabindex="0" aria-label="对话内容">
              <div class="message user-message"><div class="user-bubble">请把已完成的审计成果串联起来，复核遗漏面，并按影响范围给出修复优先级。</div></div>
              <article class="message"><div class="message-meta"><span class="assistant-mark">${icon('robot')}</span>源码审计 Agent<span>22:36</span></div><h2>攻击链复核已完成</h2><p>已核对现有专项结论，串联认证、协议接入与配置权限三个方向的证据，相关结论已整理到报告。</p><h2>核心结论</h2><ul><li><strong>默认配置下存在两条零凭据链路。</strong>管理端鉴权与 bridge 协议接入的证据已分别核对，影响范围与修复建议已逐项对应。</li><li><strong>优先处理可能影响全局服务的路径。</strong>关键调用位于 <code>server/proxy/http.go:68</code>，报告已补充触发条件与部署影响。</li><li>既有专项结论未被推翻；当前证据不支持扩大到任意文件读取或跨用户越权。</li></ul><h2>本轮新增 2 条发现</h2><table class="findings"><thead><tr><th>记录</th><th>发现</th><th>等级</th></tr></thead><tbody><tr><td><code>NPS-0023</code></td><td>安装配置权限过宽</td><td><span class="severity">High / 7.3</span></td></tr><tr><td><code>NPS-0025</code></td><td>客户端密钥可预测</td><td><span class="severity">High / 7.4</span></td></tr></tbody></table><p>关联证据已归档；同根因记录已合并，报告中保留统一描述与修复建议。</p><div class="message-time">22:36:49</div><div class="result-mark">${icon('check')}<span>目标完成，结果已保留</span></div></article>
            </div>
            <div class="composer-wrap"><div class="composer"><div class="composer-tools">${layout === 'c' ? `<span class="composer-goal-slot">${trigger()}</span>` : ''}<button class="tool" data-toast="当前为布局预览">${icon('branch')}工作链路</button><button class="tool selected" data-toast="当前预设：源码审计 Agent">${icon('robot')}源码审计 Agent</button>${layout !== 'c' ? `<button class="tool" data-action="toggle" aria-controls="goal-details">${icon('target')}持续目标</button>` : ''}<button class="tool optional-tool" data-toast="当前为布局预览">${icon('file')}业务建模</button><button class="tool optional-tool" data-toast="其他工具已收起">${icon('more')}其他</button></div><textarea aria-label="消息内容" placeholder="继续追问审计结论，或输入新的需求…"></textarea><div class="composer-bottom"><button data-toast="预览不上传文件">${icon('image')}图片</button><button data-toast="预览不上传文件">${icon('paperclip')}附件</button><button data-toast="通知已在预览中开启">${icon('bell')}通知</button><button class="send-button" data-action="send">${icon('arrow')}发送</button></div>${layout === 'c' ? detail() : ''}</div><div class="session-stats"><span>空闲 · Token 输入 517.2k / 输出 148.8k</span><span>Enter 发送 / Shift + Enter 换行</span></div></div>
          </div>
          ${layout === 'b' ? `<aside class="right-rail" aria-label="工作区工具"><button class="rail-trigger" data-action="toggle" aria-expanded="${detailOpen}" aria-controls="goal-details" title="展开或收起持续目标">${icon('target')}<span>持续目标</span><i class="dot"></i></button><button class="icon-button" data-toast="文件面板预览" aria-label="文件">${icon('file')}</button><button class="icon-button" data-toast="终端面板预览" aria-label="终端">${icon('terminal')}</button></aside>${detail()}` : ''}
        </div>
        ${layout === 'a' ? `<button class="drawer-backdrop" data-action="close" aria-label="关闭目标详情" hidden></button>${detail()}` : ''}
      </section>
    </main>
  </div>
  <dialog id="clear-dialog" aria-labelledby="clear-title"><h2 id="clear-title">清除持续目标？</h2><p>本预览只演示交互，不影响项目和真实目标。清除后可以通过右上角“重置预览”恢复。</p><div class="dialog-actions"><button class="button" data-action="cancel-clear">取消</button><button class="button danger" data-action="confirm-clear">清除目标</button></div></dialog>
  <div class="toast" role="status" hidden></div>`;

function showToast(message) {
  const toast = document.querySelector('.toast');
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 2400);
}

function renderGoal() {
  document.querySelector('.app').dataset.state = state;
  document.querySelector('#goal-details')?.remove();
  const container = layout === 'a' ? document.querySelector('.chat-panel') : layout === 'b' ? document.querySelector('.chat-layout') : document.querySelector('.composer');
  container.insertAdjacentHTML('beforeend', detail());
  if (layout === 'a') document.querySelector('.header-slot').innerHTML = trigger();
  if (layout === 'c') document.querySelector('.composer-goal-slot').innerHTML = trigger();
  if (layout === 'b') {
    const rail = document.querySelector('.rail-trigger');
    rail.setAttribute('aria-expanded', String(detailOpen));
    rail.querySelector('.dot').style.background = state === 'cleared' ? '#b6becb' : '';
  }
  const backdrop = document.querySelector('.drawer-backdrop');
  if (backdrop) backdrop.hidden = !detailOpen || state === 'cleared';
  const result = document.querySelector('.result-mark');
  result.hidden = state !== 'completed';
  document.querySelector('.transcript').inert = layout === 'a' && detailOpen;
  document.querySelectorAll('[data-action="toggle"]').forEach((button) => button.setAttribute('aria-expanded', String(detailOpen)));
  if (layout === 'a' && detailOpen) document.querySelector('#goal-details').focus({ preventScroll: true });
}

function closeDetail() {
  detailOpen = false;
  renderGoal();
  if (lastTrigger?.isConnected) lastTrigger.focus({ preventScroll: true });
  else document.querySelector('[data-action="toggle"]')?.focus({ preventScroll: true });
}

document.addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (button?.dataset.toast) showToast(button.dataset.toast);
  if (!button?.dataset.action) {
    if (layout === 'c' && detailOpen && !event.target.closest('.goal-popover, .composer-goal-slot')) closeDetail();
    return;
  }
  const action = button.dataset.action;
  if (action === 'toggle') {
    if (state === 'cleared') { showToast('请先通过右上角重置预览，恢复示例目标'); return; }
    lastTrigger = button;
    detailOpen = !detailOpen;
    renderGoal();
  }
  if (action === 'close') closeDetail();
  if (action === 'pause' || action === 'resume') {
    if (action === 'resume') { roundLimit += 3; roundsUsed += 1; }
    state = action === 'pause' ? 'paused' : 'active';
    document.querySelector('#demo-state').value = state;
    renderGoal();
    showToast(action === 'pause' ? '已演示暂停，进度已保留' : '已演示恢复，追加 3 轮');
  }
  if (action === 'clear') document.querySelector('#clear-dialog').showModal();
  if (action === 'cancel-clear') document.querySelector('#clear-dialog').close();
  if (action === 'confirm-clear') {
    document.querySelector('#clear-dialog').close();
    state = 'cleared'; detailOpen = false; renderGoal();
    showToast('示例目标已清除，可通过右上角重置');
  }
  if (action === 'new') showToast('当前为布局预览，点击右上角重置可恢复示例');
  if (action === 'reset') {
    state = 'completed'; detailOpen = layout === 'b' && window.innerWidth > 620;
    roundLimit = 5; roundsUsed = 0;
    document.querySelector('#demo-state').value = state;
    renderGoal(); showToast('预览已重置');
  }
  if (action === 'sidebar') {
    showToast('当前主要比较持续目标的位置，会话栏沿用现有布局');
  }
  if (action === 'send') {
    const textarea = document.querySelector('textarea');
    if (!textarea.value.trim()) { textarea.focus(); return; }
    const message = document.createElement('div');
    message.className = 'message user-message';
    const bubble = document.createElement('div');
    bubble.className = 'user-bubble'; bubble.textContent = textarea.value.trim(); message.append(bubble);
    const transcript = document.querySelector('.transcript');
    transcript.append(message); textarea.value = ''; transcript.scrollTop = transcript.scrollHeight;
    showToast('仅追加预览消息，不调用模型');
  }
});
document.querySelector('#demo-state').addEventListener('change', (event) => { state = event.target.value; roundsUsed = state === 'active' ? 1 : 0; roundLimit = 5; renderGoal(); });
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && detailOpen && !document.querySelector('dialog').open) closeDetail();
  if (event.key === 'Enter' && !event.shiftKey && event.target.matches('textarea') && !event.isComposing) { event.preventDefault(); document.querySelector('[data-action="send"]').click(); }
  if (event.key === 'Tab' && layout === 'a' && detailOpen) {
    const buttons = [...document.querySelectorAll('#goal-details button')];
    const first = buttons[0]; const last = buttons.at(-1);
    if (event.shiftKey && (document.activeElement === first || document.activeElement.id === 'goal-details')) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }
});
renderGoal();
