/* 税务师刷题 · PWA
 * 本地优先：IndexedDB 存全部作答记录；云端只同步记录，不做账号体系。
 * 5 个题库完全独立：数据包、进度、错题、统计、同步文件全部按科目隔离。
 */
(function () {
  'use strict';

  /* ================= 基础工具 ================= */
  const app = document.getElementById('app');
  const layers = document.getElementById('layers');
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.prototype.slice.call((r || document).querySelectorAll(s));
  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const now = () => Date.now();
  const KEY = (sub, qid) => sub + '|' + qid;
  const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const pad2 = n => (n < 10 ? '0' + n : '' + n);
  const fmtTime = ts => {
    if (!ts) return '—';
    const d = new Date(ts);
    return `${d.getMonth() + 1}/${d.getDate()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  };
  /** 给 IndexedDB 操作加超时：iOS 无痕模式等场景下可能永不回调 */
  function withTimeout(p, ms, fallback) {
    return Promise.race([p.catch(() => fallback), new Promise(res => setTimeout(() => res(fallback), ms))]);
  }
  const debounce = (fn, ms) => {
    let t;
    return function (...a) { clearTimeout(t); t = setTimeout(() => fn.apply(this, a), ms); };
  };

  function toast(msg, ms) {
    let el = $('#toast');
    if (!el) { el = document.createElement('div'); el.id = 'toast'; el.className = 'toast'; document.body.appendChild(el); }
    el.textContent = msg;
    requestAnimationFrame(() => el.classList.add('show'));
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove('show'), ms || 2000);
  }

  /* ================= IndexedDB ================= */
  const DB = (function () {
    let p = null;
    function open() {
      if (p) return p;
      p = new Promise((res, rej) => {
        const r = indexedDB.open('tzs-quiz', 1);
        r.onupgradeneeded = () => {
          const db = r.result;
          ['ans', 'flag', 'note', 'meta'].forEach(s => { if (!db.objectStoreNames.contains(s)) db.createObjectStore(s); });
        };
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      return p;
    }
    async function put(store, key, val) {
      const db = await open();
      return new Promise((res, rej) => {
        const tx = db.transaction(store, 'readwrite');
        tx.objectStore(store).put(val, key);
        tx.oncomplete = res; tx.onerror = () => rej(tx.error);
      });
    }
    async function putMany(store, entries) {
      if (!entries.length) return;
      const db = await open();
      return new Promise((res, rej) => {
        const tx = db.transaction(store, 'readwrite');
        const os = tx.objectStore(store);
        entries.forEach(([k, v]) => os.put(v, k));
        tx.oncomplete = res; tx.onerror = () => rej(tx.error);
      });
    }
    async function del(store, key) {
      const db = await open();
      return new Promise((res, rej) => {
        const tx = db.transaction(store, 'readwrite');
        tx.objectStore(store).delete(key);
        tx.oncomplete = res; tx.onerror = () => rej(tx.error);
      });
    }
    async function all(store) {
      const db = await open();
      return new Promise((res, rej) => {
        const tx = db.transaction(store, 'readonly');
        const req = tx.objectStore(store).getAll();
        req.onsuccess = () => res(req.result || []);
        req.onerror = () => rej(req.error);
      });
    }
    async function get(store, key) {
      const db = await open();
      return new Promise((res, rej) => {
        const tx = db.transaction(store, 'readonly');
        const req = tx.objectStore(store).get(key);
        req.onsuccess = () => res(req.result);
        req.onerror = () => rej(req.error);
      });
    }
    async function allKeys(store) {
      const db = await open();
      return new Promise((res, rej) => {
        const tx = db.transaction(store, 'readonly');
        const req = tx.objectStore(store).getAllKeys();
        req.onsuccess = () => res(req.result || []);
        req.onerror = () => rej(req.error);
      });
    }
    async function clearAll() {
      const db = await open();
      return new Promise((res, rej) => {
        const tx = db.transaction(['ans', 'flag', 'note'], 'readwrite');
        ['ans', 'flag', 'note'].forEach(s => tx.objectStore(s).clear());
        tx.oncomplete = res; tx.onerror = () => rej(tx.error);
      });
    }
    return { put, putMany, del, all, get, allKeys, clearAll };
  })();

  /* ================= 全局状态 ================= */
  const S = {
    idx: null,                 // data/index.json
    packs: {},                 // subject -> pack
    ans: new Map(),            // "sub|qid" -> {c,ok,n,t,u}
    flag: new Map(),           // "sub|qid" -> {f,m,u}
    note: new Map(),           // "sub|qid" -> {t,u,alt}
    cfg: { token: '', gistId: '', theme: 'auto', size: 'm', auto: true },
    sess: null,                // 当前练习会话
    syncing: false,
    lastSync: 0,
    syncMsg: ''
  };

  const ansRec = (sub, qid) => S.ans.get(KEY(sub, qid)) || null;
  const flagRec = (sub, qid) => S.flag.get(KEY(sub, qid)) || null;
  const noteRec = (sub, qid) => S.note.get(KEY(sub, qid)) || null;

  async function saveAns(sub, qid, choice, ok) {
    const k = KEY(sub, qid);
    const prev = S.ans.get(k);
    const rec = { c: choice, ok: ok, n: (prev ? prev.n || 0 : 0) + 1, t: now(), u: now(), sub: sub, qid: qid };
    S.ans.set(k, rec);
    DB.put('ans', k, rec).catch(() => { });
    scheduleSync();
    return rec;
  }
  async function saveFlag(sub, qid, patch) {
    const k = KEY(sub, qid);
    const prev = S.flag.get(k) || { f: 0, m: 0, u: 0 };
    const rec = Object.assign({}, prev, patch, { u: now(), sub: sub, qid: qid });
    S.flag.set(k, rec);
    DB.put('flag', k, rec).catch(() => { });
    scheduleSync();
    return rec;
  }
  async function saveNote(sub, qid, text) {
    const k = KEY(sub, qid);
    const prev = S.note.get(k) || { t: '', u: 0 };
    if ((prev.t || '') === text) return;
    const rec = { t: text, u: now(), alt: prev.alt || [], sub: sub, qid: qid };
    S.note.set(k, rec);
    DB.put('note', k, rec).catch(() => { });
    scheduleSync();
  }

  /* ================= 配置持久化 ================= */
  async function saveCfg() {
    S.cfg.lastSync = S.lastSync;
    DB.put('meta', 'cfg', S.cfg).catch(() => { });
  }

  function applyTheme() {
    const t = S.cfg.theme === 'auto'
      ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
      : S.cfg.theme;
    document.documentElement.dataset.theme = t;
    document.documentElement.dataset.size = S.cfg.size || 'm';
    let m = document.querySelector('meta[name="theme-color"]');
    if (!m) { m = document.createElement('meta'); m.name = 'theme-color'; document.head.appendChild(m); }
    m.content = t === 'dark' ? '#0f1318' : '#f2f4f8';
  }

  /* ================= 题库加载 ================= */
  async function loadPack(sub) {
    if (S.packs[sub]) return S.packs[sub];
    const r = await fetch('data/' + sub + '.json', { cache: 'default' });
    if (!r.ok) throw new Error('题库加载失败 ' + r.status);
    const p = await r.json();
    S.packs[sub] = p;
    return p;
  }

  function subMeta(sub) {
    return (S.idx && S.idx.subjects.find(s => s.subject === sub)) || null;
  }

  /** 章节 -> 可作答单元（案例题拆成多个子问，共享材料） */
  function unitsOf(pack, ci) {
    const ch = pack.chapters[ci];
    if (!ch) return [];
    const out = [];
    ch.questions.forEach(q => {
      if (q.type === 'case') {
        (q.subs || []).forEach((s, k) => out.push(Object.assign({}, s, {
          material: q.material, group: q.no, gi: k + 1, gt: (q.subs || []).length
        })));
      } else out.push(q);
    });
    return out;
  }

  function allUnits(pack) {
    const out = [];
    for (let ci = 0; ci < pack.chapters.length; ci++) {
      unitsOf(pack, ci).forEach(u => { u.ci = ci; out.push(u); });
    }
    return out;
  }

  function subStats(sub) {
    let done = 0, right = 0;
    S.ans.forEach((r, k) => {
      if (r.sub !== sub) return;
      done++; if (r.ok === 1) right++;
    });
    const meta = subMeta(sub);
    return { done: done, right: right, total: meta ? meta.units : 0 };
  }

  function chStats(sub, ci) {
    let done = 0, right = 0;
    const pre = sub + '|c' + pad2(ci + 1) + '-';
    S.ans.forEach((r, k) => {
      if (k.indexOf(pre) !== 0) return;
      done++; if (r.ok === 1) right++;
    });
    return { done: done, right: right };
  }

  /* ================= 路由 ================= */
  function parseHash() {
    const h = location.hash.replace(/^#\/?/, '');
    return h.split('/').filter(Boolean);
  }
  const go = h => { location.hash = h; };

  window.addEventListener('hashchange', route);

  async function route() {
    const p = parseHash();
    try {
      if (!p.length) return renderHome();
      if (p[0] === 's' && p[1]) return renderSubject(p[1]);
      if (p[0] === 'p' && p[1]) return enterPractice(p[1], p[2], parseInt(p[3] || '0', 10));
      if (p[0] === 'st' && p[1]) return renderStats(p[1]);
      if (p[0] === 'set') return renderSettings();
    } catch (e) {
      console.error(e);
      app.innerHTML = `<div class="empty">出错了：${esc(e.message)}</div>`;
    }
  }

  /* ================= 公共片段 ================= */
  function topbar(title, opts) {
    opts = opts || {};
    return `<div class="top" id="top">
      ${opts.back === false ? '' : `<button class="iconbtn" data-act="back">‹</button>`}
      <h1>${esc(title)}</h1>
      ${opts.right || ''}
    </div>`;
  }

  function ring(percent, label) {
    const R = 18, C = 2 * Math.PI * R;
    const off = C * (1 - clamp(percent, 0, 100) / 100);
    return `<svg class="ring" viewBox="0 0 44 44">
      <circle class="bg" cx="22" cy="22" r="${R}"></circle>
      <circle class="fg" cx="22" cy="22" r="${R}" stroke-dasharray="${C.toFixed(1)}" stroke-dashoffset="${off.toFixed(1)}" transform="rotate(-90 22 22)"></circle>
      <text x="22" y="23" text-anchor="middle" dominant-baseline="central">${label}</text>
    </svg>`;
  }

  /* ================= 首页 ================= */
  async function renderHome() {
    if (!S.idx) S.idx = await (await fetch('data/index.json')).json();
    const cards = S.idx.subjects.map(s => {
      const st = subStats(s.subject);
      return `<button class="sub" data-act="openSub" data-sub="${s.subject}">
        <div class="nm">${esc(s.name)}</div>
        <div class="meta">${s.chapters} 章 · ${s.units} 题</div>
        <div class="foot">
          <div class="meta">已做 ${st.done} / ${s.units}</div>
          ${ring(pct(st.done, s.units), pct(st.done, s.units) + '%')}
        </div>
      </button>`;
    }).join('');

    const total = S.idx.subjects.reduce((a, s) => a + s.units, 0);
    let done = 0, right = 0;
    S.ans.forEach(r => { done++; if (r.ok === 1) right++; });

    app.innerHTML = `
      ${topbar('税务师刷题', { back: false, right: `<button class="iconbtn" data-act="settings">⚙︎</button>` })}
      <div class="card" style="display:flex;align-items:center;gap:14px">
        <div style="flex:1">
          <div style="font-size:13px;color:var(--sub)">总进度（5 科独立）</div>
          <div style="font-size:22px;font-weight:600;margin:2px 0 8px">${done} <span style="font-size:13px;color:var(--sub);font-weight:400">/ ${total} 题</span></div>
          <div class="bar"><i style="width:${pct(done, total)}%"></i></div>
          <div style="font-size:12.5px;color:var(--sub);margin-top:8px">正确率 ${done ? pct(right, done) : 0}% · ${syncPill()}</div>
        </div>
      </div>
      <div class="sect-title">选择题库</div>
      <div class="subs">${cards}</div>
      ${S.memOnly ? '<div class="tip">当前浏览器不允许本地存储（可能是无痕模式），进度只在本次有效。请用普通模式打开。</div>' : ''}
      <div class="hint" style="margin:16px 4px">进度保存在本机；配置同步后可在 iPad 与安卓手机之间自动合并。</div>
    `;
    setActions('');
    bindTop();
  }

  function syncPill() {
    if (!S.cfg.token) return '<span class="pill">未开启同步</span>';
    if (S.syncing) return '<span class="pill">同步中…</span>';
    if (S.cfg.lastSync) return `<span class="pill ok">已同步 ${fmtTime(S.cfg.lastSync)}</span>`;
    return '<span class="pill">待首次同步</span>';
  }

  /* ================= 科目页 ================= */
  async function renderSubject(sub) {
    const pack = await loadPack(sub);
    const meta = subMeta(sub);
    const st = subStats(sub);
    const rows = pack.chapters.map((ch, ci) => {
      const units = unitsOf(pack, ci);
      const cs = chStats(sub, ci);
      const p = pct(cs.done, units.length);
      return `<div class="row" data-act="openCh" data-ch="${ci}">
        <div class="grow">
          <div class="t">${esc(ch.name)}</div>
          <div class="d">${cs.done} / ${units.length} 题 · 正确率 ${cs.done ? pct(cs.right, cs.done) : 0}%</div>
          <div class="bar" style="margin-top:7px"><i style="width:${p}%"></i></div>
        </div>
        <div class="chev">›</div>
      </div>`;
    }).join('');

    const wrongN = countWrong(sub, pack);
    app.innerHTML = `
      ${topbar(meta.name, { right: `<button class="iconbtn" data-act="stats" data-sub="${sub}">统计</button>` })}
      <div class="card" style="display:flex;gap:12px;align-items:center">
        ${ring(pct(st.done, st.total), pct(st.done, st.total) + '%')}
        <div style="flex:1">
          <div style="font-size:14px">${st.done} / ${st.total} 题已做</div>
          <div style="font-size:12.5px;color:var(--sub);margin-top:2px">正确 ${st.right} 题 · 错 ${st.done - st.right} 题</div>
        </div>
        <button class="btn sm" style="flex:none;width:auto;padding:0 14px" data-act="openCh" data-ch="${lastCh(sub)}">继续</button>
      </div>
      <div class="sect-title">练习</div>
      <div class="list">
        <div class="row" data-act="practice" data-kind="wrong">
          <div class="grow"><div class="t">错题本</div><div class="d">${wrongN} 题待复习</div></div><div class="chev">›</div>
        </div>
        <div class="row" data-act="practice" data-kind="fav">
          <div class="grow"><div class="t">收藏夹</div><div class="d">${countFav(sub)} 题已收藏</div></div><div class="chev">›</div>
        </div>
      </div>
      <div class="sect-title">章节练习（${pack.chapters.length} 章）</div>
      <div class="list">${rows}</div>
    `;
    setActions('');
    bindTop();
  }

  function lastCh(sub) {
    const pos = S.cfg['pos_' + sub];
    return pos && pos.ch != null ? pos.ch : 0;
  }
  function countWrong(sub, pack) {
    let n = 0;
    allUnits(pack).forEach(u => { const r = ansRec(sub, u.id); if (r && r.ok === 0) n++; });
    return n;
  }
  function countFav(sub) {
    let n = 0;
    S.flag.forEach(f => { if (f.sub === sub && f.f) n++; });
    return n;
  }

  /* ================= 练习 ================= */
  async function enterPractice(sub, kind, i) {
    const pack = await loadPack(sub);
    let list, title;
    if (kind === 'w' || kind === 'wrong') {
      list = allUnits(pack).filter(u => { const r = ansRec(sub, u.id); return r && r.ok === 0; });
      title = '错题本';
    } else if (kind === 'f' || kind === 'fav') {
      list = allUnits(pack).filter(u => { const f = flagRec(sub, u.id); return f && f.f; });
      title = '收藏夹';
    } else {
      const ci = parseInt(kind, 10);
      list = unitsOf(pack, ci).map(u => (u.ci == null ? Object.assign({}, u, { ci: ci }) : u));
      title = pack.chapters[ci] ? pack.chapters[ci].name : '';
    }
    S.sess = { sub: sub, kind: kind, list: list, i: clamp(i || 0, 0, Math.max(0, list.length - 1)), pick: new Set(), reveal: false, title: title };
    renderPractice();
  }

  function renderPractice(scrollTop) {
    const ss = S.sess;
    if (!ss) return go('#/');
    if (!ss.list.length) {
      app.innerHTML = `${topbar(ss.title)}<div class="empty">这里还没有题目。<br>先去章节里做几题，答错的会自动进来。</div>`;
      setActions('');
      bindTop();
      return;
    }
    const u = ss.list[ss.i];
    const rec = ansRec(ss.sub, u.id);
    const flag = flagRec(ss.sub, u.id) || {};
    const note = noteRec(ss.sub, u.id) || {};
    const redo = ss.kind === 'w' || ss.kind === 'f';   // 错题本/收藏夹：可反复重做
    const answered = redo ? ss.reveal : (!!rec || ss.reveal);
    const pick = ss.reveal ? ss.pick : (redo ? new Set() : new Set(rec && rec.c ? rec.c.split('') : []));
    if (ss.reveal) ss.pick = pick;

    const typeTag = u.type === 'multi' ? '多选' : (u.type === 'subjective' ? '主观' : (u.type === 'case' ? '案例' : '单选'));

    let ansLetters = u.answer || '';
    const opts = (u.options || []).map(o => {
      let cls = 'opt';
      if (answered) {
        if (ansLetters.indexOf(o.key) >= 0) cls += ' right';
        else if (pick.has(o.key)) cls += ' wrong';
      } else if (pick.has(o.key)) cls += ' sel';
      return `<button class="${cls}" data-act="opt" data-k="${o.key}">
        <span class="k">${o.key}</span><span class="x">${esc(o.text)}</span>
      </button>`;
    }).join('');

    let fb = '';
    if (answered && u.type !== 'subjective') {
      const ok = pick.size && [...pick].sort().join('') === ansLetters;
      fb = `<div class="fb">
        <div class="res ${ok ? 'ok' : 'bad'}">${ok ? '✓ 回答正确' : (pick.size ? '✗ 回答错误' : '未作答')}</div>
        <div class="ans">正确答案：<b style="color:var(--ok)">${esc(ansLetters)}</b>　你的答案：<span style="color:${ok ? 'var(--ok)' : 'var(--bad)'}">${esc([...pick].sort().join('') || '—')}</span></div>
        <div class="ana">${esc(u.analysis || '暂无解析')}</div>
        ${noteBox(u, note)}
      </div>`;
    } else if (answered && u.type === 'subjective') {
      const selfOk = rec ? rec.ok : null;
      fb = `<div class="fb">
        <div class="ans">参考答案与解析</div>
        <div class="ana">${esc(u.analysis || '暂无参考答案')}</div>
        <div class="selfgrade">
          <button class="ok ${selfOk === 1 ? 'on' : ''}" data-act="self" data-ok="1">我答对了</button>
          <button class="bad ${selfOk === 0 ? 'on' : ''}" data-act="self" data-ok="0">没答对</button>
        </div>
        ${noteBox(u, note)}
      </div>`;
    } else {
      fb = `<div class="fb"><div class="mini">
        <button data-act="reveal">直接看答案</button>
        <button data-act="fav" class="${flag.f ? 'on' : ''}">${flag.f ? '★ 已收藏' : '☆ 收藏'}</button>
        <button data-act="mas" class="${flag.m ? 'on' : ''}">${flag.m ? '✓ 已掌握' : '标记掌握'}</button>
      </div></div>`;
    }

    const material = u.material ? `<div class="material" id="mat">
      <div class="mt">案例材料${u.gt ? ` · 第 ${u.gi}/${u.gt} 问` : ''}</div>
      <div class="mb">${esc(u.material)}</div>
      <div class="more" data-act="toggleMat">展开全文 ▾</div>
    </div>` : '';

    app.innerHTML = `
      ${topbar(ss.title, { right: `<button class="iconbtn txt" data-act="card">答题卡</button>` })}
      <div class="pbar">
        <span>第 ${ss.i + 1} / ${ss.list.length} 题</span>
        <div class="bar" style="flex:1"><i style="width:${pct(ss.i + 1, ss.list.length)}%"></i></div>
      </div>
      ${material}
      <div class="qcard">
        <div class="qmeta">
          <span class="tag ${u.type === 'multi' ? '' : 'gray'}">${typeTag}</span>
          <span>第 ${esc(u.no)} 题</span>
          ${u.incomplete ? '<span class="tag bad">资料待补</span>' : ''}
          ${flag.m ? '<span class="tag ok">已掌握</span>' : ''}
        </div>
        <div class="stem">${esc(u.stem)}</div>
        <div class="opts">${opts}</div>
        ${fb}
      </div>
      <div style="height:12px"></div>
    `;

    // 底部操作条
    const isMulti = u.type === 'multi' && !answered;
    const canSubmit = isMulti && pick.size > 0;
    setActions(`
      <button class="btn" data-act="prev" ${ss.i === 0 ? 'disabled' : ''}>上一题</button>
      ${isMulti ? `<button class="btn primary" data-act="submit" ${canSubmit ? '' : 'disabled'}>提交答案</button>` : ''}
      <button class="btn ${answered || !isMulti ? 'primary' : ''}" data-act="next" ${ss.i >= ss.list.length - 1 ? 'disabled' : ''}>下一题</button>
    `);
    bindTop();
    if (scrollTop) window.scrollTo(0, 0);
  }

  function noteBox(u, note) {
    return `<div class="note">
      <textarea placeholder="记一笔：易错点、口诀、自己的理解…（自动保存，仅自己可见）" data-note="${esc(u.id)}">${esc(note.t || '')}</textarea>
      <div class="mini">
        <button data-act="fav" class="${(flagRec(S.sess.sub, u.id) || {}).f ? 'on' : ''}">${(flagRec(S.sess.sub, u.id) || {}).f ? '★ 已收藏' : '☆ 收藏'}</button>
        <button data-act="mas" class="${(flagRec(S.sess.sub, u.id) || {}).m ? 'on' : ''}">${(flagRec(S.sess.sub, u.id) || {}).m ? '✓ 已掌握' : '标记掌握'}</button>
      </div>
    </div>`;
  }

  function setActions(html) {
    let bar = $('#actions');
    if (!html) { if (bar) bar.remove(); return; }
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'actions'; bar.className = 'actions';
      bar.innerHTML = '<div class="wrap"></div>';
      document.body.appendChild(bar);
    }
    bar.querySelector('.wrap').innerHTML = html;
  }

  /* ================= 交互 ================= */
  function curUnit() {
    return S.sess && S.sess.list[S.sess.i];
  }

  async function answerChoice(k) {
    const ss = S.sess, u = curUnit();
    if (!u || u.type === 'subjective') return;
    const rec = ansRec(ss.sub, u.id);
    const redo = ss.kind === 'w' || ss.kind === 'f';
    if ((rec && !redo) || ss.reveal) return;
    if (u.type === 'multi') {
      if (ss.pick.has(k)) ss.pick.delete(k); else ss.pick.add(k);
      renderPractice();
      return;
    }
    ss.pick = new Set([k]);
    ss.reveal = true;
    const ok = k === u.answer;
    await saveAns(ss.sub, u.id, k, ok ? 1 : 0);
    savePos(ss.sub, u.ci, ss.i);
    renderPractice();
    if (!ok) toast('答错了，已加入错题本');
  }

  async function submitMulti() {
    const ss = S.sess, u = curUnit();
    if (!u || !ss.pick.size) return;
    const mine = [...ss.pick].sort().join('');
    ss.reveal = true;
    await saveAns(ss.sub, u.id, mine, mine === u.answer ? 1 : 0);
    savePos(ss.sub, u.ci, ss.i);
    renderPractice();
  }

  async function nextQ(delta) {
    const ss = S.sess;
    if (!ss) return;
    const n = clamp(ss.i + delta, 0, ss.list.length - 1);
    if (n === ss.i) return;
    ss.i = n; ss.reveal = false; ss.pick = new Set();
    renderPractice(true);
  }

  function savePos(sub, ci, i) {
    if (ci == null) return;
    S.cfg['pos_' + sub] = { ch: ci, i: i, t: now() };
    saveCfg();
  }

  /* ================= 答题卡 ================= */
  function openCard() {
    const ss = S.sess;
    const cells = ss.list.map((u, i) => {
      const r = ansRec(ss.sub, u.id);
      const cls = r ? (r.ok === 1 ? 'ok' : 'bad') : '';
      return `<button class="${cls} ${i === ss.i ? 'cur' : ''}" data-act="jump" data-i="${i}">${i + 1}</button>`;
    }).join('');
    const mask = document.createElement('div');
    mask.className = 'mask'; mask.dataset.act = 'closeCard';
    const sheet = document.createElement('div');
    sheet.className = 'sheet';
    sheet.innerHTML = `<h3><span>答题卡</span><span style="font-size:12.5px;color:var(--sub);font-weight:400">${ss.list.length} 题</span></h3>
      <div class="grid">${cells}</div>
      <div class="legend">
        <span><i style="background:var(--ok)"></i>答对</span>
        <span><i style="background:var(--bad)"></i>答错</span>
        <span><i style="background:var(--line)"></i>未做</span>
      </div>`;
    layers.appendChild(mask); layers.appendChild(sheet);
    requestAnimationFrame(() => { mask.classList.add('show'); sheet.classList.add('show'); });
  }
  function closeCard() {
    $$('.mask,.sheet', layers).forEach(el => {
      el.classList.remove('show');
      setTimeout(() => el.remove(), 260);
    });
  }

  /* ================= 统计页 ================= */
  async function renderStats(sub) {
    const pack = await loadPack(sub);
    const meta = subMeta(sub);
    const st = subStats(sub);
    const wrongN = countWrong(sub, pack);
    const rows = pack.chapters.map((ch, ci) => {
      const units = unitsOf(pack, ci);
      const cs = chStats(sub, ci);
      return `<div class="chline">
        <div class="r1"><span>${esc(ch.name)}</span><em>${cs.done}/${units.length} · ${cs.done ? pct(cs.right, cs.done) : 0}%</em></div>
        <div class="bar"><i style="width:${pct(cs.done, units.length)}%"></i></div>
      </div>`;
    }).join('');
    app.innerHTML = `
      ${topbar(meta.name + ' · 统计')}
      <div class="kpis">
        <div class="kpi"><b>${st.done}</b><span>已做</span></div>
        <div class="kpi"><b>${st.done ? pct(st.right, st.done) + '%' : '—'}</b><span>正确率</span></div>
        <div class="kpi"><b>${wrongN}</b><span>错题</span></div>
      </div>
      <div class="sect-title">章节进度</div>
      <div class="list">${rows}</div>
    `;
    setActions('');
    bindTop();
  }

  /* ================= 设置页 ================= */
  async function renderSettings() {
    const cfg = S.cfg;
    app.innerHTML = `
      ${topbar('设置')}
      <div class="sect-title">跨设备同步（GitHub Gist，免费）</div>
      <div class="card">
        <label class="f">GitHub 访问令牌（只勾选 Gists 读写权限）</label>
        <input class="i" id="token" type="password" autocomplete="off" placeholder="github_pat_… 或 ghp_…" value="${esc(cfg.token)}">
        <div class="hint">
          <ol>
            <li>打开 GitHub → 头像 → Settings → Developer settings → Personal access tokens → <b>Fine-grained tokens</b> → Generate new token</li>
            <li>Expiration 选最长；Account permissions 里找到 <code>Gists</code>，设为 <b>Read and write</b>，其他都不用给</li>
            <li>生成后复制，粘贴到上面保存。留空则关闭同步（进度只在本机）</li>
          </ol>
          Gist 会在第一次同步时自动创建为<b>私有</b>，不需要手动建。令牌只存在本机浏览器里。
        </div>
        <div class="mini" style="margin-top:12px;gap:8px">
          <button class="btn sm" style="flex:1" data-act="saveCfg">保存</button>
          <button class="btn sm primary" style="flex:1" data-act="sync">立即同步</button>
        </div>
        <div style="margin-top:10px;font-size:12.5px;color:var(--sub)" id="syncState">
          ${cfg.token ? syncPill() : '未开启'}
        </div>

        <div class="f" style="margin-top:14px">同步文件 ID（两台设备必须一致）</div>
        <input class="i" id="gistId" autocomplete="off" spellcheck="false" placeholder="留空即可，首次同步会自动认领" value="${esc(cfg.gistId || '')}">
        <div class="hint">
          两台设备打开这一页，<b>这一行的值必须完全一样</b>，否则各写各的、永远对不上。<br>
          留空时，首次同步会先去你账号里找已有的同步文件（另一台设备建的那个）并直接接着用；找不到才新建。<br>
          本机当前：答题 ${S.ans.size} 条 · 标记 ${S.flag.size} 条 · 笔记 ${S.note.size} 条。
        </div>
      </div>

      <div class="sect-title">显示</div>
      <div class="list">
        <div class="row"><div class="grow"><div class="t">主题</div></div>
          <select class="i" id="theme" style="width:120px;height:38px">
            <option value="auto" ${cfg.theme === 'auto' ? 'selected' : ''}>跟随系统</option>
            <option value="light" ${cfg.theme === 'light' ? 'selected' : ''}>浅色</option>
            <option value="dark" ${cfg.theme === 'dark' ? 'selected' : ''}>深色</option>
          </select>
        </div>
        <div class="row"><div class="grow"><div class="t">字号</div></div>
          <select class="i" id="size" style="width:120px;height:38px">
            <option value="s" ${cfg.size === 's' ? 'selected' : ''}>小</option>
            <option value="m" ${cfg.size === 'm' ? 'selected' : ''}>中</option>
            <option value="l" ${cfg.size === 'l' ? 'selected' : ''}>大</option>
          </select>
        </div>
      </div>

      <div class="sect-title">数据</div>
      <div class="list">
        <div class="row" data-act="export"><div class="grow"><div class="t">导出进度文件</div><div class="d">生成一个 JSON，可备份或换机导入</div></div><div class="chev">›</div></div>
        <div class="row" data-act="importFile"><div class="grow"><div class="t">导入进度文件</div><div class="d">与本地合并，冲突按时间取新</div></div><div class="chev">›</div></div>
        <div class="row" data-act="migrate"><div class="grow"><div class="t">从旧版网页导入进度</div><div class="d">把老 HTML 里的记录搬过来</div></div><div class="chev">›</div></div>
        <div class="row" data-act="clear"><div class="grow"><div class="t" style="color:var(--bad)">清空本地进度</div><div class="d">不可撤销，云端保留的那份不会被删</div></div><div class="chev">›</div></div>
      </div>

      <div class="hint" style="margin:18px 4px">
        版本 ${esc(S.idx ? S.idx.version : '')} · 题库 ${esc(S.idx ? S.idx.subjects.map(s => s.name + ' ' + s.units).join('、') : '')}
      </div>
      <input type="file" id="fileInput" accept="application/json,.json" style="display:none">
    `;
    setActions('');
    bindTop();

    $('#gistId').onchange = e => {
      const v = (e.target.value || '').trim().replace(/\s+/g, '');
      S.cfg.gistId = v;
      saveCfg();
      toast(v ? '已指定同步文件' : '下次同步将自动认领');
    };
    $('#theme').onchange = e => { S.cfg.theme = e.target.value; applyTheme(); saveCfg(); };
    $('#size').onchange = e => { S.cfg.size = e.target.value; applyTheme(); saveCfg(); };
    $('#fileInput').onchange = importFile;
  }

  /* ================= 同步：GitHub Gist ================= */
  const API = 'https://api.github.com';
  let syncTimer = null;

  function scheduleSync() {
    if (!S.cfg.token || !S.cfg.auto) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => { syncNow(true).catch(() => {}); }, 6000);
  }

  async function gh(path, opts) {
    opts = opts || {};
    const headers = {
      'Accept': 'application/vnd.github+json',
      'Authorization': 'Bearer ' + S.cfg.token,
      'Content-Type': 'application/json'
    };
    const r = await fetch(API + path, Object.assign({ cache: 'no-store' }, opts, { headers: headers }));
    if (!r.ok) {
      let msg = '';
      try { msg = (await r.json()).message || ''; } catch (e) { }
      throw new Error('GitHub ' + r.status + (msg ? '：' + msg : ''));
    }
    return r.json();
  }

  /** 账号里可能已有同步用的 Gist（另一台设备建的），先认领，避免两机各建一个互不相通 */
  async function findExistingGist() {
    let list = [];
    try { list = await gh('/gists?per_page=100'); } catch (e) { return ''; }
    if (!Array.isArray(list)) return '';
    const cands = [];
    list.forEach(g => {
      const names = Object.keys(g.files || {});
      const hits = names.filter(n => /^tzs-[a-z0-9]+\.json$/.test(n)).length;
      const ours = hits > 0 || String(g.description || '').indexOf('税务师刷题') >= 0;
      if (ours) cands.push({ id: g.id, hits: hits, at: Date.parse(g.updated_at || '') || 0 });
    });
    if (!cands.length) return '';
    cands.sort((a, b) => (b.hits - a.hits) || (b.at - a.at));
    return cands[0].id;
  }

  async function ensureGist() {
    if (S.cfg.gistId) return S.cfg.gistId;
    const found = await findExistingGist();
    if (found) {
      S.cfg.gistId = found;
      await saveCfg();
      return found;
    }
    const g = await gh('/gists', {
      method: 'POST',
      body: JSON.stringify({
        description: '税务师刷题进度（自动同步，请勿删除）',
        public: false,
        files: { 'README.md': { content: '税务师刷题 App 的进度备份。删除会导致多端进度无法合并。' } }
      })
    });
    S.cfg.gistId = g.id;
    await saveCfg();
    return g.id;
  }

  function exportSub(sub) {
    const out = { v: 1, sub: sub, updatedAt: now(), rec: {}, flag: {}, note: {} };
    S.ans.forEach((r, k) => { if (r.sub === sub) out.rec[r.qid] = { c: r.c, ok: r.ok, n: r.n, t: r.t, u: r.u }; });
    S.flag.forEach((r, k) => { if (r.sub === sub) out.flag[r.qid] = { f: r.f || 0, m: r.m || 0, u: r.u }; });
    S.note.forEach((r, k) => {
      if (r.sub !== sub) return;
      const n = { t: r.t, u: r.u };
      if (r.alt && r.alt.length) n.alt = r.alt;
      out.note[r.qid] = n;
    });
    return out;
  }

  async function syncNow(silent) {
    if (S.syncing) return;
    if (!S.cfg.token) { if (!silent) toast('请先填写 GitHub 令牌'); return; }
    S.syncing = true;
    S.syncMsg = '同步中…';
    renderSyncState();
    const putAns = [], putFlag = [], putNote = [];
    let pulled = 0, pushed = 0;
    try {
      let id = await ensureGist();
      let g;
      try {
        g = await gh('/gists/' + id);
      } catch (err) {
        if (String(err.message).indexOf('404') >= 0) {
          S.cfg.gistId = '';
          await saveCfg();
          id = await ensureGist();
          g = await gh('/gists/' + id);
          toast('同步文件不存在，已重新创建');
        } else throw err;
      }
      const remoteBySub = {};
      for (const name of Object.keys(g.files || {})) {
        const m = /^tzs-([a-z0-9]+)\.json$/.exec(name);
        if (!m) continue;
        const file = g.files[name];
        let content = file.content;
        if ((file.truncated || !content) && file.raw_url) {
          const r = await fetch(file.raw_url + (file.raw_url.indexOf('?') >= 0 ? '&' : '?') + 't=' + now(), { cache: 'no-store' });
          content = await r.text();
        }
        try { remoteBySub[m[1]] = JSON.parse(content); } catch (e) { console.warn('跳过损坏的同步文件', name); }
      }

      // 拉取合并（按 u 时间取新；笔记冲突保留旧版本）
      Object.keys(remoteBySub).forEach(sub => {
        const rem = remoteBySub[sub];
        Object.keys(rem.rec || {}).forEach(qid => {
          const k = KEY(sub, qid), r = rem.rec[qid], loc = S.ans.get(k);
          if (!loc || (r.u || 0) > (loc.u || 0)) { const v = Object.assign({}, r, { sub: sub, qid: qid }); S.ans.set(k, v); putAns.push([k, v]); pulled++; }
        });
        Object.keys(rem.flag || {}).forEach(qid => {
          const k = KEY(sub, qid), r = rem.flag[qid], loc = S.flag.get(k);
          if (!loc || (r.u || 0) > (loc.u || 0)) { const v = Object.assign({}, r, { sub: sub, qid: qid }); S.flag.set(k, v); putFlag.push([k, v]); pulled++; }
        });
        Object.keys(rem.note || {}).forEach(qid => {
          const k = KEY(sub, qid), r = rem.note[qid], loc = S.note.get(k);
          if (!loc) { const v = { t: r.t || '', u: r.u || 0, alt: r.alt || [], sub: sub, qid: qid }; S.note.set(k, v); putNote.push([k, v]); pulled++; }
          else if ((r.u || 0) > (loc.u || 0)) {
            const alt = (loc.alt || []).slice();
            if ((loc.t || '') !== (r.t || '')) { alt.unshift({ t: loc.t, u: loc.u }); }
            const v = { t: r.t || '', u: r.u || 0, alt: alt.slice(0, 3), sub: sub, qid: qid };
            S.note.set(k, v); putNote.push([k, v]); pulled++;
          } else if ((r.u || 0) < (loc.u || 0) && (r.t || '') !== (loc.t || '')) {
            // 本地较新，保留本地，同时记住远端旧版本
            const alt = (loc.alt || []).slice();
            alt.unshift({ t: r.t, u: r.u });
            const v = Object.assign({}, loc, { alt: alt.slice(0, 3) });
            S.note.set(k, v); putNote.push([k, v]);
          }
        });
      });

      await DB.putMany('ans', putAns);
      await DB.putMany('flag', putFlag);
      await DB.putMany('note', putNote);

      // 推送有差异的科目（只推变化的那几科）
      const files = {};
      for (const sub of S.idx.subjects.map(s => s.subject)) {
        const local = exportSub(sub);
        const rem = remoteBySub[sub];
        const cnt = o => Object.keys(o && o.rec || {}).length + Object.keys(o && o.flag || {}).length + Object.keys(o && o.note || {}).length;
        if (cnt(local) === 0 && cnt(rem) > 0) {
          console.warn('本地该科目为空，跳过推送以免覆盖云端', sub);
          continue;
        }
        if (!rem || !sameData(local, rem)) {
          files['tzs-' + sub + '.json'] = { content: JSON.stringify(local) };
          pushed++;
        }
      }
      if (Object.keys(files).length) {
        await gh('/gists/' + id, { method: 'PATCH', body: JSON.stringify({ files: files }) });
      }
      S.lastSync = now();
      S.syncMsg = `已同步（文件 ${String(id).slice(0, 7)}）：拉取 ${pulled} 条，上传 ${pushed} 个科目`;
      await saveCfg();
      if (!silent) toast(S.syncMsg);
    } catch (e) {
      S.syncMsg = '同步失败：' + e.message;
      if (!silent) toast(S.syncMsg, 3500);
      console.warn(e);
    } finally {
      S.syncing = false;
      renderSyncState();
    }
  }

  function normalizeRemote(r) {
    return { rec: r.rec || {}, flag: r.flag || {}, note: r.note || {} };
  }
  function canon(o) {
    const out = {};
    Object.keys(o || {}).sort().forEach(k => {
      const v = o[k] || {};
      const vv = {};
      Object.keys(v).sort().forEach(j => { vv[j] = v[j]; });
      out[k] = vv;
    });
    return JSON.stringify(out);
  }
  function sameData(a, b) { return canon(normalizeRemote(a)) === canon(normalizeRemote(b)); }

  function renderSyncState() {
    const el = $('#syncState');
    if (!el) return;
    el.innerHTML = (S.cfg.token ? (S.syncing ? '<span class="pill">同步中…</span>' : (S.lastSync ? `<span class="pill ok">上次 ${fmtTime(S.lastSync)}</span>` : '<span class="pill">待首次同步</span>')) : '未开启')
      + (S.syncMsg ? `<div style="margin-top:6px">${esc(S.syncMsg)}</div>` : '');
  }

  /* ================= 导入导出 ================= */
  function downloadJSON(name, obj) {
    const blob = new Blob([JSON.stringify(obj, null, 1)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  function exportAll() {
    const subs = {};
    S.idx.subjects.forEach(s => { subs[s.subject] = exportSub(s.subject); });
    downloadJSON(`税务师刷题进度-${new Date().toISOString().slice(0, 10)}.json`,
      { schema: 'tzs-progress/1', exportedAt: new Date().toISOString(), subjects: subs });
    toast('已导出');
  }

  async function importFile(e) {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      let n = 0;
      const putA = [], putF = [], putN = [];
      Object.keys(data.subjects || {}).forEach(sub => {
        const d = data.subjects[sub];
        Object.keys(d.rec || {}).forEach(qid => {
          const k = KEY(sub, qid), r = d.rec[qid], loc = S.ans.get(k);
          if (!loc || (r.u || 0) > (loc.u || 0)) { const v = Object.assign({}, r, { sub: sub, qid: qid }); S.ans.set(k, v); putA.push([k, v]); n++; }
        });
        Object.keys(d.flag || {}).forEach(qid => {
          const k = KEY(sub, qid), r = d.flag[qid], loc = S.flag.get(k);
          if (!loc || (r.u || 0) > (loc.u || 0)) { const v = Object.assign({}, r, { sub: sub, qid: qid }); S.flag.set(k, v); putF.push([k, v]); n++; }
        });
        Object.keys(d.note || {}).forEach(qid => {
          const k = KEY(sub, qid), r = d.note[qid], loc = S.note.get(k);
          if (!loc || (r.u || 0) > (loc.u || 0)) { const v = Object.assign({}, r, { sub: sub, qid: qid }); S.note.set(k, v); putN.push([k, v]); n++; }
        });
      });
      await DB.putMany('ans', putA); await DB.putMany('flag', putF); await DB.putMany('note', putN);
      toast(`导入完成，合并 ${n} 条`);
      route();
    } catch (err) {
      toast('导入失败：' + err.message, 3000);
    }
    e.target.value = '';
  }

  /* 旧版网页 localStorage -> 新结构 */
  async function migrateOld() {
    const sub = prompt('要导入哪一科？输入：tax1 / tax2 / sw / law / fa');
    if (!sub) return;
    if (!['tax1', 'tax2', 'sw', 'law', 'fa'].includes(sub)) return toast('科目代号不对');
    const raw = prompt('把旧网页里 localStorage 的内容粘贴进来（整段 JSON）');
    if (!raw) return;
    let state;
    try { state = JSON.parse(raw); } catch (e) { return toast('JSON 解析失败'); }
    if (typeof state === 'string') { try { state = JSON.parse(state); } catch (e) { } }
    const pack = await loadPack(sub);
    let n = 0;
    const puts = [], fputs = [];
    Object.keys(state.pick || state.done || {}).forEach(k => {
      const m = /^(\d+)-(.+)$/.exec(k);
      if (!m) return;
      const ci = parseInt(m[1], 10), no = m[2];
      const unit = unitsOf(pack, ci).find(u => String(u.no) === String(no));
      if (!unit) return;
      const pick = (state.pick && state.pick[k]) || [];
      const ok = state.right && state.right[k] ? 1 : 0;
      const kk = KEY(sub, unit.id);
      if (!S.ans.get(kk)) {
        const rec = { c: Array.isArray(pick) ? pick.join('') : String(pick || ''), ok: ok, n: 1, t: now(), u: now(), sub: sub, qid: unit.id };
        S.ans.set(kk, rec); puts.push([kk, rec]); n++;
      }
      if (state.mastered && state.mastered[k] && !S.flag.get(kk)) {
        const f = { f: 0, m: 1, u: now(), sub: sub, qid: unit.id };
        S.flag.set(kk, f); fputs.push([kk, f]);
      }
    });
    await DB.putMany('ans', puts); await DB.putMany('flag', fputs);
    toast(`已导入 ${n} 条旧记录`);
    scheduleSync();
    route();
  }

  /* ================= 事件绑定 ================= */
  function bindTop() {
    const top = $('#top');
    if (top) {
      const onScroll = () => top.classList.toggle('scrolled', window.scrollY > 4);
      window.removeEventListener('scroll', onScroll);
      window.addEventListener('scroll', onScroll, { passive: true });
      onScroll();
    }
  }

  document.addEventListener('click', async e => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    const ss = S.sess;

    switch (act) {
      case 'back':
        if (history.length > 1) history.back(); else go('#/');
        break;
      case 'openSub': go('#/s/' + el.dataset.sub); break;
      case 'openCh': {
        const sub = parseHash()[1];
        go('#/p/' + sub + '/' + el.dataset.ch + '/0');
        break;
      }
      case 'practice': {
        const sub = parseHash()[1];
        go('#/p/' + sub + '/' + (el.dataset.kind === 'wrong' ? 'w' : 'f') + '/0');
        break;
      }
      case 'stats': go('#/st/' + el.dataset.sub); break;
      case 'settings': go('#/set'); break;
      case 'opt': await answerChoice(el.dataset.k); break;
      case 'submit': await submitMulti(); break;
      case 'prev': await nextQ(-1); break;
      case 'next': await nextQ(1); break;
      case 'reveal': ss.reveal = true; renderPractice(); break;
      case 'card': openCard(); break;
      case 'closeCard': closeCard(); break;
      case 'jump': {
        const i = parseInt(el.dataset.i, 10);
        ss.i = i; ss.reveal = false; ss.pick = new Set();
        closeCard(); renderPractice(true);
        break;
      }
      case 'fav': {
        const u = curUnit(); if (!u) break;
        const f = flagRec(ss.sub, u.id) || {};
        await saveFlag(ss.sub, u.id, { f: f.f ? 0 : 1 });
        renderPractice();
        break;
      }
      case 'mas': {
        const u = curUnit(); if (!u) break;
        const f = flagRec(ss.sub, u.id) || {};
        await saveFlag(ss.sub, u.id, { m: f.m ? 0 : 1 });
        renderPractice();
        break;
      }
      case 'self': {
        const u = curUnit(); if (!u) break;
        await saveAns(ss.sub, u.id, '', parseInt(el.dataset.ok, 10));
        renderPractice();
        break;
      }
      case 'toggleMat': {
        const m = $('#mat');
        if (m) {
          m.classList.toggle('open');
          el.textContent = m.classList.contains('open') ? '收起 ▴' : '展开全文 ▾';
        }
        break;
      }
      case 'saveCfg': {
        const t = $('#token').value.trim();
        S.cfg.token = t;
        if (!t) { S.cfg.gistId = ''; S.lastSync = 0; }
        await saveCfg();
        toast('已保存');
        renderSyncState();
        break;
      }
      case 'sync': await syncNow(false); break;
      case 'export': exportAll(); break;
      case 'importFile': $('#fileInput').click(); break;
      case 'migrate': await migrateOld(); break;
      case 'clear': {
        if (!confirm('确定清空本机所有作答记录、收藏和笔记？此操作不可撤销。')) break;
        if (!confirm('再确认一次：清空后只能从云端或导出文件恢复。')) break;
        await DB.clearAll();
        S.ans.clear(); S.flag.clear(); S.note.clear();
        toast('已清空本地进度');
        route();
        break;
      }
    }
  });

  // 笔记输入（防抖保存）
  const saveNoteDebounced = debounce((sub, qid, text) => saveNote(sub, qid, text), 500);
  document.addEventListener('input', e => {
    const ta = e.target.closest('textarea[data-note]');
    if (!ta || !S.sess) return;
    saveNoteDebounced(S.sess.sub, ta.dataset.note, ta.value);
  });

  document.addEventListener('keydown', e => {
    if (!S.sess) return;
    if (e.key === 'ArrowRight') nextQ(1);
    if (e.key === 'ArrowLeft') nextQ(-1);
  });

  // 回到前台时同步
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && S.cfg.token && S.cfg.auto) {
      if (now() - S.lastSync > 60000) syncNow(true).catch(() => { });
    }
  });

  /* ================= 启动 ================= */
  async function boot() {
    applyTheme();
    matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', applyTheme);

    const safeAll = st => withTimeout(DB.all(st), 3500, null);
    const [ans, flag, note] = await Promise.all([safeAll('ans'), safeAll('flag'), safeAll('note')]);
    if (ans === null) {
      S.memOnly = true;
      console.warn('本机存储不可用，进入临时模式');
    }
    (ans || []).forEach(r => S.ans.set(KEY(r.sub, r.qid), r));
    (flag || []).forEach(r => S.flag.set(KEY(r.sub, r.qid), r));
    (note || []).forEach(r => S.note.set(KEY(r.sub, r.qid), r));
    const cfg = await withTimeout(DB.get('meta', 'cfg'), 3500, null);
    if (cfg) S.cfg = Object.assign(S.cfg, cfg);
    S.lastSync = S.cfg.lastSync || 0;
    applyTheme();

    try {
      S.idx = await (await fetch('data/index.json')).json();
    } catch (e) {
      app.innerHTML = '<div class="empty">题库加载失败，请检查网络后刷新。<br>' + esc(e.message) + '</div>';
      return;
    }

    if (!location.hash) location.hash = '#/';
    await route();

    if (S.cfg.token && S.cfg.auto) setTimeout(() => syncNow(true).catch(() => { }), 1500);
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch(() => { });
    }
  }

  window.addEventListener('error', ev => {
    const box = document.getElementById('app');
    if (box && box.querySelector('.empty')) {
      box.innerHTML = `<div class="empty">启动失败：${esc(ev.message || '未知错误')}<br><br><button class="btn" style="max-width:200px;margin:0 auto" onclick="location.reload()">重新加载</button></div>`;
    }
  });
  window.addEventListener('unhandledrejection', ev => {
    console.warn('未处理的异常', ev.reason);
  });

  boot().catch(err => {
    console.error(err);
    document.getElementById('app').innerHTML = `<div class="empty">启动失败：${esc(err && err.message || err)}<br><br><button class="btn" style="max-width:200px;margin:0 auto" onclick="location.reload()">重新加载</button></div>`;
  });
})();
