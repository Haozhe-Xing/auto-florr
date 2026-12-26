// The main window and the floating panel control the same server-owned sessions.
window.backgroundPanel = function (root) {
  const labels = {running:'游戏中', waiting:'等候下一局', paused:'已暂停',
    pausing:'本局后暂停', stopping:'停止中', stopped:'已停止', failed:'异常'};
  const terminal = j => ['stopped','failed'].includes(j.state);
  const make = (tag, text, cls) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  };
  const button = (text, action, game, id) => {
    const el = make('button', text);
    el.type = 'button';
    el.dataset.action = action;
    if (game) el.dataset.game = game;
    if (id) el.dataset.id = id;
    return el;
  };
  const top = make('div', null, 'bg-top');
  const count = make('b', '—');
  const stopAll = button('全部停止', 'stopAll');
  stopAll.title = '只停止本栏网页任务，不影响主任务或 Minecraft';
  top.append(make('strong','并行挂机'), count, stopAll);
  const row = make('div', null, 'bg-games');
  const list = make('div', null, 'bg-list');
  const help = make('small', '点击游戏持续开局 · 独立网页，不占键鼠');
  const error = make('div', '', 'bg-error');
  error.setAttribute('role','alert');
  const label = make('label','新任务角色数 ');
  const roles = make('select');
  for(let n=1;n<=6;n++) roles.add(new Option(n===1?'1 · 本地策略':n+' · 1 Qwen + '+n+' Lumine2', n));
  label.append(roles);
  roles.onchange = () => {
    help.textContent = roles.value==='1' ? '点击游戏持续开局 · 独立网页，不占键鼠' :
      '每角色独立页面和进程 · 每局 5 步 · 截图发送至 Qwen';
    last = '';
  };
  const duo = make('div', null, 'bg-duo');
  const toggle = button('开始监控','watchFlorr');
  const heading = make('div',null,'bg-title');
  const badge = make('span');
  const slots = make('div',null,'bg-slots');
  const note = make('small');
  heading.append(make('strong','Florr 双人'),badge,toggle);
  duo.append(heading,slots,note);
  const modes = {off:'未监控',error:'异常',starting:'连接中',live:'实时监控',stale:'画面超时',stopping:'停止中'};
  duo.setAttribute('role','status');
  const statusNames = {afk:'AFK Check',offline:'断线',lobby:'游客大厅',playing:'游戏中',unknown:'待确认'};
  root.append(top, duo, label, help, row, list, error);
  let last = '', busy = false;
  root.addEventListener('click', async e => {
    const btn = e.target.closest('button');
    if (!btn || busy || btn.disabled) return;
    busy = true;
    error.textContent = '';
    btn.disabled = true;
    try {
      const r = await fetch('/api/background', {method:'POST',
        headers:{'Content-Type':'application/json'}, body:JSON.stringify({...btn.dataset,
          roles:Number(btn.dataset.roles || roles.value)})});
      const d = await r.json();
      if (!d.ok) error.textContent = d.error || '操作失败';
    } catch { error.textContent = '连接中断，请检查本地服务'; }
    finally { busy = false; last = ''; }
  });
  return data => {
    if (!data || busy) return;
    const key = JSON.stringify(data);
    if (last === key) return;
    last = key;
    const {jobs, games, limit, florr} = data;
    const mode = florr?.mode || 'off';
    const watching = ['live','stale','starting','stopping'].includes(mode);
    badge.textContent = modes[mode];
    toggle.textContent = watching ? '停止监控' : '开始监控';
    toggle.dataset.action = watching ? 'unwatchFlorr' : 'watchFlorr';
    toggle.disabled = mode==='stopping';
    duo.dataset.alert = String(['stale','error'].includes(mode) ||
      (mode==='live' && Object.values(florr.states).some(s=>['afk','offline'].includes(s))));
    const stamp = florr?.updated ? new Date(florr.updated*1000).toLocaleTimeString('zh-CN',{hour12:false}) : '';
    slots.textContent = stamp ? (mode==='live' ? '' : '上次 · ') +
      ['A','B'].map(k=>k+' '+(statusNames[florr.states[k]] || '待确认')).join('  /  ')+' · '+stamp : '';
    note.textContent = mode==='off' ? '只读查看 Duo A / B，监控时占用这两个页面' : florr.message;
    const active = jobs.filter(j => !terminal(j));
    count.textContent = active.length + ' / ' + limit;
    stopAll.disabled = !active.length && !watching;
    row.replaceChildren();
    games.forEach(g => {
      const exists = active.some(j => j.game === g.id);
      const b = button((exists ? '✓ ' : '＋ ') + g.name, 'start', g.id);
      b.title = g.name + ' · 每局最多 ' + (roles.value==='1' ? g.steps : 5) + ' 步';
      b.disabled = exists || active.length >= limit;
      b.classList.toggle('on', exists);
      row.append(b);
    });
    const cards = jobs.slice().sort((a,b) => Number(terminal(a)) - Number(terminal(b))).map(j => {
      const item = make('div', null, 'bg-item');
      item.dataset.state = j.state;
      const title = make('div', null, 'bg-title');
      title.append(make('strong', j.roles>1 ? j.name+' × '+j.roles : j.name),make('span',labels[j.state]));
      const act = (label, action) => {
        const b = button(label,action,j.game,j.id);
        b.setAttribute('aria-label',j.name + ' ' + label);
        title.append(b);
        return b;
      };
      if (terminal(j)) {
        const restart = act('重开','start');
        restart.dataset.roles = j.roles || 1;
        restart.disabled = active.length >= limit;
        act('移除','dismiss');
      } else if (j.state !== 'stopping') {
        if (['paused','pausing'].includes(j.state)) act('继续','resume');
        else act('暂停','pause').title = '本局结束后暂停';
        act('停止','stop');
      }
      const r = j.result;
      const detail = j.rounds + ' 局 · ' + j.inputs + ' 次输入 · ' +
        (r ? '上局' + (r.scoreLabel || '得分') + ' ' + (r.score ?? '—') : '每局 ' + j.steps + ' 步');
      item.append(title,make('small',detail));
      if (j.error) item.append(make('div',j.error,'bg-error'));
      return item;
    });
    list.replaceChildren(...cards);
  };
};
