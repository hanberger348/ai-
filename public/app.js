'use strict';
// AgentPulse 面板前端：SSE 实时更新 + 增量卡片渲染 + 接入教程 + 历史记录。
// 纯 vanilla JS，无第三方库；所有用户数据显示均使用 textContent，避免 XSS。
(() => {
  const $ = (s, root = document) => root.querySelector(s);

  const STATUS_META = {
    planning: { label: '规划中', color: 'planning' },
    working: { label: '执行中', color: 'working' },
    testing: { label: '测试中', color: 'testing' },
    waiting: { label: '等待操作', color: 'waiting' },
    blocked: { label: '受阻', color: 'blocked' },
    completed: { label: '已完成', color: 'completed' },
    failed: { label: '失败', color: 'failed' },
    unknown: { label: '未知', color: 'unknown' },
  };
  const READ_ERROR_LABEL = {
    invalid: '进度文件数据异常（非合法 JSON 或字段缺失），等待 AI 重新写入',
    unreadable: '进度文件暂时无法读取，自动重试中',
  };
  const I = (inner) =>
    `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
  const ICONS = {
    clock: I('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>'),
    trash: I('<path d="M5 7h14M9.5 7V5h5v2M7.5 7l.8 12h7.4l.8-12"/>'),
    pinOut: I('<path d="M9 4h6l-1 6 2.5 2.5c.3.3.1.8-.3.8H7.8c-.4 0-.6-.5-.3-.8L10 10l-1-6z"/><path d="M12 13.5V20"/>'),
    pinFill: I('<path d="M9 4h6l-1 6 2.5 2.5c.3.3.1.8-.3.8H7.8c-.4 0-.6-.5-.3-.8L10 10l-1-6z" fill="currentColor" stroke="none"/><path d="M12 13.5V20"/>'),
    fold: I('<path d="M7 14.5l5 5 5-5M7 9.5l5-5 5 5"/>'),
    detail: I('<path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5"/>'),
    left: I('<path d="M14.5 6l-6 6 6 6"/>'),
    right: I('<path d="M9.5 6l6 6-6 6"/>'),
  };

  const state = {
    tasks: new Map(), // task_id -> 规范化任务记录
    config: { stale_seconds: 900, watch_dir: '' },
    unread: 0,
    notifyPermission: 'default',
    notifiedKeys: new Set(),
  };

  // 悬浮窗模式：独立窗口（window.opener）或 ?mini=1 时启用，只显示任务进度
  const MINI = !!window.opener || new URLSearchParams(location.search).has('mini');

  /* ---------- 工具函数 ---------- */
  function fmtDuration(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (d > 0) return `${d} 天 ${h} 小时`;
    if (h > 0) return `${h} 小时 ${m} 分`;
    if (m > 0) return `${m} 分 ${sec} 秒`;
    return `${sec} 秒`;
  }
  function fmtAgo(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    if (s < 10) return '刚刚';
    if (s < 60) return `${s} 秒前`;
    if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
    if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
    return `${Math.floor(s / 86400)} 天前`;
  }
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch { ok = false; }
      ta.remove();
      return ok;
    }
  }
  function toast(msg, kind) {
    const box = $('#toasts');
    const t = el('div', 'toast' + (kind ? ' toast-' + kind : ''), msg);
    box.appendChild(t);
    setTimeout(() => {
      t.classList.add('out');
      setTimeout(() => t.remove(), 260);
    }, 5000);
  }
  function staleText(t) {
    return `长时间未更新（${fmtAgo(Date.now() - t.last_received_at)}）· 无法判断 AI 是否仍在工作，可能仍在执行，也可能已停止`;
  }

  /* ---------- 卡片渲染（增量更新，保留进度条过渡动画） ---------- */
  const cards = new Map(); // task_id -> DOM 引用
  const SECTIONS = {
    attention: { sel: '#cards-attention', id: 'att-count' },
    active: { sel: '#cards-active', id: 'act-count' },
    done: { sel: '#cards-done', id: 'done-count' },
  };
  function sectionFor(t) {
    if (['waiting', 'blocked'].includes(t.status)) return 'attention';
    if (['completed', 'failed'].includes(t.status)) return 'done';
    return 'active';
  }

  function createCard(t) {
    const root = el('article', 'card');
    const refs = {
      root,
      name: el('span', 'task-name'),
      badge: el('span', 'badge'),
      chips: el('div', 'chips'),
      fill: el('div', 'fill'),
      count: el('span'),
      pct: el('span', 'pct'),
      step: el('div', 'step-line'),
      elapsed: el('span'),
      updated: el('span'),
      stale: el('div', 'stale'),
      err: el('div', 'read-error'),
    };

    const head = el('div', 'card-head');
    const titleLine = el('div', 'title-line');
    titleLine.append(refs.name, refs.badge);
    head.append(titleLine, refs.chips);

    const progArea = el('div', 'progress-area');
    const bar = el('div', 'bar');
    bar.appendChild(refs.fill);
    const nums = el('div', 'nums');
    nums.append(refs.count, refs.pct);
    progArea.append(bar, nums);

    const metaLine = el('div', 'meta-line');
    metaLine.append(
      el('span', null, '已运行 '), refs.elapsed,
      el('span', 'sep', '·'),
      el('span', null, '更新于 '), refs.updated,
    );

    const actions = el('div', 'card-actions');
    const histBtn = el('button', 'btn ghost small');
    histBtn.innerHTML = ICONS.clock + ' 历史';
    histBtn.addEventListener('click', () => openHistory(t.task_id));
    const delBtn = el('button', 'btn ghost small danger');
    delBtn.innerHTML = ICONS.trash + ' 删除';
    delBtn.addEventListener('click', () => deleteTask(t));
    actions.append(histBtn, delBtn);

    root.append(head, progArea, refs.step, metaLine, refs.stale, refs.err, actions);
    cards.set(t.task_id, refs);
    $(SECTIONS[sectionFor(t)].sel).appendChild(root);
    return refs;
  }

  function updateCard(t) {
    const r = cards.get(t.task_id) || createCard(t);
    const meta = STATUS_META[t.status] || STATUS_META.unknown;

    r.name.textContent = t.task_name || t.task_id;
    r.name.title = t.message || '';
    r.badge.textContent = meta.label;
    r.badge.className = 'badge st-' + meta.color;

    r.chips.textContent = '';
    for (const c of [t.platform, t.agent_id]) {
      if (c) r.chips.appendChild(el('span', 'chip', c));
    }
    r.chips.appendChild(el('code', 'task-id', t.task_id));

    const total = t.total_steps;
    const done = t.completed_steps;
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : null;
    r.fill.className = 'fill st-' + meta.color + (pct === null ? ' indeterminate' : '');
    r.fill.style.width = pct === null ? '' : pct + '%';
    r.count.textContent = total > 0
      ? `${done} / ${total} 个子任务`
      : `${done} 个已完成子任务 · 总步骤未知`;
    r.pct.textContent = pct === null ? '—' : pct + '%';

    if (t.step) {
      r.step.textContent = '当前：' + t.step;
      r.step.hidden = false;
    } else {
      r.step.hidden = true;
    }

    r.elapsed.textContent = fmtDuration(Date.now() - t.first_seen);
    r.updated.textContent = fmtAgo(Date.now() - t.last_received_at);

    const terminal = ['completed', 'failed'].includes(t.status);
    const stale = !terminal && Date.now() - t.last_received_at > state.config.stale_seconds * 1000;
    if (stale) {
      r.stale.textContent = staleText(t);
      r.stale.hidden = false;
    } else {
      r.stale.hidden = true;
    }

    if (t.read_error) {
      r.err.textContent = READ_ERROR_LABEL[t.read_error] || '进度数据异常';
      r.err.hidden = false;
    } else {
      r.err.hidden = true;
    }

    // 状态分区变化时把卡片移动到对应分区
    const target = $(SECTIONS[sectionFor(t)].sel);
    if (r.root.parentElement !== target) target.appendChild(r.root);
  }

  function renderSections() {
    for (const key of ['attention', 'active', 'done']) {
      const cont = $(SECTIONS[key].sel);
      const sec = cont.closest('.cards-section');
      const n = cont.children.length;
      sec.hidden = n === 0;
      $('#' + SECTIONS[key].id).textContent = n > 0 ? `（${n}）` : '';
    }
  }

  function renderSummary() {
    if (MINI) return;
    const box = $('#summary');
    box.textContent = '';
    const c = { total: state.tasks.size, active: 0, attention: 0, done: 0, failed: 0 };
    for (const t of state.tasks.values()) {
      if (['planning', 'working', 'testing'].includes(t.status)) c.active++;
      if (['waiting', 'blocked'].includes(t.status)) c.attention++;
      if (t.status === 'completed') c.done++;
      if (t.status === 'failed') c.failed++;
    }
    for (const [label, n] of [['总任务', c.total], ['进行中', c.active], ['需关注', c.attention], ['已完成', c.done], ['失败', c.failed]]) {
      const chip = el('span', 'chip-sum');
      chip.append(el('span', null, label), el('b', null, String(n)));
      box.appendChild(chip);
    }
    $('#empty').hidden = c.total > 0;
  }

  function render() {
    if (MINI) {
      renderFloat();
      return;
    }
    const ids = new Set(state.tasks.keys());
    for (const [id, r] of cards) {
      if (!ids.has(id)) {
        r.root.remove();
        cards.delete(id);
      }
    }
    for (const t of state.tasks.values()) updateCard(t);
    renderSections();
    renderSummary();
    updateTitle();
  }

  /* ---------- 通知 ---------- */
  function updateTitle() {
    if (MINI) return; // 悬浮窗标题在 renderFloat 中设置
    document.title = state.unread > 0 ? `(${state.unread}) AgentPulse` : 'AgentPulse · AI 任务进度监视器';
  }
  function onTransition(t) {
    const meta = STATUS_META[t.status] || { label: t.status };
    const name = t.task_name || t.task_id;
    toast(`「${name}」→ ${meta.label}`);
    if (['completed', 'failed', 'waiting', 'blocked'].includes(t.status)) {
      const key = t.task_id + ':' + t.status;
      if (!state.notifiedKeys.has(key)) {
        state.notifiedKeys.add(key);
        state.unread++;
        updateTitle();
        if (state.notifyPermission === 'granted' && 'Notification' in window) {
          try {
            new Notification('AgentPulse', {
              body: `「${name}」${meta.label}（${t.completed_steps}/${t.total_steps}）`,
            });
          } catch { /* 通知被浏览器拦截时忽略 */ }
        }
      }
    }
  }

  /* ---------- SSE ---------- */
  function setConn(ok) {
    $('#conn').dataset.state = ok ? 'ok' : 'bad';
    $('#conn-text').textContent = ok ? '已连接' : '连接中断，自动重连中';
  }
  function connect() {
    const es = new EventSource('/events');
    es.addEventListener('init', (e) => {
      const d = JSON.parse(e.data);
      state.config = d.config;
      state.tasks = new Map(d.tasks.map((t) => [t.task_id, t]));
      $('#watch-dir').textContent = '监听目录：' + d.config.watch_dir;
      setConn(true);
      render();
    });
    es.addEventListener('update', (e) => {
      const t = JSON.parse(e.data);
      const prev = state.tasks.get(t.task_id);
      state.tasks.set(t.task_id, t);
      if (prev && prev.status !== t.status) onTransition(t);
      if (!prev) toast(`新任务「${t.task_name || t.task_id}」已出现在面板中`);
      render();
    });
    es.addEventListener('delete', (e) => {
      state.tasks.delete(JSON.parse(e.data).task_id);
      render();
    });
    es.addEventListener('reset', () => toast('全部历史记录已清除'));
    es.addEventListener('ping', () => setConn(true));
    es.onerror = () => setConn(false); // EventSource 会自动重连
  }

  /* ---------- 每秒刷新相对时间与陈旧标记 ---------- */
  setInterval(() => {
    if (MINI) return; // 悬浮窗不显示相对时间
    const now = Date.now();
    for (const t of state.tasks.values()) {
      const r = cards.get(t.task_id);
      if (!r) continue;
      r.elapsed.textContent = fmtDuration(now - t.first_seen);
      r.updated.textContent = fmtAgo(now - t.last_received_at);
      const terminal = ['completed', 'failed'].includes(t.status);
      const stale = !terminal && now - t.last_received_at > state.config.stale_seconds * 1000;
      if (stale && r.stale.hidden) {
        r.stale.textContent = staleText(t);
        r.stale.hidden = false;
      }
    }
  }, 1000);

  /* ---------- 任务操作 ---------- */
  async function deleteTask(t) {
    const name = t.task_name || t.task_id;
    if (!confirm(`删除任务「${name}」？\n将同时删除其进度文件与全部历史记录，此操作不可恢复。`)) return;
    try {
      const r = await fetch('/api/tasks/' + encodeURIComponent(t.task_id), { method: 'DELETE' });
      if (!r.ok) throw new Error();
      toast(`已删除「${name}」`);
    } catch {
      toast('删除失败，请重试', 'err');
    }
  }

  async function openHistory(taskId) {
    const t = state.tasks.get(taskId);
    $('#history-title').textContent = `历史记录 · ${t ? (t.task_name || t.task_id) : taskId}`;
    const list = $('#history-list');
    list.textContent = '';
    list.appendChild(el('div', 'muted', '加载中…'));
    $('#history-dialog').showModal();
    let data = { history: [] };
    try {
      const r = await fetch('/api/tasks/' + encodeURIComponent(taskId) + '/history');
      data = await r.json();
    } catch {
      data = { history: [] };
    }
    list.textContent = '';
    if (!data.history || !data.history.length) {
      list.appendChild(el('div', 'muted', '暂无历史记录'));
      return;
    }
    for (const h of data.history.slice().reverse()) {
      const meta = STATUS_META[h.status] || STATUS_META.unknown;
      const row = el('div', 'h-row');
      const line1 = el('div', 'h-line1');
      const time = new Date(h.received_at);
      line1.append(
        el('span', 'badge st-' + meta.color, meta.label),
        el('span', 'h-time', fmtAgo(Date.now() - time.getTime()) + '（' + time.toLocaleString() + '）'),
        el('span', 'h-nums', `${h.completed_steps}/${h.total_steps}`),
      );
      row.appendChild(line1);
      if (h.step) row.appendChild(el('span', 'h-step', '子任务：' + h.step));
      if (h.message) row.appendChild(el('span', 'h-msg', h.message));
      list.appendChild(row);
    }
  }

  /* ---------- 接入教程 ---------- */
  function setupDialogs() {
    $('#btn-tutorial').addEventListener('click', () => $('#tutorial-dialog').showModal());
    $('#btn-empty-tutorial').addEventListener('click', () => $('#tutorial-dialog').showModal());
    $('#btn-close-tutorial').addEventListener('click', () => $('#tutorial-dialog').close());
    $('#btn-close-history').addEventListener('click', () => $('#history-dialog').close());
    $('#tutorial-dialog').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
    $('#history-dialog').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });

    $('#prompt-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('#btn-generate');
      btn.disabled = true;
      btn.textContent = '生成中…';
      try {
        const modeEl = document.querySelector('input[name="mode"]:checked');
        const body = {
          mode: modeEl ? modeEl.value : 'new',
          task_name: $('#f-task-name').value.trim(),
          agent_id: $('#f-agent-id').value.trim(),
          platform: $('#f-platform').value.trim(),
          total_steps: Number($('#f-total').value) || 0,
        };
        const r = await fetch('/api/prompt', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const d = await r.json();
        if (!d.ok) throw new Error(d.error || '生成失败');
        $('#r-task-id').textContent = d.task_id;
        $('#r-file-path').textContent = d.file_path;
        $('#r-prompt').value = d.prompt;
        $('#r-hint').textContent = d.mode === 'ongoing'
          ? '任务卡片已出现在面板中，状态为「未知」，AI 上报首次快照后显示实际进度'
          : '任务卡片已出现在面板中，状态为「规划中」';
        $('#prompt-result').hidden = false;
      } catch (err) {
        toast('生成失败：' + err.message, 'err');
      } finally {
        btn.disabled = false;
        btn.textContent = '生成任务与提示词';
      }
    });

    $('#btn-copy-prompt').addEventListener('click', async () => {
      const ok = await copyText($('#r-prompt').value);
      toast(ok ? '提示词已复制，粘贴给你的 AI 助手即可' : '复制失败，请手动选择复制');
    });
    $('#btn-copy-path').addEventListener('click', async () => {
      const ok = await copyText($('#r-file-path').textContent);
      toast(ok ? '路径已复制' : '复制失败');
    });
  }

  /* ---------- 其他操作 ---------- */
  function setupActions() {
    $('#btn-clear-history').addEventListener('click', async () => {
      if (!confirm('清除全部任务的历史记录？\n任务卡片与进度文件会保留。')) return;
      try {
        await fetch('/api/history', { method: 'DELETE' });
      } catch {
        toast('清除失败，请重试', 'err');
      }
    });
    $('#btn-notify').addEventListener('click', async () => {
      if (!('Notification' in window)) {
        toast('当前浏览器不支持桌面通知');
        return;
      }
      if (state.notifyPermission === 'granted') {
        toast('桌面通知已开启');
        return;
      }
      const p = await Notification.requestPermission();
      state.notifyPermission = p;
      toast(p === 'granted' ? '桌面通知已开启：任务完成或受阻时会提醒' : '未获得通知权限');
    });
  }

  /* ---------- 主题 ---------- */
  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('ap-theme', theme);
  }
  $('#btn-theme').addEventListener('click', () => {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  });

  /* ---------- 桌面悬浮窗 ---------- */
  const FLOAT_NAME = 'ap-float';
  const FLOAT_DEFAULT = [340, 150];
  const floatUrl = location.origin + location.pathname + '?mini=1';

  function floatGeom() {
    try {
      const g = JSON.parse(localStorage.getItem('ap-float-geom') || 'null');
      if (g && Number.isFinite(g.w) && Number.isFinite(g.h) && g.w >= 200 && g.h >= 60) {
        return { w: Math.round(g.w), h: Math.round(g.h), x: Number.isFinite(g.x) ? Math.round(g.x) : null, y: Number.isFinite(g.y) ? Math.round(g.y) : null };
      }
    } catch { /* 无记忆时按默认 */ }
    return { w: FLOAT_DEFAULT[0], h: FLOAT_DEFAULT[1], x: null, y: null };
  }

  function saveFloatGeom() {
    if (!MINI) return;
    const g = { x: window.screenX, y: window.screenY, w: window.outerWidth, h: window.outerHeight };
    if (g.w > 0 && g.h > 0) localStorage.setItem('ap-float-geom', JSON.stringify(g));
  }

  function pipSupported() { return 'documentPictureInPicture' in window; }
  function pipOpen() { return pipSupported() && !!documentPictureInPicture.window; }
  function inPipFrame() {
    try {
      return window.parent !== window && !!window.parent.documentPictureInPicture
        && !!window.parent.documentPictureInPicture.window;
    } catch { return false; }
  }

  function openPiP() {
    if (!pipSupported()) {
      toast('当前浏览器不支持图钉置顶，Windows 用户可用 PowerToys 按 Win+Ctrl+T', 'err');
      return false;
    }
    if (pipOpen()) return true;
    const g = floatGeom();
    let settled = false;
    const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 3000));
    Promise.race([
      documentPictureInPicture.requestWindow({ width: g.w, height: g.h }),
      timeout,
    ])
      .then((pw) => {
        if (!pw) {
          if (settled) return;
          toast('置顶窗口没有响应：当前浏览器可能不支持画中画。可在 Edge / Chrome 中打开迷你窗口（设置 → 复制地址），或用 PowerToys 按 Win+Ctrl+T 置顶', 'err');
          return;
        }
        settled = true;
        pw.document.write(
          '<!doctype html><html><head><meta charset="utf-8">' +
          '<style>html,body{margin:0;height:100%;overflow:hidden;background:#16181d}' +
          '</style></head><body>' +
          '<iframe src="/?mini=1" allow="popups" style="border:0;width:100%;height:100%;display:block"></iframe>' +
          '<script>addEventListener("pagehide",function(){try{localStorage.setItem("ap-float-pinned","0");}catch(e){}});<\/script>' +
          '</body></html>'
        );
        pw.document.close();
        localStorage.setItem('ap-float-pinned', '1');
      })
      .catch((err) => toast(
        err && err.name === 'NotAllowedError'
          ? '置顶被浏览器拒绝：请改用 Edge / Chrome 打开迷你窗口（设置 → 复制地址），或用 PowerToys 按 Win+Ctrl+T 置顶'
          : '置顶窗口创建失败，请重试',
        'err'
      ));
    return true;
  }

  function openFloat() {
    // 记住的置顶偏好：直接以置顶窗口打开（Chrome/Edge）
    if (localStorage.getItem('ap-float-pinned') === '1' && pipSupported()) {
      if (pipOpen()) { toast('悬浮窗已处于置顶状态'); return; }
      if (openPiP()) { toast('已打开置顶悬浮窗'); return; }
      localStorage.setItem('ap-float-pinned', '0');
    }
    const g = floatGeom();
    const feat = [`popup=yes`, `width=${g.w}`, `height=${g.h}`];
    if (g.x !== null && g.y !== null && g.x >= 0 && g.y >= 0) {
      feat.push(`left=${g.x}`, `top=${g.y}`);
    }
    const win = window.open(floatUrl, FLOAT_NAME, feat.join(','));
    if (!win) {
      toast('弹窗被浏览器拦截：请允许本站弹出窗口后重试', 'err');
      return;
    }
    try { win.focus(); } catch { /* 窗口已关闭时忽略 */ }
    toast('悬浮窗已打开：右上角图钉可置顶，右二按钮可折叠为单行');
  }

  /* ---------- 悬浮窗 UI ---------- */
  let floatRefs = null;
  function floatTaskList() {
    const order = { waiting: 0, blocked: 1, working: 2, testing: 3, planning: 4, unknown: 5, completed: 6, failed: 7 };
    return [...state.tasks.values()]
      .sort((a, b) => (order[a.status] ?? 8) - (order[b.status] ?? 8))
      .map((t) => t.task_id);
  }
  function floatSelectedId() {
    let id = localStorage.getItem('ap-float-task');
    if (!id || !state.tasks.has(id)) {
      const list = floatTaskList();
      id = list.length ? list[0] : null;
    }
    return id;
  }
  function floatSelect(id) {
    localStorage.setItem('ap-float-task', id);
    renderFloat();
  }

  function buildFloatUI() {
    const root = el('div', 'float');
    const top = el('div', 'float-top');
    const dot = el('span', 'float-dot');
    const name = el('span', 'float-name');
    const badge = el('span', 'float-badge');
    const count = el('span', 'float-count');
    const btns = el('div', 'float-btns');
    const pin = el('button', 'btn ghost icon-btn float-pin');
    pin.innerHTML = `<svg class="icon-pin-out" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 4h6l-1 6 2.5 2.5c.3.3.1.8-.3.8H7.8c-.4 0-.6-.5-.3-.8L10 10l-1-6z"/><path d="M12 13.5V20"/></svg><svg class="icon-pin-fill" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 4h6l-1 6 2.5 2.5c.3.3.1.8-.3.8H7.8c-.4 0-.6-.5-.3-.8L10 10l-1-6z" fill="currentColor" stroke="none"/><path d="M12 13.5V20"/></svg>`;
    pin.title = '图钉置顶（Chrome/Edge）';
    const fold = el('button', 'btn ghost icon-btn');
    fold.innerHTML = ICONS.fold;
    fold.title = '折叠为单行 / 展开';
    const detail = el('button', 'btn ghost icon-btn');
    detail.innerHTML = ICONS.detail;
    detail.title = '在完整面板中查看';
    btns.append(pin, fold, detail);
    top.append(dot, name, badge, count, btns);

    const main = el('div', 'float-main');
    const step = el('div', 'float-step');
    const prog = el('div', 'float-prog');
    const bar = el('div', 'float-bar');
    const fill = el('div', 'float-fill');
    bar.appendChild(fill);
    const nums = el('span', 'float-nums');
    prog.append(bar, nums);
    main.append(step, prog);

    const nav = el('div', 'float-nav');
    const prev = el('button', 'btn ghost icon-btn');
    prev.innerHTML = ICONS.left;
    prev.title = '上一个任务';
    const dots = el('span', 'float-dots');
    const next = el('button', 'btn ghost icon-btn');
    next.innerHTML = ICONS.right;
    next.title = '下一个任务';
    nav.append(prev, dots, next);

    root.append(top, main, nav);
    $('#float-root').appendChild(root);
    floatRefs = { root, dot, name, badge, count, step, fill, nums, nav, prev, next, dots, pin };

    pin.addEventListener('click', () => {
      if (inPipFrame()) {
        // 取消置顶：先重新打开普通悬浮窗，再关闭画中画
        localStorage.setItem('ap-float-pinned', '0');
        const g = floatGeom();
        window.open(floatUrl, FLOAT_NAME, `popup=yes,width=${g.w},height=${g.h}`);
        window.parent.documentPictureInPicture.window.close();
        return;
      }
      if (pipSupported()) {
        if (window.opener) {
          // 由主面板发起画中画（画中画随发起页面存活），本窗口关闭
          window.opener.postMessage({ type: 'ap-pin' }, location.origin);
          window.close();
        } else {
          openPiP(); // 主面板已关闭：从本窗口直接发起（本窗口保持打开，置于画中画之下）
        }
        return;
      }
      toast('当前浏览器不支持图钉置顶，Windows 用户可用 PowerToys 按 Win+Ctrl+T', 'err');
    });

    fold.addEventListener('click', () => {
      const next = localStorage.getItem('ap-float-collapsed') === '1' ? '0' : '1';
      localStorage.setItem('ap-float-collapsed', next);
      document.body.classList.toggle('collapsed', next === '1');
      applyFloatWindowSize();
    });

    detail.addEventListener('click', () => {
      window.open(location.origin + location.pathname, 'ap-main');
    });

    prev.addEventListener('click', () => {
      const list = floatTaskList();
      if (list.length < 2) return;
      const i = list.indexOf(floatSelectedId());
      floatSelect(list[(i - 1 + list.length) % list.length]);
    });
    next.addEventListener('click', () => {
      const list = floatTaskList();
      if (list.length < 2) return;
      const i = list.indexOf(floatSelectedId());
      floatSelect(list[(i + 1) % list.length]);
    });
  }

  function renderFloat() {
    if (!floatRefs) return;
    const r = floatRefs;
    const id = floatSelectedId();
    const t = id ? state.tasks.get(id) : null;
    r.root.classList.toggle('no-task', !t);
    if (!t) {
      r.name.textContent = '暂无任务';
      r.step.textContent = '在主面板点击「接入教程」生成接入提示词';
      r.nav.hidden = true;
      document.title = 'AgentPulse · 悬浮窗';
      return;
    }
    const meta = STATUS_META[t.status] || STATUS_META.unknown;
    const total = t.total_steps;
    const done = t.completed_steps;
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : null;
    const waiting = t.status === 'waiting';
    const matter = ((t.message || '').trim() || (t.step || '').trim());

    r.name.textContent = t.task_name || t.task_id;
    r.name.title = t.task_name || t.task_id;
    r.dot.className = 'float-dot st-' + meta.color;
    r.badge.textContent = waiting ? '需要你确认' : meta.label;
    r.badge.className = 'float-badge st-' + meta.color;
    r.count.textContent = total > 0 ? `${done}/${total}` : `${done} 步`;
    if (waiting) {
      r.step.textContent = '需要你确认' + (matter ? '：' + matter : '');
      r.step.className = 'float-step attn';
    } else if (t.status === 'blocked') {
      r.step.textContent = '受阻' + (matter ? '：' + matter : '');
      r.step.className = 'float-step attn';
    } else if (t.step) {
      r.step.textContent = t.step;
      r.step.className = 'float-step';
    } else {
      r.step.textContent = t.status === 'completed' ? '已完成' : '（AI 未上报当前步骤）';
      r.step.className = 'float-step';
    }
    r.fill.className = 'float-fill st-' + meta.color + (pct === null ? ' indeterminate' : '');
    r.fill.style.width = pct === null ? '' : pct + '%';
    r.nums.textContent = total > 0 ? `${done} / ${total} 步 · ${pct}%` : `${done} 步 · 总数未知`;
    r.pin.classList.toggle('pinned', inPipFrame() || pipOpen());

    const list = floatTaskList();
    if (list.length > 1) {
      r.nav.hidden = false;
      r.dots.textContent = '';
      for (const tid of list) {
        const d = el('span', 'float-dot-nav' + (tid === id ? ' cur' : ''));
        const tt = state.tasks.get(tid);
        d.title = tt.task_name || tid;
        d.addEventListener('click', () => floatSelect(tid));
        r.dots.appendChild(d);
      }
    } else {
      r.nav.hidden = true;
    }
    document.title = `「${t.task_name || t.task_id}」· ${meta.label} · AgentPulse`;
  }

  function applyFloatWindowSize() {
    if (!MINI) return;
    try {
      const collapsed = localStorage.getItem('ap-float-collapsed') === '1';
      const g = floatGeom();
      window.resizeTo(g.w, collapsed ? 46 : g.h);
    } catch { /* 无法调整窗口大小时忽略（如画中画内嵌、浏览器限制） */ }
  }

  function setupFloat() {
    $('#btn-float').addEventListener('click', openFloat);
    $('#btn-open-float').addEventListener('click', () => { $('#settings-dialog').close(); openFloat(); });
    $('#btn-settings').addEventListener('click', () => $('#settings-dialog').showModal());
    $('#btn-close-settings').addEventListener('click', () => $('#settings-dialog').close());
    $('#settings-dialog').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
    $('#s-mini-url').textContent = floatUrl;
    $('#btn-copy-mini-url').addEventListener('click', async () => {
      const ok = await copyText(floatUrl);
      toast(ok ? '地址已复制，粘贴到 Edge / Chrome 地址栏打开' : '复制失败，请手动复制');
    });
    // 悬浮窗发出的置顶请求（画中画需由主面板发起，保证主面板存活期间置顶有效）
    window.addEventListener('message', (e) => {
      if (e.origin !== location.origin) return;
      if (e.data && e.data.type === 'ap-pin') openPiP();
    });
    if (MINI) {
      document.body.classList.add('mini');
      if (localStorage.getItem('ap-float-collapsed') === '1') document.body.classList.add('collapsed');
      $('#float-root').hidden = false;
      buildFloatUI();
      saveFloatGeom();
      setInterval(saveFloatGeom, 3000);
      window.addEventListener('beforeunload', saveFloatGeom);
      applyFloatWindowSize();
    }
  }

  /* ---------- 启动 ---------- */
  if ('Notification' in window) state.notifyPermission = Notification.permission;
  setupDialogs();
  setupActions();
  setupFloat();
  renderSummary();
  connect();
})();
