// 吃饭记录：手机上记开吃时间、用时、照片和简单内容，改动自动保存；数据只存在本机（IndexedDB），
// 定期导出成 zip（meals.json + photos/）存到 OneDrive，给电脑上的 MealCurve 读。
import { makeZip } from './zip.js';

const INVITE_HASH = '99b00d21e1a3bf50c8275bb1c3039cd013bc770f4b1ec69dd99fae8d4af7798d';
const SLOT = { 1: '早餐', 2: '午餐', 3: '晚餐', 4: '加餐' };
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LS = {
  get(k) { try { return JSON.parse(localStorage.getItem('ml.' + k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem('ml.' + k, JSON.stringify(v)); } catch { /* 私密模式等 */ } },
};

// ---------- 时间（一律用手机本地钟表时间，和 CGM 导出同一时区） ----------
const pad = (n) => String(n).padStart(2, '0');
export const localIso = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const parseLocal = (s) => { const [d, t = '00:00:00'] = s.split('T'); const [y, m, dd] = d.split('-').map(Number); const [h, mi, se = 0] = t.split(':').map(Number); return new Date(y, m - 1, dd, h, mi, se); };
const hm = (s) => s ? s.slice(11, 16) : '';
// 正餐按开吃时间自动分早/午/晚：11 点前早餐、16 点前午餐，之后晚餐；勾了「加餐」就是加餐
const mainSlot = (iso) => { const h = parseLocal(iso).getHours(); return h < 11 ? 1 : h < 16 ? 2 : 3; };
const slotOf = (m) => (m.snack ? 4 : mainSlot(m.start));
const durMin = (m) => (m.durationMin != null ? m.durationMin : m.end ? Math.round((parseLocal(m.end) - parseLocal(m.start)) / 60000) : null);
const endOf = (start, dur) => (dur == null ? null : localIso(new Date(parseLocal(start).getTime() + dur * 60000)));
// 旧记录（有吃完时间、有「哪一顿」）换算成新字段：用时、加餐；end/slot 由它们推出来，导出时照样带上
function normalize(m) {
  if (m.snack === undefined) m.snack = m.slot === 4;
  m.durationMin = durMin(m);
  m.end = endOf(m.start, m.durationMin);
  m.slot = slotOf(m);
  return m;
}
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

// ---------- IndexedDB ----------
let dbp;
function db() {
  dbp ??= new Promise((res, rej) => {
    const r = indexedDB.open('meallog', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('meals', { keyPath: 'id' });
      d.createObjectStore('photos', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    Promise.resolve(fn(s)).then((v) => (out = v));
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('写入被中止（手机空间不够？）'));
  });
}
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const allMeals = () => tx('meals', 'readonly', (s) => req(s.getAll()));
const putMeal = (m) => { normalize(m); m.updatedAt = Date.now(); return tx('meals', 'readwrite', (s) => s.put(m)); };
const getPhoto = (id) => tx('photos', 'readonly', (s) => req(s.get(id)));
const putPhoto = (p) => tx('photos', 'readwrite', (s) => s.put(p));
const delPhoto = (id) => tx('photos', 'readwrite', (s) => s.delete(id));

// ---------- 照片：压到长边 1600px 的 JPEG，省手机空间 ----------
async function shrink(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    const k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return await new Promise((res) => c.toBlob((b) => res(b || file), 'image/jpeg', 0.82));
  } catch { return file; } finally { URL.revokeObjectURL(url); }
}
const urlCache = new Map();
async function photoUrl(id) {
  if (urlCache.has(id)) return urlCache.get(id);
  const p = await getPhoto(id);
  const u = p ? URL.createObjectURL(p.blob) : '';
  urlCache.set(id, u);
  return u;
}

// ---------- 状态 ----------
const st = { meals: [], editing: null, pendingPhotoFor: null, pendingStart: null };
const NEW = '__new__'; // 点了「开吃」、相机还开着：拍了照才真正记这一顿
const unexported = () => { const t = LS.get('lastExport') || 0; return st.meals.filter((m) => m.updatedAt > t && !(m.deleted && m.createdAt > t)); };

async function load() { st.meals = (await allMeals()).map(normalize).sort((a, b) => b.start.localeCompare(a.start)); render(); }

// ---------- 动作 ----------
function askPhoto(mealId, album = false) {
  flushSave();
  st.pendingPhotoFor = mealId;
  const inp = album ? $('#albumIn') : $('#camIn');
  inp.value = '';
  inp.click(); // 必须在点击事件里同步调用，iOS 才会打开相机
}
async function onFiles(files) {
  let id = st.pendingPhotoFor;
  st.pendingPhotoFor = null;
  if (!id || !files.length) return; // 退出相机没拍：不记
  let m;
  if (id === NEW) { // 开吃时间 = 点「开吃」那一刻
    m = newMeal(st.pendingStart || localIso());
    await putMeal(m);
    id = m.id;
  } else {
    m = (await allMeals()).find((x) => x.id === id);
  }
  if (!m) return;
  toast('正在保存照片…');
  for (const f of files) {
    const blob = await shrink(f);
    const pid = uid();
    await putPhoto({ id: pid, mealId: id, blob, takenAt: localIso(f.lastModified ? new Date(f.lastModified) : new Date()), type: 'image/jpeg' });
    m.photos.push(pid);
  }
  await putMeal(m);
  toast(files.length > 1 ? `存了 ${files.length} 张` : '照片已存');
  await load();
  if (st.editing === id) refreshSheetPhotos(st.meals.find((x) => x.id === id));
  else openEdit(id);
}
$('#camIn').addEventListener('change', (e) => onFiles([...e.target.files]));
$('#camIn').addEventListener('cancel', () => { st.pendingPhotoFor = null; });
$('#albumIn').addEventListener('change', (e) => onFiles([...e.target.files]));

const newMeal = (start) => ({ id: uid(), start, end: null, durationMin: null, snack: false, text: '', photos: [], test: false, group: '', subject: '', note: '', createdAt: Date.now(), deleted: false });
async function startMeal(withPhoto) {
  if (withPhoto) { // 只开相机；拍了照才记，退出相机就当没点
    st.pendingStart = localIso();
    askPhoto(NEW); // 必须在点击里同步调用，iOS 才会打开相机
    return;
  }
  const m = newMeal(localIso());
  await putMeal(m);
  await load();
  openEdit(m.id);
}

// ---------- 导出 ----------
async function exportZip(all) {
  const t0 = LS.get('lastExport') || 0;
  const list = all ? st.meals : unexported();
  if (!list.length) { toast('没有需要导出的'); return; }
  const files = [];
  const meals = [];
  for (const m of list) {
    const ph = [];
    for (const pid of m.photos) {
      const p = await getPhoto(pid);
      if (!p) continue;
      const name = `photos/${pid}.jpg`;
      files.push({ name, data: new Uint8Array(await p.blob.arrayBuffer()) });
      ph.push({ id: pid, file: name, takenAt: p.takenAt });
    }
    meals.push({ ...m, photos: ph, durationMin: durMin(m) });
  }
  const meta = { app: 'meallog', version: 1, exportedAt: localIso(), tzOffsetMin: -new Date().getTimezoneOffset(), since: all ? null : t0, meals };
  files.unshift({ name: 'meals.json', data: new TextEncoder().encode(JSON.stringify(meta, null, 1)) });
  const blob = makeZip(files);
  const fname = `meallog_${localIso().replace(/[-:]/g, '').replace('T', '_')}.zip`;
  const file = new File([blob], fname, { type: 'application/zip' });
  const markDone = () => { LS.set('lastExport', Date.now()); LS.set('lastExportName', fname); render(); };
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: fname });
      markDone();
      toast('已导出。记得选「存储到文件」→ OneDrive 的 MealLog 文件夹');
    } catch (e) {
      if (e.name !== 'AbortError') toast('导出失败：' + e.message);
    }
  } else {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = fname; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    markDone();
    toast('已下载 ' + fname);
  }
}

// ---------- 渲染 ----------
function render() {
  const app = $('#app');
  if (!LS.get('invited')) return renderGate(app);
  const ux = unexported().length;
  const days = {};
  for (const m of st.meals.filter((x) => !x.deleted)) (days[m.start.slice(0, 10)] ??= []).push(m);
  app.innerHTML = `<div class="wrap">
    <div class="top"><h1>吃饭记录</h1>
      <button class="badge ${ux ? '' : 'ok'}" id="bExport">${ux ? `${ux} 顿没导出 · 导出` : '都已导出'}</button></div>
    <button class="big go" id="bStart" style="margin-top:8px">开吃<small>拍一张照就记下这一顿（时间按点按钮那一刻）</small></button>
    <div class="row" style="margin-top:8px"><button id="bStartNoPh">开吃（不拍照）</button><button id="bManual">补记一顿</button></div>
    ${Object.keys(days).length ? Object.entries(days).map(([d, ms]) => `<div class="day">${dayLabel(d)}</div>${ms.map(mealRow).join('')}`).join('')
      : '<div class="empty-list">还没有记录。吃饭前点上面的「开吃」。</div>'}
    <div class="foot"><button class="link" id="bMore">导出全部 · 说明</button></div>
  </div>`;
  $('#bExport').onclick = () => exportZip(false);
  $('#bMore').onclick = openMore;
  $('#bStart').onclick = () => startMeal(true);
  $('#bStartNoPh').onclick = () => startMeal(false);
  $('#bManual').onclick = async () => {
    const m = newMeal(localIso().slice(0, 14) + '00:00');
    m.manual = true;
    await putMeal(m); await load(); openEdit(m.id);
  };
  app.querySelectorAll('.meal').forEach((el) => (el.onclick = () => openEdit(el.dataset.id)));
  app.querySelectorAll('.meal .pic[data-ph]').forEach(async (el) => { const u = await photoUrl(el.dataset.ph); if (u) el.innerHTML = `<img src="${u}" alt="">`; });
}
function dayLabel(d) {
  const today = localIso().slice(0, 10);
  const y = localIso(new Date(Date.now() - 864e5)).slice(0, 10);
  const wk = '日一二三四五六'[parseLocal(d).getDay()];
  return (d === today ? '今天 ' : d === y ? '昨天 ' : '') + `${d.slice(5).replace('-', '/')} 周${wk}`;
}
function mealRow(m) {
  const t = LS.get('lastExport') || 0;
  const dur = durMin(m);
  return `<div class="meal" data-id="${m.id}">
    <div class="pic" ${m.photos[0] ? `data-ph="${m.photos[0]}"` : ''}></div>
    <div class="info">
      <div class="t1"><b>${SLOT[slotOf(m)]}</b> ${hm(m.start)}${dur != null ? ` · 用时 ${dur} 分钟` : ''}
        ${m.test ? `<span class="tag test">测试${m.group ? ' ' + esc(m.group) : ''}</span>` : ''}${m.updatedAt > t ? '<span class="tag new">未导出</span>' : ''}</div>
      <div class="t2 ${m.text ? '' : 'empty'}">${m.text ? esc(m.text) : '还没写吃了什么'}</div>
    </div></div>`;
}
async function fillThumbs(box, m, removable) {
  box.innerHTML = '';
  for (const pid of m.photos) {
    const d = document.createElement('div'); d.className = 'thumb';
    const u = await photoUrl(pid);
    d.innerHTML = `<img src="${u}" alt="">${removable ? `<button class="x" data-del="${pid}" aria-label="删除照片">✕</button>` : ''}`;
    box.appendChild(d);
  }
  if (removable) {
    const a = document.createElement('button'); a.className = 'addph'; a.textContent = '+ 拍照'; a.onclick = () => askPhoto(m.id); box.appendChild(a);
    const b = document.createElement('button'); b.className = 'addph'; b.textContent = '+ 相册'; b.onclick = () => askPhoto(m.id, true); box.appendChild(b);
    box.querySelectorAll('[data-del]').forEach((x) => (x.onclick = async (e) => {
      e.stopPropagation();
      if (!confirm('删掉这张照片？')) return;
      await flushSave();
      m.photos = m.photos.filter((p) => p !== x.dataset.del);
      await delPhoto(x.dataset.del); await putMeal(m); await load(); refreshSheetPhotos(m);
    }));
  }
}

// ---------- 编辑（自动保存） ----------
let saveTimer = null, saveFn = null;
async function flushSave() { clearTimeout(saveTimer); if (saveFn) { const f = saveFn; saveFn = null; await f(); } }
function closeSheet() { flushSave(); st.editing = null; document.querySelector('.sheet-bg')?.remove(); }
function refreshSheetPhotos(m) { const box = $('#eThumbs'); if (box && m) fillThumbs(box, m, true); }
function openEdit(id) {
  const m = st.meals.find((x) => x.id === id);
  if (!m) return;
  document.querySelector('.sheet-bg')?.remove();
  st.editing = id;
  // 新加的一顿（还没写内容、没标测试餐）：列出最近 30 天的测试餐当模板，同组同内容的只留最新一顿
  const tpls = [];
  if (!m.text && !m.test) {
    const since = localIso(new Date(Date.now() - 30 * 864e5));
    const seen = new Set();
    for (const x of st.meals) {
      if (x.id === m.id || x.deleted || !x.test || x.start < since) continue;
      const k = (x.group || '') + '|' + (x.text || '');
      if (seen.has(k)) continue;
      seen.add(k); tpls.push(x);
      if (tpls.length >= 4) break;
    }
  }
  const bg = document.createElement('div'); bg.className = 'sheet-bg';
  bg.innerHTML = `<div class="sheet">
    <div class="bar"><h3>这一顿</h3><span class="help" id="eStatus">改动会自动保存</span><button class="primary" id="eDone">完成</button></div>
    <div class="thumbs" id="eThumbs"></div>
    ${tpls.length ? `<div class="tpl" id="eTpl"><div class="help">照最近的测试餐填（点一下填进来，还能再改）：</div>
      ${tpls.map((t, i) => `<button class="chip" data-tpl="${i}"><b>${esc(t.group || '测试餐')}</b>${t.subject ? ' · ' + esc(t.subject) : ''}<span>${esc(t.text || '（没写内容）')}</span></button>`).join('')}</div>` : ''}
    <label class="f">开吃时间</label><input type="datetime-local" step="60" id="eStart" value="${m.start.slice(0, 16)}">
    <label class="f">用时（分钟）</label><input type="number" inputmode="numeric" min="0" max="600" id="eDur" placeholder="可以不填" value="${m.durationMin ?? ''}">
    <div class="chk"><input type="checkbox" id="eSnack" ${m.snack ? 'checked' : ''}><label for="eSnack">加餐</label></div>
    <p class="help">不勾就是正餐，按开吃时间自动算：11 点前早餐，11–16 点午餐，16 点以后晚餐。现在算作 <b id="eSlotName">${SLOT[slotOf(m)]}</b>。</p>
    <label class="f">吃了什么</label><textarea id="eText" placeholder="例：牛角包 1、煎蛋 1、豆浆">${esc(m.text)}</textarea>
    <div class="chk"><input type="checkbox" id="eTest" ${m.test ? 'checked' : ''}><label for="eTest">这是测试餐</label></div>
    <div id="eTestBox" ${m.test ? '' : 'hidden'}>
      <label class="f">测试组</label><input id="eGroup" placeholder="例：测试餐17" value="${esc(m.group)}">
      <label class="f">测试对象（这次变的是什么）</label><input id="eSubject" placeholder="例：基准 / 苹果醋 / 餐后快走" value="${esc(m.subject)}">
      <p class="help">和电脑上表格的「测试餐」「测试对象」两列同一个意思。现在不想填可以空着，回头在电脑上补。</p>
    </div>
    <label class="f">备注</label><textarea id="eNote" placeholder="例：餐前喝了咖啡、睡得少">${esc(m.note)}</textarea>
    <div style="margin-top:18px"><button class="danger" id="eDel" style="width:100%">删除这一顿</button></div>
  </div>`;
  document.body.appendChild(bg);
  fillThumbs($('#eThumbs', bg), m, true);
  const status = (t) => { const e = $('#eStatus', bg); if (e) e.textContent = t; };
  const save = async () => {
    const sv = $('#eStart', bg).value;
    const dv = $('#eDur', bg).value.trim();
    const dur = dv === '' ? null : Math.round(Number(dv));
    if (dv !== '' && !(dur >= 0 && dur <= 600)) { status('用时要填 0–600 的分钟数'); return; }
    if (sv && sv !== m.start.slice(0, 16)) m.start = sv + ':00'; // 没改到分钟就保留按钮记的秒
    Object.assign(m, { durationMin: dur, end: null, snack: $('#eSnack', bg).checked, text: $('#eText', bg).value.trim(), test: $('#eTest', bg).checked,
      group: $('#eGroup', bg).value.trim(), subject: $('#eSubject', bg).value.trim(), note: $('#eNote', bg).value.trim() });
    await putMeal(m);
    const sn = $('#eSlotName', bg); if (sn) sn.textContent = SLOT[slotOf(m)];
    status('已自动保存 ' + localIso().slice(11, 16));
    render();
  };
  const schedule = () => { status('保存中…'); saveFn = save; clearTimeout(saveTimer); saveTimer = setTimeout(flushSave, 500); };
  bg.querySelectorAll('input:not([type=file]), textarea').forEach((el) =>
    el.addEventListener(el.type === 'checkbox' || el.type === 'datetime-local' ? 'change' : 'input', schedule));
  $('#eTest', bg).addEventListener('change', (e) => ($('#eTestBox', bg).hidden = !e.target.checked));
  bg.querySelectorAll('[data-tpl]').forEach((b) => (b.onclick = () => {
    const t = tpls[+b.dataset.tpl];
    $('#eText', bg).value = t.text || '';
    $('#eTest', bg).checked = true; $('#eTestBox', bg).hidden = false;
    $('#eGroup', bg).value = t.group || '';
    $('#eSubject', bg).value = t.subject || '';
    $('#eSnack', bg).checked = !!t.snack;
    $('#eTpl', bg).remove();
    schedule();
    toast('已照「' + (t.group || '测试餐') + '」填好，可以再改');
  }));
  bg.addEventListener('click', (e) => { if (e.target === bg) closeSheet(); });
  $('#eDone', bg).onclick = closeSheet;
  $('#eDel', bg).onclick = async () => {
    if (!confirm('删除这一顿？（导出时会告诉电脑端这一顿删了）')) return;
    clearTimeout(saveTimer); saveFn = null;
    m.deleted = true; await putMeal(m); closeSheet(); await load(); toast('已删除');
  };
}
// 切到后台 / 锁屏前把没存的改动存掉
document.addEventListener('visibilitychange', () => { if (document.hidden) flushSave(); });
window.addEventListener('pagehide', () => { flushSave(); });

// ---------- 更多 / 说明 ----------
async function openMore() {
  closeSheet();
  let usage = '';
  try { const e = await navigator.storage.estimate(); usage = `${(e.usage / 1048576).toFixed(1)} MB`; } catch { /* 不支持 */ }
  const persisted = await navigator.storage?.persisted?.().catch(() => false);
  const last = LS.get('lastExport');
  const n = st.meals.filter((m) => !m.deleted).length;
  const bg = document.createElement('div'); bg.className = 'sheet-bg';
  bg.innerHTML = `<div class="sheet">
    <div class="bar"><h3>导出 · 说明</h3><button id="mClose">关闭</button></div>
    <div class="card">
      <b>导出</b>
      <p class="help">「导出」只打包上次导出之后新记或改过的餐；「导出全部」打包所有记录（换手机或怕漏时用）。导出后在分享菜单选「存储到文件」→ OneDrive → <b>Health/MealLog</b> 文件夹，电脑上的 MealCurve 点「重新导入」就会读进去。重复导出没关系，电脑端按每一顿的编号合并。</p>
      <p class="help">上次导出：${last ? new Date(last).toLocaleString() + '（' + esc(LS.get('lastExportName') || '') + '）' : '还没导出过'}</p>
      <div class="row" style="margin-top:10px"><button class="primary" id="mExp">导出新的</button><button id="mAll">导出全部</button></div>
    </div>
    <div class="card">
      <b>数据存在哪</b>
      <p class="help">所有记录和照片只存在这台手机的这个 app 里（共 ${n} 顿${usage ? '，占 ' + usage : ''}），不会上传到任何地方。<b>删掉这个 app 或清除 Safari 网站数据，没导出的记录会丢</b>，所以顶部会一直提示还有几顿没导出。${persisted ? '' : '<br>系统还没把这里标成「长期保存」，加到主屏幕后用一阵子通常就会。'}</p>
    </div>
    <div class="card">
      <b>装到主屏幕</b>
      <p class="help">用 Safari 打开这个网址 → 底部「分享」→「添加到主屏幕」。之后从主屏幕图标打开，全屏、没网也能用。</p>
    </div>
  </div>`;
  document.body.appendChild(bg);
  bg.onclick = (e) => { if (e.target === bg) bg.remove(); };
  $('#mClose', bg).onclick = () => bg.remove();
  $('#mExp', bg).onclick = () => { bg.remove(); exportZip(false); };
  $('#mAll', bg).onclick = () => { bg.remove(); exportZip(true); };
}

// ---------- 邀请码 ----------
async function sha256(s) { const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)); return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join(''); }
function renderGate(app) {
  app.innerHTML = `<div class="wrap gate"><h1>吃饭记录</h1><p class="help">第一次打开需要邀请码</p>
    <input id="gCode" autocomplete="off" autocapitalize="characters" placeholder="XXXXX-XXXXX"><button class="primary" id="gGo" style="width:100%">进入</button></div>`;
  const go = async () => {
    const raw = $('#gCode').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const code = raw.slice(0, 5) + '-' + raw.slice(5);
    if (await sha256('meallog:' + code) === INVITE_HASH) { LS.set('invited', true); navigator.storage?.persist?.(); render(); }
    else toast('邀请码不对');
  };
  $('#gGo').onclick = go;
  $('#gCode').onkeydown = (e) => { if (e.key === 'Enter') go(); };
}

function toast(t) { const e = $('#toast'); e.textContent = t; e.hidden = false; clearTimeout(toast.h); toast.h = setTimeout(() => (e.hidden = true), 3200); }

// 回到前台时刷新计时和列表（锁屏回来）
document.addEventListener('visibilitychange', () => { if (!document.hidden && !st.editing) load(); });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
window.__ml = { st, load, allMeals };
load().catch((e) => { $('#app').innerHTML = `<div class="wrap"><p>打不开本地数据库：${esc(e.message)}</p><p class="help">Safari 无痕模式下不能用。</p></div>`; });
