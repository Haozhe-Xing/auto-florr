/* AutoPlay Web UI — 纯原生 JS，零依赖 */
(function () {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  const S = {
    mode: 'local',
    logCursor: 0,
    logMaxId: 0,
    follow: true,
    toastTimer: null,
    state: null,
    busy: false,
    floatMode: null,   // 'pip' | 'inline' | null
    floatWin: null,    // 画中画 window
    floatEl: null,     // 页内降级浮窗节点
  };

  // 所有进入 innerHTML 的动态文本都先转义，避免特殊字符破坏布局或注入
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  const modelLabel = (m) => {
    if (!m) return '没有可用模型';
    const drive = { native: '原生动作', intent: '视觉意图', none: '纯文本' }[m.drive] || '';
    return `${m.name} · ${m.source} · ${drive}`;
  };

  function toast(msg, kind) {
    const el = $('#toast');
    el.textContent = msg;
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.hidden = false;
    clearTimeout(S.toastTimer);
    S.toastTimer = setTimeout(() => { el.hidden = true; }, 3800);
  }

  async function api(path, body) {
    const opt = body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    };
    try {
      const r = await fetch(path, opt);
      return await r.json();
    } catch (e) {
      toast('无法连接本地服务：' + e.message, 'err');
      return { ok: false, error: e.message };
    }
  }

  function driveLabel(m) {
    return { native: '能直接出动作', intent: '看画面给意图', none: '不能看图' }[m.drive] || '';
  }

  function renderHealth(d) {
    const h = d.health || {};
    const hero = $('#heroCard');
    hero.classList.remove('tone-good', 'tone-warn', 'tone-bad');
    hero.classList.add('tone-' + (h.tone || 'muted'));
    $('#healthTitle').textContent = h.title || '—';
    $('#healthSub').textContent = h.sub || '';
    $('#serviceNote').textContent = h.serviceNote || '';
    // 顶栏环境灯
    const pill = $('#envPill');
    pill.className = 'env-pill ' + (h.tone || '');
    pill.querySelector('span:last-child').textContent =
      h.tone === 'good' ? '运行正常' : h.tone === 'warn' ? '需注意' : h.tone === 'bad' ? '异常' : '检测中';

    const wrap = $('#checks');
    const checks = h.checks || [];
    const checkIcons = { infer: '◈', browser: '◎', engine: '⚙', static: '▦' };
    wrap.innerHTML = checks.map(c => {
      const cls = c.ok ? '' : (c.optional ? ' is-warn' : ' is-bad');
      return `<div class="check${cls}">
        <div class="check-top"><span class="dot"></span><span class="check-label">${esc(c.label)}</span><span class="check-ico">${checkIcons[c.key] || '·'}</span></div>
        <div class="check-val">${esc(c.text)}</div>
        <div class="check-hint">${esc(c.hint)}</div>
      </div>`;
    }).join('');

    // 启动/停止模型服务：按真实运行状态切换
    const fixBtn = $('#btnStartService');
    fixBtn.hidden = !h.needMlx && !d.serviceRunning;
    fixBtn.textContent = d.serviceRunning ? '停止模型' : '启动模型';
    fixBtn.classList.toggle('btn-danger-ghost', !!d.serviceRunning);
    fixBtn.classList.toggle('btn-ghost', !d.serviceRunning);
  }

  function renderModel(d) {
    const sel = $('#modelSelect');
    const models = d.models || [];
    const cur = d.model ? d.model.id : '';
    sel.innerHTML = models.map(m =>
      `<option value="${esc(m.id)}"${m.id === cur ? ' selected' : ''}>${esc(modelLabel(m))}</option>`
    ).join('') || '<option value="">没有可用模型</option>';
    const info = $('#modelInfo');
    const m = d.model;
    if (!m) { info.textContent = '没有可用模型 · 请先添加模型'; info.className = 'model-info warn'; }
    else {
      const bits = [m.source, m.params];
      if (m.sizeGB) bits.push(m.sizeGB + 'GB');
      bits.push(driveLabel(m));
      info.textContent = bits.join(' · ');
      info.className = 'model-info ' + ((m.drive !== 'none' && m.ready) ? 'good' : 'warn');
    }
  }

  function iconHtml(it, isLocal) {
    if (isLocal && it.icon) return `<img src="/api/icon?path=${encodeURIComponent(it.icon)}" alt="">`;
    return esc(it.icon) || (isLocal ? '🎮' : '🌐');
  }

  function renderGames(d) {
    const isLocal = d.mode === 'local';
    const items = isLocal ? d.localGames : d.webGames;
    const selected = isLocal ? d.selectedLocal : d.selectedWeb;
    $('#scanHint').textContent = isLocal
      ? `已检测到 ${items.length} 款` + (selected ? ' · 已选中' : ' · 点卡片选择')
      : `${items.length} 个游戏网页` + (selected ? ' · 已选中' : ' · 点卡片选择');

    const grid = $('#gameGrid');
    if (!items.length) {
      grid.innerHTML = `<div class="empty-hint">${isLocal
        ? '未检测到已安装的游戏，点右上「添加」手动选一个应用。'
        : '暂无游戏网页，点右上「添加」粘贴网址即可。'}</div>`;
      return;
    }
    grid.innerHTML = items.map(it => {
      const sel = it.id === selected;
      const sub = isLocal ? (it.source || it.kind || '') : (it.url || it.source || '');
      return `<div class="game-card${sel ? ' selected' : ''}" data-id="${esc(it.id)}">
        <div class="game-icon">${iconHtml(it, isLocal)}</div>
        <div class="game-meta"><div class="game-name">${esc(it.name)}</div><div class="game-sub">${esc(sub)}</div></div>
        <span class="game-tag">● 已选中</span>
      </div>`;
    }).join('');
    $$('.game-card').forEach(el => el.addEventListener('click', () => selectGame(el.dataset.id)));
  }

  function renderControl(d) {
    $('#tabLocal').classList.toggle('active', d.mode === 'local');
    $('#tabWeb').classList.toggle('active', d.mode === 'web');
    $('#modeRow').hidden = d.mode !== 'local';
    // 步数以选中游戏的后端配置为准；用户正在编辑时不打断
    if (document.activeElement !== $('#stepsInput') && d.steps != null) {
      $('#stepsInput').value = d.steps;
    }
    $('#controllerSelect').value = d.controller || 'input';
    const mine = d.controller === 'mineflayer';
    $('#mcFields').hidden = !mine;
    $('#controlWrap').classList.toggle('disabled', mine);
    $('#controlCheck').disabled = mine;
    $('#controlCheck').checked = !!d.allowControl && !mine;
    $('#mcHost').value = d.mcHost || '127.0.0.1';
    $('#mcPort').value = d.mcPort || '25565';

    const scope = $('#scopeHint');
    if (mine) {
      const off = !(d.mcProbe && d.mcProbe.offscreenReady);
      scope.textContent = '免占用模式：不截屏、不动键鼠、不启动客户端、不占桌面。'
        + (off ? ' 当前视觉为状态示意图（不是真实画面）。' : '');
      scope.className = 'safety-hint warn';
    } else if (d.allowControl) {
      scope.textContent = '已允许接管键鼠：开始后会移动鼠标、按键并启动游戏。';
      scope.className = 'safety-hint warn';
    } else {
      scope.textContent = '默认只观察画面，不移动鼠标、不按键、不启动游戏。';
      scope.className = 'safety-hint';
    }

    const rs = $('#runState');
    rs.className = 'run-state tone-' + (d.runStatus.tone || 'muted');
    $('#runText').textContent = d.runStatus.text || '待机';
    $('#btnPlay').disabled = !!d.running || S.busy;
    $('#btnStop').disabled = !d.running;
    $('#liveDot').classList.toggle('live', !!d.running);
  }

  function appendLogs(logs) {
    // 按 id 去重：refresh 拉全量时也不能把已有日志重复刷进 DOM
    const fresh = logs.filter(ln => ln.id > S.logMaxId);
    if (!fresh.length) return;
    const body = $('#logBody');
    const empty = $('#logEmpty');
    if (empty) empty.remove();
    for (const ln of fresh) {
      const line = document.createElement('div');
      line.className = 'log-line tag-' + (ln.tag || 'out');
      const ts = ln.ts ? `<span class="log-ts">[${esc(ln.ts)}]</span>` : '';
      line.innerHTML = `${ts}<span class="log-text"></span>`;
      line.querySelector('.log-text').textContent = ln.text;
      body.appendChild(line);
      if (ln.id > S.logMaxId) S.logMaxId = ln.id;
    }
    // 限制 DOM 行数
    while (body.children.length > 2000) body.removeChild(body.firstChild);
    if (S.follow) body.scrollTop = body.scrollHeight;
    $('#logCount').textContent = S.logMaxId + ' 条';
  }

  // ---------------- 后台浮窗（画中画 / 页内降级） ----------------
  // 画中画窗口是独立 document，样式与 HTML 必须自包含，不能依赖主页面的 style.css
  const FLOAT_CSS = `
    .fw-host{box-sizing:border-box;position:relative;height:100%;padding:14px;background:transparent;color:#eef2f9;
      font-family:-apple-system,"PingFang SC","Helvetica Neue",sans-serif;font-size:13px;-webkit-font-smoothing:antialiased;overflow:hidden}
    .fw-host *{box-sizing:border-box;margin:0;padding:0}
    .fw{position:relative;height:100%;border-radius:16px;overflow:hidden;
      background:linear-gradient(160deg,#161b25,#10141c);border:1px solid #2b3446;
      box-shadow:0 14px 40px rgba(0,0,0,.5),inset 0 1px 0 rgba(255,255,255,.05);
      display:flex;flex-direction:column}
    .fw::before{content:"";position:absolute;inset:0;pointer-events:none;
      background:radial-gradient(150px 90px at 12% -10%,rgba(109,140,255,.22),transparent 60%)}
    .fw-head{display:flex;align-items:center;justify-content:space-between;gap:8px;
      padding:12px 14px 10px;position:relative;cursor:grab;user-select:none}
    .fw-head.dragging{cursor:grabbing}
    .fw-drag{flex:1;display:flex;align-items:center;gap:8px;font-size:10.5px;color:#6c7891}
    .fw-drag b{color:#aab5cc;font-size:11px;font-weight:650;letter-spacing:.3px}
    .fw-x{width:26px;height:26px;border-radius:8px;background:#1b2130;border:1px solid #272f40;
      color:#aab5cc;cursor:pointer;display:grid;place-items:center;font-size:15px;line-height:1}
    .fw-x:hover{color:#fff;border-color:#3b4560}
    .fw-body{position:relative;padding:2px 16px 14px;flex:1;display:flex;flex-direction:column;gap:11px}
    .fw-status{display:flex;align-items:center;gap:11px}
    .fw-orb{width:34px;height:34px;border-radius:50%;flex:0 0 34px;display:grid;place-items:center;
      background:#202737;border:1px solid #2b3446}
    .fw-orb span{width:12px;height:12px;border-radius:50%;background:#fbbf24}
    .fw.tone-good .fw-orb span{background:#34d399;box-shadow:0 0 12px rgba(52,211,153,.85);
      animation:fwPulse 1.8s ease-in-out infinite}
    .fw.tone-bad .fw-orb span{background:#fb7185;box-shadow:0 0 12px rgba(251,113,133,.8)}
    .fw.tone-warn .fw-orb span{background:#fbbf24}
    @keyframes fwPulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.55;transform:scale(.82)}}
    .fw-title{font-size:15px;font-weight:700;line-height:1.25}
    .fw-sub{font-size:11px;color:#8b97b0;margin-top:2px}
    .fw-grid{display:flex;gap:8px}
    .fw-cell{flex:1;background:rgba(255,255,255,.035);border:1px solid #232b3b;border-radius:10px;padding:8px 10px}
    .fw-cell label{display:block;font-size:9.5px;color:#6c7891;margin-bottom:3px}
    .fw-cell div{font-size:12px;color:#dbe3f2;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .fw-log{margin-top:auto;background:rgba(0,0,0,.22);border-radius:9px;padding:8px 10px;
      font-size:10.5px;color:#9aa6bd;line-height:1.5;max-height:52px;overflow:hidden;position:relative}
    .fw-log .ts{color:#5f6b84;margin-right:6px}
    .fw-actions{display:flex;gap:8px;padding:0 16px 14px;position:relative}
    .fw-btn{flex:1;padding:9px;border-radius:10px;border:1px solid #272f40;background:#1b2130;
      color:#c6d0e4;font-size:11.5px;font-weight:600;cursor:pointer;transition:.18s}
    .fw-btn:hover:not(:disabled){border-color:#3b4560;color:#fff}
    .fw-btn.stop{background:linear-gradient(135deg,#fb7185,#e05268);border-color:transparent;color:#fff}
    .fw-btn.stop:disabled{background:#1b2130;border-color:#272f40;color:#5b667e;cursor:default}
    .fw-btn.home{background:var(--accent-soft,#6d8cff22);border-color:#3a4666;color:#a9bcff}
  `;

  function floatTemplate() {
    return `<div class="fw-host"><div class="fw tone-muted" id="fwRoot">
      <div class="fw-head" id="fwHead">
        <div class="fw-drag"><b>◆ AutoPlay</b><span>后台浮窗 · 拖动此处移动</span></div>
        <button class="fw-x" id="fwClose" title="关闭浮窗">×</button>
      </div>
      <div class="fw-body">
        <div class="fw-status">
          <div class="fw-orb"><span></span></div>
          <div><div class="fw-title" id="fwTitle">检测中…</div><div class="fw-sub" id="fwSub">正在检查模型与通道</div></div>
        </div>
        <div class="fw-grid">
          <div class="fw-cell"><label>游戏</label><div id="fwGame">—</div></div>
          <div class="fw-cell"><label>步数</label><div id="fwSteps">—</div></div>
        </div>
        <div class="fw-log" id="fwLog"><span class="ts">—</span>等待运行日志…</div>
      </div>
      <div class="fw-actions">
        <button class="fw-btn home" id="fwHome">回主界面</button>
        <button class="fw-btn stop" id="fwStop" disabled>停止</button>
      </div>
    </div></div>`;
  }

  function floatDoc() {
    return S.floatMode === 'pip' && S.floatWin ? S.floatWin.document : document;
  }

  function renderFloat(d) {
    if (!S.floatMode || !d) return;
    const doc = floatDoc();
    const root = doc.getElementById('fwRoot');
    if (!root) return;
    const h = d.health || {};
    root.className = 'fw tone-' + (h.tone || 'muted');
    const set = (id, v) => { const el = doc.getElementById(id); if (el) el.textContent = v; };
    set('fwTitle', h.title || '—');
    set('fwSub', h.sub || '');
    const isLocal = d.mode === 'local';
    const items = isLocal ? d.localGames : d.webGames;
    const sid = isLocal ? d.selectedLocal : d.selectedWeb;
    const game = (items || []).find(x => x.id === sid);
    set('fwGame', game ? game.name : '未选择');
    set('fwSteps', d.steps != null ? String(d.steps) + ' 步' : '—');
    const logs = d.logs || [];
    const last = logs[logs.length - 1];
    const logEl = doc.getElementById('fwLog');
    if (logEl) {
      if (last) {
        logEl.textContent = '';
        const ts = doc.createElement('span'); ts.className = 'ts'; ts.textContent = '[' + (last.ts || '') + '] ';
        logEl.appendChild(ts);
        logEl.appendChild(doc.createTextNode(last.text || ''));
      } else { logEl.textContent = '等待运行日志…'; }
    }
    const stop = doc.getElementById('fwStop');
    if (stop) stop.disabled = !d.running;
  }

  function injectFloatCss(doc) {
    if (doc.getElementById('fwStyle')) return;
    const st = doc.createElement('style');
    st.id = 'fwStyle';
    st.textContent = FLOAT_CSS;
    doc.head.appendChild(st);
  }

  function bindFloatWindow(doc) {
    const close = doc.getElementById('fwClose');
    if (close) close.onclick = () => closeFloat();
    const home = doc.getElementById('fwHome');
    if (home) home.onclick = () => {
      if (S.floatMode === 'pip') { try { window.focus(); } catch (e) {} }
      toast('已回到主界面', 'ok');
    };
    const stop = doc.getElementById('fwStop');
    if (stop) stop.onclick = async () => {
      const r = await api('/api/stop', {});
      if (r.ok !== false) toast('已停止', 'ok');
      await refresh();
    };
    const head = doc.getElementById('fwHead');
    if (head && S.floatMode !== 'pip') makeFloatDraggable(head);
  }

  function makeFloatDraggable(handle) {
    let sx = 0, sy = 0, ox = 0, oy = 0, dragging = false;
    const el = S.floatEl;
    if (!el) return;
    handle.addEventListener('pointerdown', (e) => {
      if (e.target.id === 'fwClose') return;
      dragging = true; sx = e.clientX; sy = e.clientY;
      const r = el.getBoundingClientRect(); ox = r.left; oy = r.top;
      el.style.left = ox + 'px'; el.style.top = oy + 'px'; el.style.right = 'auto'; el.style.bottom = 'auto';
      handle.classList.add('dragging');
      handle.setPointerCapture(e.pointerId);
    });
    handle.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const nx = Math.max(0, Math.min(window.innerWidth - el.offsetWidth, ox + e.clientX - sx));
      const ny = Math.max(0, Math.min(window.innerHeight - el.offsetHeight, oy + e.clientY - sy));
      el.style.left = nx + 'px'; el.style.top = ny + 'px';
    });
    const up = (e) => { if (!dragging) return; dragging = false; handle.classList.remove('dragging'); try { handle.releasePointerCapture(e.pointerId); } catch (_) {} };
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
    el.style.position = 'fixed'; el.style.zIndex = '9999';
    el.style.width = '300px'; el.style.height = '330px';
  }

  async function openFloat() {
    if (S.floatMode) return;
    // 优先用画中画：真正的系统级置顶 + 可拖动，主窗口最小化后仍可见
    if (window.documentPictureInPicture && documentPictureInPicture.requestWindow) {
      try {
        const win = await documentPictureInPicture.requestWindow({ width: 320, height: 350 });
        S.floatMode = 'pip';
        S.floatWin = win;
        injectFloatCss(win.document);
        win.document.body.style.cssText = 'height:100%;margin:0;overflow:hidden;';
        win.document.body.innerHTML = floatTemplate();
        bindFloatWindow(win.document);
        renderFloat(S.state);
        win.addEventListener('pagehide', () => {
          S.floatMode = null; S.floatWin = null; syncFloatBtn();
        });
        syncFloatBtn();
        toast('后台浮窗已开启 · 始终置顶，拖动顶部移动', 'ok');
        return;
      } catch (e) { /* 用户取消或不支持 → 降级 */ }
    }
    // 降级：页内可拖动浮窗（主窗口最小化时不可见，但不依赖画中画支持）
    injectFloatCss(document);
    const el = document.createElement('div');
    el.id = 'fwInline';
    el.innerHTML = floatTemplate();
    // 默认停在右上角，避免未拖动时留在文档流原点被 overflow:hidden 裁掉
    el.style.cssText = 'position:fixed;z-index:9999;left:24px;top:96px;width:300px;height:330px;';
    document.body.appendChild(el);
    S.floatMode = 'inline';
    S.floatEl = el;
    bindFloatWindow(document);
    makeFloatDraggable(el.querySelector('#fwHead'));
    renderFloat(S.state);
    syncFloatBtn();
    toast('后台浮窗已开启 · 拖动顶部移动', 'ok');
  }

  function closeFloat() {
    if (S.floatMode === 'pip' && S.floatWin) {
      try { S.floatWin.close(); } catch (e) {}
    }
    if (S.floatEl) { S.floatEl.remove(); S.floatEl = null; }
    S.floatMode = null; S.floatWin = null;
    syncFloatBtn();
  }

  function syncFloatBtn() {
    const b = $('#btnFloat');
    if (b) b.classList.toggle('active', !!S.floatMode);
    if (b) b.title = S.floatMode ? '关闭后台浮窗' : '后台浮窗（置顶可拖动）';
  }

  function render(d) {
    S.state = d;
    renderHealth(d);
    renderModel(d);
    renderGames(d);
    renderControl(d);
    appendLogs(d.logs || []);
    S.logCursor = d.logCursor;
    renderFloat(d);
  }

  async function poll() {
    try {
      const r = await fetch('/api/state?since=' + S.logCursor);
      const d = await r.json();
      if (d.ok) render(d);
    } catch (e) { /* 下一拍重试 */ }
    setTimeout(poll, 700);
  }

  async function act(path, body, okMsg) {
    const r = await api(path, body);
    if (r.ok === false) { toast(r.error || '操作失败', 'err'); return false; }
    if (okMsg) toast(okMsg, 'ok');
    await refresh();
    return true;
  }

  async function refresh() {
    const r = await api('/api/state?since=0');
    if (r.ok) render(r);
  }

  function selectGame(id) {
    act('/api/select', { mode: S.state.mode, id });
  }

  function openAdd() {
    const local = S.state.mode === 'local';
    $('#modalTitle').textContent = local ? '添加本地游戏' : '添加游戏网页';
    $('#modalBody').innerHTML = local
      ? `<label>应用路径（.app 或游戏目录）</label>
         <input id="addPath" type="text" placeholder="/Applications/某游戏.app">
         <div class="modal-actions"><button class="btn btn-ghost" data-close>取消</button><button class="btn btn-primary" id="doAdd">添加</button></div>`
      : `<label>游戏网址</label>
         <input id="addUrl" type="text" placeholder="http://127.0.0.1:8899/lights.html">
         <label>名称（可留空）</label>
         <input id="addName" type="text" placeholder="我的游戏">
         <div class="modal-actions"><button class="btn btn-ghost" data-close>取消</button><button class="btn btn-primary" id="doAdd">添加</button></div>`;
    $('#modalMask').hidden = false;
    $$('[data-close]').forEach(b => b.onclick = () => $('#modalMask').hidden = true);
    $('#doAdd').onclick = async () => {
      if (local) {
        const path = $('#addPath').value.trim();
        if (!path) return toast('请填应用路径', 'err');
        if (await act('/api/add-local', { path }, '已添加')) $('#modalMask').hidden = true;
      } else {
        const url = $('#addUrl').value.trim();
        if (!url) return toast('请填游戏网址', 'err');
        if (await act('/api/add-web', { url, name: $('#addName').value.trim() }, '已添加')) $('#modalMask').hidden = true;
      }
    };
  }

  // ---------------- 事件绑定 ----------------
  function bind() {
    $('#btnFloat').onclick = () => { if (S.floatMode) closeFloat(); else openFloat(); };
    $('#btnRefresh').onclick = async () => { await act('/api/scan', {}, '已重新检测'); };
    $('#btnStartService').onclick = async () => {
      const stop = !!(S.state && S.state.serviceRunning);
      await act(stop ? '/api/service/stop' : '/api/service/start', {}, stop ? '已停止模型' : '正在启动模型');
    };
    $$('.tab').forEach(t => t.onclick = () => act('/api/mode', { mode: t.dataset.mode }));
    $('#btnAdd').onclick = openAdd;
    $('#modalClose').onclick = () => $('#modalMask').hidden = true;
    $('#modalMask').onclick = (e) => { if (e.target.id === 'modalMask') $('#modalMask').hidden = true; };

    $('#modelSelect').onchange = (e) => act('/api/model', { id: e.target.value }, '模型已切换');
    $('#controllerSelect').onchange = (e) => act('/api/controller', { value: e.target.value });
    $('#controlCheck').onchange = (e) => act('/api/controller', { value: $('#controllerSelect').value, allowControl: e.target.checked });
    $('#mcHost').onchange = (e) => act('/api/controller', { value: 'mineflayer', mcHost: e.target.value });
    $('#mcPort').onchange = (e) => act('/api/controller', { value: 'mineflayer', mcPort: e.target.value });

    $('#stepsInput').onchange = async (e) => {
      const v = parseInt(e.target.value);
      if (!v || v < 1 || v > 100) { toast('步数需为 1-100 的整数', 'err'); e.target.value = S.state.steps; return; }
      const r = await api('/api/steps', { steps: v });
      if (r.ok === false) { toast(r.error || '步数设置失败', 'err'); e.target.value = S.state.steps; }
      else S.state.steps = v; // 后端已确认，本地同步避免下次轮询回退
    };

    $('#btnPlay').onclick = async () => {
      const steps = parseInt($('#stepsInput').value);
      const body = {
        mode: S.state.mode,
        steps: isNaN(steps) ? 0 : steps,
        controller: $('#controllerSelect').value,
        mcHost: $('#mcHost').value.trim(),
        mcPort: $('#mcPort').value.trim(),
        allowControl: $('#controlCheck').checked,
      };
      S.busy = true; renderControl(S.state);
      const r = await api('/api/play', body);
      S.busy = false;
      if (r.ok === false) toast(r.error, 'err');
      else if (r.msg) toast(r.msg, 'ok');
      await refresh();
    };
    $('#btnStop').onclick = async () => act('/api/stop', {}, '已停止');

    $('#logBody').onscroll = (e) => {
      const el = e.target;
      S.follow = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      $('#logAuto').textContent = S.follow ? '自动滚动 · 上滚可查看历史' : '已暂停滚动 · 点击查看最新';
    };
    $('#logAuto').onclick = () => { S.follow = true; const b = $('#logBody'); b.scrollTop = b.scrollHeight; };
    $('#btnClearLog').onclick = () => {
      $('#logBody').innerHTML = '<div class="log-empty" id="logEmpty">'
        + '<svg viewBox="0 0 24 24"><path d="M4 4h16v16H4zM8 9h8M8 13h8M8 17h5"/></svg>'
        + '<p>运行日志会在这里实时显示</p>'
        + '<div class="guide">'
        + '<div class="guide-step"><span class="guide-num">1</span><div><b>选游戏</b><small>点左侧卡片选中目标游戏</small></div></div>'
        + '<div class="guide-step"><span class="guide-num">2</span><div><b>选模型</b><small>本地游戏需带视觉的模型</small></div></div>'
        + '<div class="guide-step"><span class="guide-num">3</span><div><b>开始自动玩</b><small>默认只观察，不动键鼠</small></div></div>'
        + '</div>'
        + '<div class="guide-note"><span class="lock">●</span> 安全默认：不移动鼠标、不按键、不启动游戏</div>'
        + '</div>';
      S.logMaxId = S.logCursor; // 以当前游标为基线，避免历史日志被重新追加
      $('#logCount').textContent = '0 条';
    };

    // 关闭窗口时通知后端优雅退出
    window.addEventListener('pagehide', () => { navigator.sendBeacon('/api/shutdown', '{}'); });
  }

  bind();
  poll();
})();
