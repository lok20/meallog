// 吃饭记录：手机上记开吃时间、用时、照片和简单内容，改动自动保存；数据只存在本机（IndexedDB），
// 定期导出成 zip（meals.json + photos/）存到 OneDrive，给电脑上的 MealCurve 读。
import { makeZip } from './zip.js';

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
const isEx = (m) => m.kind === 'exercise';
function normalize(m) {
  if (isEx(m)) { // 运动：种类、开始时间、时长（分钟，可空=还没记）、备注
    m.photos ??= [];
    if (m.durationMin === undefined) m.durationMin = m.end ? Math.round((parseLocal(m.end) - parseLocal(m.start)) / 60000) : null; // v14 记的是结束时间
    delete m.end;
    return m;
  }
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
const delMealHard = (id) => tx('meals', 'readwrite', (s) => s.delete(id)); // 只给「取消」刚新建、还没导出过的餐用

// ---------- 照片：压到长边 1600px 的 JPEG，省手机空间 ----------
async function shrink(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; setTimeout(() => rej(new Error('解码超时')), 8000); });
    const k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return await new Promise((res) => { c.toBlob((b) => res(b || file), 'image/jpeg', 0.82); setTimeout(() => res(file), 8000); });
  } catch { return file; } finally { URL.revokeObjectURL(url); }
}
const urlCache = new Map();
const origFiles = new Map(); // 这次打开 app 拍的原图；关掉 app 后就只剩压缩版
// 网页 app 没法直接写相册：只能弹出分享菜单，你点「存储图像」
let sharing = false; // iPhone 同一时间只能开一个分享菜单，连点会报 share is already in progress
async function saveToAlbum(m, btn) {
  if (sharing) return;
  sharing = true;
  try { await saveToAlbum1(m, btn); } finally { sharing = false; }
}
async function saveToAlbum1(m, btn) {
  const recs = (await Promise.all(m.photos.map(getPhoto))).filter(Boolean);
  const todo = recs.filter((p) => !p.savedAt);
  const pick = todo.length ? todo : recs;
  const files = pick.map((p) => origFiles.get(p.id) || new File([p.blob], `${p.id}.jpg`, { type: 'image/jpeg' }));
  if (!files.length) return;
  try {
    await navigator.share({ files });
    for (const p of pick) await putPhoto({ ...p, savedAt: Date.now() });
    toast('点了「存储图像」的话，已经在相册里了');
    updateAlbumBtn(m, btn);
  } catch (e) {
    if (e.name === 'NotAllowedError') toast('手机没让弹出来，再点一次');
    else if (e.name !== 'AbortError') toast('没存上：' + e.message);
  }
}
const canShareFiles = () => !!(navigator.canShare && navigator.canShare({ files: [new File([''], 'x.jpg', { type: 'image/jpeg' })] }));
// 拍完盖一层只有一个大按钮的确认，点一下弹分享菜单。
// 不在相机返回时直接弹：iPhone 那一刻不让弹，而且挂着的分享会卡住照片读取（v10/v11 踩过）
function askSaveAlbum(id) {
  const bg = document.createElement('div'); bg.className = 'sheet-bg';
  bg.innerHTML = `<div class="sheet menu"><p class="help" style="margin:0 0 6px">照片已存进 app，<b>还没进相册</b>。要存一份到手机相册吗？</p>
    <button class="primary" id="saGo">存到手机相册<small>弹出菜单后点「存储图像」</small></button><button id="saNo">不用</button></div>`;
  document.body.appendChild(bg);
  $('#saNo', bg).onclick = () => bg.remove();
  $('#saGo', bg).onclick = () => { bg.remove(); const m = st.meals.find((x) => x.id === id); if (m) saveToAlbum(m, $('#eAlbum')); };
}
async function updateAlbumBtn(m, btn) {
  if (!btn) return;
  if (!m.photos.length || !canShareFiles()) { btn.hidden = true; return; }
  const recs = (await Promise.all(m.photos.map(getPhoto))).filter(Boolean);
  const n = recs.filter((p) => !p.savedAt).length;
  btn.hidden = false;
  btn.className = n ? 'primary album' : 'album';
  btn.textContent = n ? `存到手机相册（${n} 张还没存）` : '再存一次到相册（都存过了）';
}
async function photoUrl(id) {
  if (urlCache.has(id)) return urlCache.get(id);
  const p = await getPhoto(id);
  const u = p ? URL.createObjectURL(p.blob) : '';
  urlCache.set(id, u);
  return u;
}

// ---------- 状态 ----------
const st = { meals: [], editing: null, pendingPhotoFor: null, pendingStart: null, sel: null }; // sel：多选模式下选中的 id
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
async function onFiles(files, fromCam = false) {
  let id = st.pendingPhotoFor;
  st.pendingPhotoFor = null;
  if (!id || !files.length) return; // 退出相机没拍：不记
  const askAlbum = fromCam && canShareFiles(); // 相机拍的才问存相册（从相册选的本来就在相册里）
  let m, created = false;
  if (id === NEW) { // 开吃时间 = 点「开吃」那一刻
    m = newMeal(st.pendingStart || localIso());
    try { await putMeal(m); } catch (e) { toast('没存上：' + (e?.message || e) + '（手机空间不够？）'); return; }
    id = m.id; created = true;
  } else {
    m = (await allMeals()).find((x) => x.id === id);
  }
  if (!m) return;
  toast('正在保存照片…');
  try {
    for (const f of files) {
      const blob = await shrink(f);
      const pid = uid();
      await putPhoto({ id: pid, mealId: id, blob, takenAt: localIso(f.lastModified ? new Date(f.lastModified) : new Date()), type: 'image/jpeg' });
      m.photos.push(pid);
      origFiles.set(pid, f); // 原图留在内存里，存相册时用原图（app 里存的是压缩过的）
    }
    await putMeal(m);
    toast(files.length > 1 ? `${files.length} 张照片已存进 app` : '照片已存进 app');
  } catch (e) {
    // 多半是手机空间不够。刚为这张照片新建的空记录删掉，免得留一条没照片的
    if (created && !m.photos.length) { try { m.deleted = true; await putMeal(m); } catch { /* 也写不进去就算了 */ } }
    else if (m.photos.length) { try { await putMeal(m); } catch { /* 同上 */ } }
    toast('照片没存上：' + (e?.message || e) + '（手机空间不够？）');
    await load();
    return;
  }
  await load();
  if (st.editing === id) refreshSheetPhotos(st.meals.find((x) => x.id === id));
  else openEdit(id, created);
  if (askAlbum && st.editing === id) askSaveAlbum(id);
}
$('#camIn').addEventListener('change', (e) => onFiles([...e.target.files], true));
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
  openEdit(m.id, true);
}

// ---------- 运动 ----------
// 记的是开始时间 + 时长；导出时顺手算出结束时间给电脑端
const EX_DEFAULT = ['慢跑', '游泳', '走路', '力量', '深蹲', '比目鱼肌'];
const exTypeList = () => { const t = LS.get('exTypes'); return Array.isArray(t) ? t : [...EX_DEFAULT]; };
const saveExTypes = (t) => LS.set('exTypes', t);
const newEx = (start, type) => ({ id: uid(), kind: 'exercise', start, durationMin: null, type, note: '', photos: [], createdAt: Date.now(), deleted: false });
const exMin = (m) => m.durationMin ?? null;
const minsSince = (iso) => Math.max(0, Math.round((Date.now() - parseLocal(iso).getTime()) / 60000));
// 点「运动」那一刻就是开始时间；选完种类才真正记下
function openExPicker(start = localIso()) {
  const types = exTypeList();
  const bg = document.createElement('div'); bg.className = 'sheet-bg';
  bg.innerHTML = `<div class="sheet menu">
    <p class="help" style="margin:0 0 4px">开始运动：<b>${hm(start)}</b>（按点「运动」那一刻）。选一种：</p>
    <div class="exgrid">${types.map((t) => `<button class="extype" data-t="${esc(t)}">${esc(t)}</button>`).join('')}</div>
    ${types.length ? '' : '<p class="help">还没有类别，点下面「管理类别」加。</p>'}
    <div class="row" style="margin-top:8px"><input id="xOther" placeholder="别的，自己写（会加进类别）"><button id="xOtherGo" style="flex:none">开始</button></div>
    <button id="xManage">管理类别（增加 / 改名 / 删除）</button>
    <button id="xCancel">取消</button></div>`;
  document.body.appendChild(bg);
  const go = async (type) => {
    type = type.trim(); if (!type) return;
    const list = exTypeList(); if (!list.includes(type)) saveExTypes([...list, type]);
    bg.remove();
    const m = newEx(start, type);
    await putMeal(m); await load();
    toast(`开始记运动：${type} ${hm(start)}。做完点卡片上的「结束」`);
  };
  bg.querySelectorAll('.extype').forEach((b) => (b.onclick = () => go(b.dataset.t)));
  $('#xOtherGo', bg).onclick = () => go($('#xOther', bg).value);
  $('#xManage', bg).onclick = () => { bg.remove(); openExTypes(() => openExPicker(start)); }; // 管理完回来，开始时间不变
  $('#xCancel', bg).onclick = () => bg.remove();
  bg.onclick = (e) => { if (e.target === bg) bg.remove(); };
}
// 管理类别：改名、删除、增加、排序不做。改名 / 删除只影响以后选的，已经记下的运动不变
function openExTypes(back) {
  let list = exTypeList();
  const bg = document.createElement('div'); bg.className = 'sheet-bg';
  const draw = () => {
    bg.innerHTML = `<div class="sheet">
      <div class="bar"><h3>运动类别</h3><button class="primary" id="tDone">完成</button></div>
      <p class="help">直接改名字就是改名（自动保存）；✕ 删除。只影响以后选的，已经记下的运动不会变。</p>
      ${list.map((t, i) => `<div class="row trow"><input data-i="${i}" value="${esc(t)}"><button class="danger" data-del="${i}" style="flex:none" aria-label="删除">✕</button></div>`).join('')}
      <div class="row trow"><input id="tNew" placeholder="新类别，例：跳绳"><button id="tAdd" style="flex:none">增加</button></div>
      <button class="link" id="tReset" style="margin-top:10px">恢复默认类别</button>
    </div>`;
    bg.querySelectorAll('input[data-i]').forEach((inp) => inp.addEventListener('input', () => {
      const v = inp.value.trim(); if (v) { list[+inp.dataset.i] = v; saveExTypes(list); }
    }));
    bg.querySelectorAll('[data-del]').forEach((b) => (b.onclick = () => {
      const t = list[+b.dataset.del];
      if (!confirm(`删除类别「${t}」？（已经记下的运动不变）`)) return;
      list.splice(+b.dataset.del, 1); saveExTypes(list); draw();
    }));
    const add = () => { const v = $('#tNew', bg).value.trim(); if (!v) return; if (!list.includes(v)) { list.push(v); saveExTypes(list); } draw(); };
    $('#tAdd', bg).onclick = add;
    $('#tNew', bg).addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
    $('#tReset', bg).onclick = () => { if (!confirm('恢复成默认的 6 个类别？你加的会去掉。')) return; list = [...EX_DEFAULT]; saveExTypes(list); draw(); };
    $('#tDone', bg).onclick = () => { list = list.filter(Boolean); saveExTypes([...new Set(list)]); bg.remove(); back?.(); };
  };
  draw();
  document.body.appendChild(bg);
}
// 点「结束」：时长先按「现在 − 开始」算好填上，可以马上改
function openEndEx(id) {
  const m = st.meals.find((x) => x.id === id);
  if (!m) return;
  const guess = minsSince(m.start);
  const bg = document.createElement('div'); bg.className = 'sheet-bg';
  bg.innerHTML = `<div class="sheet menu">
    <p class="help" style="margin:0 0 6px">${esc(m.type)} · ${hm(m.start)} 开始</p>
    <label class="f" for="eMin">时长（分钟）</label>
    <input type="number" inputmode="numeric" min="0" max="600" id="eMin" value="${Math.min(guess, 600)}">
    ${guess > 240 ? `<p class="help" style="color:var(--warn)">从开始到现在已经 ${Math.round(guess / 60)} 小时，是不是忘了点结束？改成实际时长。</p>` : '<p class="help">按「现在 − 开始时间」算的，不对就直接改。</p>'}
    <button class="primary" id="eSave">保存</button><button id="eNo">取消</button></div>`;
  document.body.appendChild(bg);
  const inp = $('#eMin', bg);
  setTimeout(() => { inp.focus(); inp.select(); }, 50);
  const save = async () => {
    const v = Math.round(Number(inp.value));
    if (inp.value.trim() === '' || !(v >= 0 && v <= 600)) { toast('时长要填 0–600 的分钟数'); return; }
    bg.remove();
    const cur = st.meals.find((x) => x.id === id) || m;
    cur.durationMin = v; await putMeal(cur); await load();
    toast(`${cur.type} ${v} 分钟，已存`);
  };
  $('#eSave', bg).onclick = save;
  inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
  $('#eNo', bg).onclick = () => bg.remove();
}

// 复制一顿：吃的东西一样（内容、加餐、测试餐信息），开吃时间换成现在；照片、用时、备注不带（那是那一顿自己的）
async function copyMeal(id) {
  const src = st.meals.find((x) => x.id === id);
  if (!src) return;
  if (isEx(src)) { // 运动：同一种，开始时间是现在
    const e = newEx(localIso(), src.type); await putMeal(e); await load();
    toast(`开始记运动：${src.type} ${hm(e.start)}`); return;
  }
  const m = newMeal(localIso());
  Object.assign(m, { text: src.text, snack: src.snack, test: src.test, group: src.group, subject: src.subject });
  await putMeal(m);
  await load();
  toast('已复制成新的一顿，时间是现在');
  openEdit(m.id, true);
}
async function deleteSelected() {
  const ids = [...(st.sel || [])];
  if (!ids.length) return;
  if (!confirm(`删除选中的 ${ids.length} 条？（导出时会告诉电脑端这些删了）`)) return;
  for (const id of ids) { const m = st.meals.find((x) => x.id === id); if (m) { m.deleted = true; await putMeal(m); } }
  st.sel = null;
  await load();
  toast(`已删除 ${ids.length} 条`);
}
// 长按卡片弹出的菜单
function openCardMenu(id) {
  const m = st.meals.find((x) => x.id === id);
  if (!m) return;
  const bg = document.createElement('div'); bg.className = 'sheet-bg';
  bg.innerHTML = `<div class="sheet menu">
    <p class="help" style="margin:0 0 10px">${isEx(m) ? `运动 ${hm(m.start)} · ${esc(m.type)}` : `${SLOT[slotOf(m)]} ${hm(m.start)} · ${m.text ? esc(m.text) : '还没写吃了什么'}`}</p>
    <button class="primary" id="cCopy">${isEx(m) ? `再来一次「${esc(m.type)}」<small>开始时间是现在</small>` : '复制成新的一顿<small>内容一样，开吃时间是现在</small>'}</button>
    <button id="cSel">多选（可批量删除）</button>
    <button id="cCancel">取消</button></div>`;
  document.body.appendChild(bg);
  const close = () => bg.remove();
  bg.onclick = (e) => { if (e.target === bg) close(); };
  $('#cCancel', bg).onclick = close;
  $('#cCopy', bg).onclick = () => { close(); copyMeal(id); };
  $('#cSel', bg).onclick = () => { close(); st.sel = new Set([id]); render(); };
}
// 长按 0.5 秒（手指不动）算长按；滑动列表不算
function bindLongPress(el, fn) {
  let t = null, x0 = 0, y0 = 0;
  const clear = () => { clearTimeout(t); t = null; };
  el.addEventListener('pointerdown', (e) => {
    x0 = e.clientX; y0 = e.clientY; clear();
    delete el.dataset.lp; // 有的手机长按松手后不再发 click，标记不能留到下一次点
    t = setTimeout(() => {
      t = null; el.dataset.lp = '1'; navigator.vibrate?.(15); fn();
      setTimeout(() => delete el.dataset.lp, 800);
    }, 500);
  });
  el.addEventListener('pointermove', (e) => { if (t && Math.hypot(e.clientX - x0, e.clientY - y0) > 10) clear(); });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach((n) => el.addEventListener(n, clear));
  el.addEventListener('contextmenu', (e) => e.preventDefault());
}

// ---------- 导出 ----------
async function exportZip(all) {
  const t0 = LS.get('lastExport') || 0;
  const list = all ? st.meals : unexported();
  if (!list.length) { toast('没有需要导出的'); return; }
  const files = [];
  const meals = [], exercises = [];
  for (const m of list) {
    if (isEx(m)) { exercises.push({ id: m.id, type: m.type, start: m.start, durationMin: exMin(m), end: endOf(m.start, exMin(m)), note: m.note, createdAt: m.createdAt, updatedAt: m.updatedAt, deleted: m.deleted }); continue; }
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
  const meta = { app: 'meallog', version: 1, exportedAt: localIso(), tzOffsetMin: -new Date().getTimezoneOffset(), since: all ? null : t0, meals, exercises };
  files.unshift({ name: 'meals.json', data: new TextEncoder().encode(JSON.stringify(meta, null, 1)) });
  const blob = makeZip(files);
  const fname = `meallog_${localIso().replace(/[-:]/g, '').replace('T', '_')}.zip`;
  const file = new File([blob], fname, { type: 'application/zip' });
  const tMark = Date.now(); // 打包那一刻；之后再改的餐下次还会导出
  const markDone = () => { LS.set('lastExport', tMark); LS.set('lastExportName', fname); render(); };
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    const share = async () => {
      try {
        await navigator.share({ files: [file], title: fname });
        // 分享菜单里点了任何一项都会走到这里（包括「拷贝」），所以问一句再标记
        if (confirm('存进 OneDrive 的 MealLog 文件夹了吗？\n\n点「好」：标成已导出。\n点「取消」：不标，下次「导出」还会带上这些。')) {
          markDone(); toast('已标成已导出');
        } else toast('没标记，下次导出还会带上');
      } catch (e) {
        if (e.name === 'AbortError') return;
        // 照片多时打包要好几秒，iPhone 就不认这是你点的，拒绝分享：让你再点一下
        if (e.name === 'NotAllowedError') askTapToShare(fname, share);
        else toast('导出失败：' + e.message);
      }
    };
    await share();
  } else {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = fname; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    markDone();
    toast('已下载 ' + fname);
  }
}

function askTapToShare(fname, share) {
  const bg = document.createElement('div'); bg.className = 'sheet-bg';
  bg.innerHTML = `<div class="sheet menu"><p class="help" style="margin:0 0 6px">已经打包好：${esc(fname)}</p>
    <button class="primary" id="tsGo">打开分享菜单</button><button id="tsNo">取消</button></div>`;
  document.body.appendChild(bg);
  $('#tsGo', bg).onclick = () => { bg.remove(); share(); };
  $('#tsNo', bg).onclick = () => bg.remove();
}

// ---------- 渲染 ----------
function render() {
  const app = $('#app');
  const ux = unexported().length;
  const days = {};
  const live = st.meals.filter((x) => !x.deleted);
  for (const m of live) (days[m.start.slice(0, 10)] ??= []).push(m);
  const sel = st.sel;
  const head = sel ? `<div class="selbar"><button id="sCancel">取消</button><b>已选 ${sel.size} 条</b>
      <button id="sAll">${sel.size === live.length && live.length ? '全不选' : '全选'}</button><button class="danger" id="sDel" ${sel.size ? '' : 'disabled'}>删除</button></div>`
    : `<div class="top"><h1>吃饭记录</h1>
      <button class="badge ${ux ? '' : 'ok'}" id="bExport">${ux ? `${ux} 条没导出 · 导出` : '都已导出'}</button></div>
    <button class="big go" id="bStart" style="margin-top:8px">开吃<small>拍一张照就记下这一顿（时间按点按钮那一刻）</small></button>
    <div class="row" style="margin-top:8px"><button id="bStartNoPh">开吃（不拍照）</button><button class="exbtn" id="bEx">运动</button></div>`;
  app.innerHTML = `<div class="wrap ${sel ? 'selecting' : ''}">
    ${head}
    ${Object.keys(days).length ? Object.entries(days).map(([d, ms]) => `<div class="day">${dayLabel(d)}</div>${ms.map((m) => (isEx(m) ? exRow(m) : mealRow(m))).join('')}`).join('')
      : '<div class="empty-list">还没有记录。吃饭前点上面的「开吃」。</div>'}
    ${sel ? '' : `<p class="help" style="text-align:center;margin-top:14px">长按一条可以复制或多选删除</p>
    <div class="foot"><button class="link" id="bMore">导出全部 · 说明</button><div class="help"><span class="ver">${verText()}</span> · <button class="link" id="bUpd">检查更新</button></div></div>`}
  </div>`;
  if (sel) {
    $('#sCancel').onclick = () => { st.sel = null; render(); };
    $('#sAll').onclick = () => { st.sel = sel.size === live.length ? new Set() : new Set(live.map((m) => m.id)); render(); };
    $('#sDel').onclick = deleteSelected;
  } else {
    $('#bExport').onclick = () => exportZip(false);
    $('#bMore').onclick = openMore;
    $('#bStart').onclick = () => startMeal(true);
    $('#bStartNoPh').onclick = () => startMeal(false);
    $('#bEx').onclick = () => openExPicker();
    $('#bUpd').onclick = () => checkUpdate(true);
  }
  app.querySelectorAll('[data-endex]').forEach((b) => (b.onclick = (e) => { e.stopPropagation(); openEndEx(b.dataset.endex); }));
  app.querySelectorAll('.meal').forEach((el) => {
    const id = el.dataset.id;
    el.onclick = () => {
      if (el.dataset.lp) { delete el.dataset.lp; return; } // 长按松手后的那次点击不算
      if (st.sel) { st.sel.has(id) ? st.sel.delete(id) : st.sel.add(id); render(); } else openEdit(id);
    };
    bindLongPress(el, () => { if (st.sel) { st.sel.add(id); render(); } else openCardMenu(id); });
  });
  app.querySelectorAll('.meal .pic[data-ph]').forEach(async (el) => { const u = await photoUrl(el.dataset.ph); if (u) el.innerHTML = `<img src="${u}" alt="">`; });
}
function dayLabel(d) {
  const today = localIso().slice(0, 10);
  const n = new Date(); const y = localIso(new Date(n.getFullYear(), n.getMonth(), n.getDate() - 1)).slice(0, 10); // 按日历减一天，夏令时那天也对
  const wk = '日一二三四五六'[parseLocal(d).getDay()];
  return (d === today ? '今天 ' : d === y ? '昨天 ' : '') + `${d.slice(5).replace('-', '/')} 周${wk}`;
}
function mealRow(m) {
  const t = LS.get('lastExport') || 0;
  const dur = durMin(m);
  const on = st.sel?.has(m.id);
  return `<div class="meal ${on ? 'on' : ''}" data-id="${m.id}">
    ${st.sel ? `<span class="tick">${on ? '✓' : ''}</span>` : ''}
    <div class="pic" ${m.photos[0] ? `data-ph="${m.photos[0]}"` : ''}></div>
    <div class="info">
      <div class="t1"><b>${SLOT[slotOf(m)]}</b> ${hm(m.start)}${dur != null ? ` · 用时 ${dur} 分钟` : ''}
        ${m.test ? `<span class="tag test">测试${m.group ? ' ' + esc(m.group) : ''}</span>` : ''}${m.updatedAt > t ? '<span class="tag new">未导出</span>' : ''}</div>
      <div class="t2 ${m.text ? '' : 'empty'}">${m.text ? esc(m.text) : '还没写吃了什么'}</div>
    </div></div>`;
}
function exRow(m) {
  const t = LS.get('lastExport') || 0;
  const on = st.sel?.has(m.id);
  const min = exMin(m);
  const open = min == null;
  return `<div class="meal ex ${open ? 'open' : ''} ${on ? 'on' : ''}" data-id="${m.id}">
    ${st.sel ? `<span class="tick">${on ? '✓' : ''}</span>` : ''}
    <div class="pic exicon">运动</div>
    <div class="info">
      <div class="t1">${hm(m.start)}${open ? '' : ` · ${min} 分钟`}
        ${open ? '<span class="tag open">还没记时长</span>' : ''}${m.updatedAt > t ? '<span class="tag new">未导出</span>' : ''}</div>
      <div class="t2"><b>${esc(m.type)}</b>${m.note ? ' · ' + esc(m.note) : ''}</div>
    </div>
    ${open && !st.sel ? `<button class="endbtn" data-endex="${m.id}">结束</button>` : ''}</div>`;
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
      const cur = st.meals.find((y) => y.id === m.id) || m; // 用最新的那份，别拿旧对象覆盖
      cur.photos = cur.photos.filter((p) => p !== x.dataset.del);
      await delPhoto(x.dataset.del); await putMeal(cur); await load(); refreshSheetPhotos(st.meals.find((y) => y.id === m.id));
    }));
  }
}

// ---------- 编辑（自动保存） ----------
let saveTimer = null, saveFn = null;
async function flushSave() { clearTimeout(saveTimer); if (saveFn) { const f = saveFn; saveFn = null; await f(); } }
function closeSheet() {
  flushSave().then(() => { if (reloadAfterEdit) location.reload(); });
  st.editing = null; document.querySelector('.sheet-bg')?.remove();
}
function refreshSheetPhotos(m) { const box = $('#eThumbs'); if (box && m) { fillThumbs(box, m, true); updateAlbumBtn(m, $('#eAlbum')); } }
function openEdit(id, isNew = false) { // isNew：刚新建的这一顿，「完成」旁边多一个「取消」= 不记
  const m = st.meals.find((x) => x.id === id);
  if (!m) return;
  if (isEx(m)) return openExEdit(id);
  document.querySelector('.sheet-bg')?.remove();
  st.editing = id;
  // 勾了「这是测试餐」、还没填测试组时：列出最近 30 天的测试餐当模板，同组同内容的只留最新一顿
  const tpls = [];
  if (!m.group) {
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
    <div class="bar"><h3>这一顿</h3><span class="help" id="eStatus">改动会自动保存</span>${isNew ? '<button id="eCancel">取消</button>' : ''}<button class="primary" id="eDone">完成</button></div>
    <div class="thumbs" id="eThumbs"></div>
    <button id="eAlbum" hidden></button>
    <label class="f">开吃时间</label><input type="datetime-local" step="60" id="eStart" value="${m.start.slice(0, 16)}">
    <label class="f">用时（分钟）</label><input type="number" inputmode="numeric" min="0" max="600" id="eDur" placeholder="可以不填" value="${m.durationMin ?? ''}">
    <div class="chk"><input type="checkbox" id="eSnack" ${m.snack ? 'checked' : ''}><label for="eSnack">加餐</label></div>
    <p class="help">不勾就是正餐，按开吃时间自动算：11 点前早餐，11–16 点午餐，16 点以后晚餐。现在算作 <b id="eSlotName">${SLOT[slotOf(m)]}</b>。</p>
    <label class="f">吃了什么</label><textarea id="eText" placeholder="例：牛角包 1、煎蛋 1、豆浆">${esc(m.text)}</textarea>
    <div class="chk"><input type="checkbox" id="eTest" ${m.test ? 'checked' : ''}><label for="eTest">这是测试餐</label></div>
    <div id="eTestBox" ${m.test ? '' : 'hidden'}>
      ${tpls.length ? `<div class="tpl" id="eTpl"><div class="help">可以照最近的测试餐填（点一下填进来，还能再改）：</div>
        ${tpls.map((t, i) => `<button class="chip" data-tpl="${i}"><b>${esc(t.group || '测试餐')}</b>${t.subject ? ' · ' + esc(t.subject) : ''}<span>${esc(t.text || '（没写内容）')}</span></button>`).join('')}</div>` : ''}
      <label class="f">测试组</label><input id="eGroup" placeholder="例：测试餐17" value="${esc(m.group)}">
      <label class="f">测试对象（这次变的是什么）</label><input id="eSubject" placeholder="例：基准 / 苹果醋 / 餐后快走" value="${esc(m.subject)}">
      <p class="help">和电脑上表格的「测试餐」「测试对象」两列同一个意思。现在不想填可以空着，回头在电脑上补。</p>
    </div>
    <label class="f">备注</label><textarea id="eNote" placeholder="例：餐前喝了咖啡、睡得少">${esc(m.note)}</textarea>
    <div style="margin-top:18px"><button class="danger" id="eDel" style="width:100%">删除这一顿</button></div>
  </div>`;
  document.body.appendChild(bg);
  fillThumbs($('#eThumbs', bg), m, true);
  updateAlbumBtn(m, $('#eAlbum', bg));
  $('#eAlbum', bg).onclick = (e) => saveToAlbum(st.meals.find((x) => x.id === id) || m, e.currentTarget);
  const status = (t) => { const e = $('#eStatus', bg); if (e) e.textContent = t; };
  // 编辑框开着时可能加/删了照片（列表会重新读一遍），保存时总用最新那份，不然旧的照片列表会把新照片盖掉
  const latest = () => st.meals.find((x) => x.id === id) || m;
  const save = async () => {
    const m = latest();
    const sv = $('#eStart', bg).value;
    const dv = $('#eDur', bg).value.trim();
    let dur = dv === '' ? null : Math.round(Number(dv));
    const badDur = dv !== '' && !(dur >= 0 && dur <= 600);
    if (badDur) dur = m.durationMin; // 用时填错只是这一项不存，其他照存
    if (sv && sv !== m.start.slice(0, 16)) m.start = sv + ':00'; // 没改到分钟就保留按钮记的秒
    Object.assign(m, { durationMin: dur, end: null, snack: $('#eSnack', bg).checked, text: $('#eText', bg).value.trim(), test: $('#eTest', bg).checked,
      group: $('#eGroup', bg).value.trim(), subject: $('#eSubject', bg).value.trim(), note: $('#eNote', bg).value.trim() });
    await putMeal(m);
    const sn = $('#eSlotName', bg); if (sn) sn.textContent = SLOT[slotOf(m)];
    status(badDur ? '用时要填 0–600 的分钟数（这项没存，其他已存）' : '已自动保存 ' + localIso().slice(11, 16));
    render();
  };
  const schedule = () => { status('保存中…'); saveFn = save; clearTimeout(saveTimer); saveTimer = setTimeout(flushSave, 500); };
  bg.querySelectorAll('input:not([type=file]), textarea').forEach((el) =>
    el.addEventListener(el.type === 'checkbox' || el.type === 'datetime-local' ? 'change' : 'input', schedule));
  $('#eTest', bg).addEventListener('change', (e) => ($('#eTestBox', bg).hidden = !e.target.checked));
  bg.querySelectorAll('[data-tpl]').forEach((b) => (b.onclick = () => {
    const t = tpls[+b.dataset.tpl];
    if (!$('#eText', bg).value.trim()) $('#eText', bg).value = t.text || ''; // 已经写了内容就不覆盖
    $('#eGroup', bg).value = t.group || '';
    $('#eSubject', bg).value = t.subject || '';
    $('#eSnack', bg).checked = !!t.snack;
    $('#eTpl', bg).remove();
    schedule();
    toast('已照「' + (t.group || '测试餐') + '」填好，可以再改');
  }));
  bg.addEventListener('click', (e) => { if (e.target === bg) closeSheet(); });
  $('#eDone', bg).onclick = closeSheet;
  if (isNew) $('#eCancel', bg).onclick = async () => {
    const cur = latest();
    const typed = $('#eText', bg).value.trim() || $('#eNote', bg).value.trim();
    if (typed && !confirm('不记这一顿？写的内容和照片都不留。')) return;
    clearTimeout(saveTimer); saveFn = null; // 没存的改动直接丢掉
    st.editing = null; bg.remove();
    for (const pid of cur.photos) await delPhoto(pid);
    await delMealHard(cur.id);
    await load();
    toast('已取消，这一顿没记');
  };
  $('#eDel', bg).onclick = async () => {
    if (!confirm('删除这一顿？（导出时会告诉电脑端这一顿删了）')) return;
    clearTimeout(saveTimer); saveFn = null;
    const m = latest(); m.deleted = true; await putMeal(m); closeSheet(); await load(); toast('已删除');
  };
}
function openExEdit(id) {
  const m = st.meals.find((x) => x.id === id);
  document.querySelector('.sheet-bg')?.remove();
  st.editing = id;
  const types = exTypeList();
  const bg = document.createElement('div'); bg.className = 'sheet-bg';
  bg.innerHTML = `<div class="sheet">
    <div class="bar"><h3>运动</h3><span class="help" id="eStatus">改动会自动保存</span><button class="primary" id="eDone">完成</button></div>
    <label class="f">运动种类</label>
    <select id="xType">${[...new Set([...types, m.type])].map((t) => `<option ${t === m.type ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>
    <label class="f">开始时间</label><input type="datetime-local" step="60" id="xStart" value="${m.start.slice(0, 16)}">
    <label class="f">时长（分钟）</label>
    <div class="row"><input type="number" inputmode="numeric" min="0" max="600" id="xDur" placeholder="还没记，可以以后补" value="${m.durationMin ?? ''}"><button id="xNow" style="flex:none">算到现在</button></div>
    <p class="help">可以以后再补。没记时长的运动，列表里用橙色显示。「算到现在」= 现在 − 开始时间。</p>
    <label class="f">备注</label><textarea id="xNote" placeholder="例：餐后 15 分钟开始、心率 120 左右">${esc(m.note)}</textarea>
    <div style="margin-top:18px"><button class="danger" id="eDel" style="width:100%">删除这条运动</button></div>
  </div>`;
  document.body.appendChild(bg);
  const status = (t) => { const e = $('#eStatus', bg); if (e) e.textContent = t; };
  const latest = () => st.meals.find((x) => x.id === id) || m;
  const save = async () => {
    const m = latest();
    const sv = $('#xStart', bg).value, dv = $('#xDur', bg).value.trim();
    if (sv && sv !== m.start.slice(0, 16)) m.start = sv + ':00';
    const dur = dv === '' ? null : Math.round(Number(dv));
    const bad = dv !== '' && !(dur >= 0 && dur <= 600);
    if (!bad) m.durationMin = dur; // 填错只是这一项不存
    m.type = $('#xType', bg).value || m.type;
    m.note = $('#xNote', bg).value.trim();
    await putMeal(m);
    status(bad ? '时长要填 0–600 的分钟数（这项没存，其他已存）' : '已自动保存 ' + localIso().slice(11, 16));
    render();
  };
  const schedule = () => { status('保存中…'); saveFn = save; clearTimeout(saveTimer); saveTimer = setTimeout(flushSave, 500); };
  bg.querySelectorAll('input, textarea, select').forEach((el) => el.addEventListener(el.type === 'datetime-local' || el.tagName === 'SELECT' ? 'change' : 'input', schedule));
  $('#xNow', bg).onclick = () => { const sv = $('#xStart', bg).value; $('#xDur', bg).value = Math.min(600, minsSince(sv ? sv + ':00' : latest().start)); schedule(); };
  bg.addEventListener('click', (e) => { if (e.target === bg) closeSheet(); });
  $('#eDone', bg).onclick = closeSheet;
  $('#eDel', bg).onclick = async () => {
    if (!confirm('删除这条运动？')) return;
    clearTimeout(saveTimer); saveFn = null;
    const m = latest(); m.deleted = true; await putMeal(m); closeSheet(); await load(); toast('已删除');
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
    <p class="help ver" style="text-align:center">${verText()}</p>
  </div>`;
  document.body.appendChild(bg);
  bg.onclick = (e) => { if (e.target === bg) bg.remove(); };
  $('#mClose', bg).onclick = () => bg.remove();
  $('#mExp', bg).onclick = () => { bg.remove(); exportZip(false); };
  $('#mAll', bg).onclick = () => { bg.remove(); exportZip(true); };
}

function toast(t) { const e = $('#toast'); e.textContent = t; e.hidden = false; clearTimeout(toast.h); toast.h = setTimeout(() => (e.hidden = true), 3200); }

// 回到前台时刷新计时和列表（锁屏回来）
document.addEventListener('visibilitychange', () => { if (!document.hidden && !st.editing) load(); });
navigator.storage?.persist?.().catch(() => {}); // 请系统把本地数据标成长期保存
let reloadAfterEdit = false;
// 版本号只在 sw.js 的 VERSION 里写一处，界面问 service worker 要
let appVer = '';
const verText = () => (appVer ? '版本 ' + appVer : '');
// 主屏幕 app 从后台切回来不会重新加载：主动去网上看最新版本号，不一样就更新并刷新
async function checkUpdate(manual) {
  try {
    const txt = await (await fetch('sw.js?check=' + Date.now(), { cache: 'no-store' })).text();
    const v = (txt.match(/VERSION = '([^']+)'/) || [])[1];
    if (!v) throw new Error('no version');
    const latestV = v.replace(/^meallog-/, '');
    if (appVer && latestV === appVer) { if (manual) toast('已经是最新版 ' + appVer); return; }
    if (!appVer && !manual) return; // 还不知道自己是哪版：等下次
    if (manual) toast('有新版本 ' + latestV + '，正在更新…');
    const r = await navigator.serviceWorker?.getRegistration();
    await r?.update();
    // 新 service worker 接管时会自动刷新；3 秒还没动静就直接刷新
    setTimeout(() => { if (st.editing) reloadAfterEdit = true; else location.reload(); }, 3000);
  } catch (e) { if (manual) toast('没检查成功（没网？）'); }
}
function askVersion() {
  const sw = navigator.serviceWorker?.controller;
  if (sw) sw.postMessage('version');
  else navigator.serviceWorker?.ready.then((r) => r.active?.postMessage('version')).catch(() => {});
}
if ('serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (!e.data?.version) return;
    appVer = String(e.data.version).replace(/^meallog-/, '');
    document.querySelectorAll('.ver').forEach((el) => (el.textContent = verText()));
  });
  askVersion();
  // 新版本装好接管后自动刷新一次，打开就是最新版（第一次装的时候不刷）
  navigator.serviceWorker.addEventListener('controllerchange', async () => {
    if (!hadController) return;
    if (st.editing) { reloadAfterEdit = true; return; }
    await flushSave(); location.reload();
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkUpdate(false); });
  setTimeout(() => checkUpdate(false), 3000); // 打开时也查一次
}
window.__ml = { st, load, allMeals };
load().catch((e) => { $('#app').innerHTML = `<div class="wrap"><p>打不开本地数据库：${esc(e.message)}</p><p class="help">Safari 无痕模式下不能用。</p></div>`; });
