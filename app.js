// 吃饭记录：手机上记开吃/吃完时间 + 照片 + 简单内容，数据只存在本机（IndexedDB），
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
const guessSlot = (iso) => { const h = parseLocal(iso).getHours(); return h >= 5 && h < 10.5 ? 1 : h >= 11 && h < 15 ? 2 : h >= 17 && h < 22 ? 3 : 4; };
const durMin = (m) => m.end ? Math.round((parseLocal(m.end) - parseLocal(m.start)) / 60000) : null;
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
const putMeal = (m) => { m.updatedAt = Date.now(); return tx('meals', 'readwrite', (s) => s.put(m)); };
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
const st = { meals: [], editing: null, pendingPhotoFor: null };
const live = () => st.meals.find((m) => !m.deleted && !m.end && Date.now() - parseLocal(m.start) < 4 * 3600e3);
const unexported = () => { const t = LS.get('lastExport') || 0; return st.meals.filter((m) => m.updatedAt > t && !(m.deleted && m.createdAt > t)); };

async function load() { st.meals = (await allMeals()).sort((a, b) => b.start.localeCompare(a.start)); render(); }

// ---------- 动作 ----------
function askPhoto(mealId, album = false) {
  st.pendingPhotoFor = mealId;
  const inp = album ? $('#albumIn') : $('#camIn');
  inp.value = '';
  inp.click(); // 必须在点击事件里同步调用，iOS 才会打开相机
}
async function onFiles(files) {
  const id = st.pendingPhotoFor;
  if (!id || !files.length) return;
  const m = st.meals.find((x) => x.id === id);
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
  if (st.editing === id) openEdit(id);
}
$('#camIn').addEventListener('change', (e) => onFiles([...e.target.files]));
$('#albumIn').addEventListener('change', (e) => onFiles([...e.target.files]));

async function startMeal(withPhoto) {
  const now = localIso();
  const m = { id: uid(), start: now, end: null, slot: guessSlot(now), text: '', photos: [], test: false, group: '', subject: '', note: '', createdAt: Date.now(), deleted: false };
  if (withPhoto) askPhoto(m.id); // 先开相机（同步），再存
  st.meals.unshift(m);
  await putMeal(m);
  render();
}
async function endMeal(id) {
  const m = st.meals.find((x) => x.id === id);
  m.end = localIso();
  await putMeal(m);
  toast(`吃了 ${durMin(m)} 分钟`);
  await load();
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
let timerH;
function render() {
  const app = $('#app');
  if (!LS.get('invited')) return renderGate(app);
  const lv = live();
  const ux = unexported().length;
  const days = {};
  for (const m of st.meals.filter((x) => !x.deleted && x !== lv)) (days[m.start.slice(0, 10)] ??= []).push(m);
  app.innerHTML = `<div class="wrap">
    <div class="top"><h1>吃饭记录</h1>
      <button class="badge ${ux ? '' : 'ok'}" id="bExport">${ux ? `${ux} 顿没导出 · 导出` : '都已导出'}</button></div>
    ${lv ? `<div class="card live">
        <h2>${SLOT[lv.slot]} · ${hm(lv.start)} 开吃</h2>
        <div class="timer" id="timer"></div>
        <div class="thumbs" id="liveThumbs"></div>
        <input id="liveText" placeholder="吃的什么（简单写，回头再补）" value="${esc(lv.text)}">
        <div style="height:10px"></div>
        <button class="big stop" id="bEnd">吃完<small>记下结束时间</small></button>
        <div class="row" style="margin-top:8px"><button id="bLivePh">+ 拍照</button><button id="bLiveEdit">编辑</button></div>
      </div>`
    : `<button class="big go" id="bStart" style="margin-top:8px">开吃<small>记下现在的时间，顺便拍一张</small></button>
       <div class="row" style="margin-top:8px"><button id="bStartNoPh">开吃（不拍照）</button><button id="bManual">补记一顿</button></div>`}
    ${Object.keys(days).length ? Object.entries(days).map(([d, ms]) => `<div class="day">${dayLabel(d)}</div>${ms.map(mealRow).join('')}`).join('')
      : (lv ? '' : '<div class="empty-list">还没有记录。吃饭前点上面的「开吃」。</div>')}
    <div class="foot"><button class="link" id="bMore">导出全部 · 说明</button></div>
  </div>`;
  $('#bExport').onclick = () => exportZip(false);
  $('#bMore').onclick = openMore;
  if (lv) {
    $('#bEnd').onclick = () => endMeal(lv.id);
    $('#bLivePh').onclick = () => askPhoto(lv.id);
    $('#bLiveEdit').onclick = () => openEdit(lv.id);
    const ti = $('#liveText');
    ti.onchange = async () => { lv.text = ti.value.trim(); await putMeal(lv); };
    fillThumbs($('#liveThumbs'), lv, false);
    const tick = () => { const s = Math.floor((Date.now() - parseLocal(lv.start)) / 1000); const el = $('#timer'); if (el) el.textContent = `${pad(Math.floor(s / 60))}:${pad(s % 60)}`; };
    clearInterval(timerH); tick(); timerH = setInterval(tick, 1000);
  } else {
    clearInterval(timerH);
    $('#bStart').onclick = () => startMeal(true);
    $('#bStartNoPh').onclick = () => startMeal(false);
    $('#bManual').onclick = async () => {
      const now = localIso();
      const m = { id: uid(), start: now.slice(0, 14) + '00:00', end: null, slot: guessSlot(now), text: '', photos: [], test: false, group: '', subject: '', note: '', createdAt: Date.now(), deleted: false, manual: true };
      await putMeal(m); await load(); openEdit(m.id);
    };
  }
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
      <div class="t1"><b>${SLOT[m.slot]}</b> ${hm(m.start)}${m.end ? '–' + hm(m.end) : ''}${dur != null ? ` · ${dur} 分钟` : ' · <span style="color:var(--stop)">没点吃完</span>'}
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
      m.photos = m.photos.filter((p) => p !== x.dataset.del);
      await delPhoto(x.dataset.del); await putMeal(m); await load(); openEdit(m.id);
    }));
  }
}

// ---------- 编辑 ----------
function closeSheet() { st.editing = null; document.querySelector('.sheet-bg')?.remove(); }
function openEdit(id) {
  const m = st.meals.find((x) => x.id === id);
  if (!m) return;
  closeSheet();
  st.editing = id;
  const bg = document.createElement('div'); bg.className = 'sheet-bg';
  bg.innerHTML = `<div class="sheet">
    <div class="bar"><h3>编辑这一顿</h3><button class="primary" id="eSave">保存</button></div>
    <div class="thumbs" id="eThumbs"></div>
    <label class="f">开吃时间</label><input type="datetime-local" step="60" id="eStart" value="${m.start.slice(0, 16)}">
    <label class="f">吃完时间</label><input type="datetime-local" step="60" id="eEnd" value="${m.end ? m.end.slice(0, 16) : ''}">
    <p class="help">按钮记的时间精确到秒；这里手改的精确到分钟。吃完时间可以留空。</p>
    <label class="f">哪一顿</label><select id="eSlot">${Object.entries(SLOT).map(([k, v]) => `<option value="${k}" ${+k === m.slot ? 'selected' : ''}>${v}</option>`).join('')}</select>
    <label class="f">吃了什么</label><textarea id="eText" placeholder="例：牛角包 1、煎蛋 1、豆浆">${esc(m.text)}</textarea>
    <div class="chk"><input type="checkbox" id="eTest" ${m.test ? 'checked' : ''}><label for="eTest">这是测试餐</label></div>
    <div id="eTestBox" ${m.test ? '' : 'hidden'}>
      <label class="f">测试组</label><input id="eGroup" placeholder="例：测试餐17" value="${esc(m.group)}">
      <label class="f">测试对象（这次变的是什么）</label><input id="eSubject" placeholder="例：基准 / 苹果醋 / 餐后快走" value="${esc(m.subject)}">
      <p class="help">和电脑上表格的「测试餐」「测试对象」两列同一个意思。现在不想填可以空着，回头在电脑上补。</p>
    </div>
    <label class="f">备注</label><textarea id="eNote" placeholder="例：餐前喝了咖啡、睡得少">${esc(m.note)}</textarea>
    <div class="row" style="margin-top:18px"><button id="eCancel">取消</button><button class="danger" id="eDel">删除这一顿</button></div>
  </div>`;
  document.body.appendChild(bg);
  fillThumbs($('#eThumbs', bg), m, true);
  $('#eTest', bg).onchange = (e) => ($('#eTestBox', bg).hidden = !e.target.checked);
  bg.onclick = (e) => { if (e.target === bg) closeSheet(); };
  $('#eCancel', bg).onclick = closeSheet;
  $('#eDel', bg).onclick = async () => {
    if (!confirm('删除这一顿？（导出时会告诉电脑端这一顿删了）')) return;
    m.deleted = true; await putMeal(m); closeSheet(); await load(); toast('已删除');
  };
  $('#eSave', bg).onclick = async () => {
    const s = $('#eStart', bg).value, e = $('#eEnd', bg).value;
    if (!s) { toast('开吃时间不能空'); return; }
    const keepSec = (v, old) => (old && old.slice(0, 16) === v ? old : v + ':00');
    const ns = keepSec(s, m.start), ne = e ? keepSec(e, m.end) : null;
    if (ne && ne < ns) { toast('吃完时间早于开吃时间'); return; }
    Object.assign(m, { start: ns, end: ne, slot: +$('#eSlot', bg).value, text: $('#eText', bg).value.trim(), test: $('#eTest', bg).checked,
      group: $('#eGroup', bg).value.trim(), subject: $('#eSubject', bg).value.trim(), note: $('#eNote', bg).value.trim() });
    await putMeal(m); closeSheet(); await load(); toast('已保存');
  };
}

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
document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
window.__ml = { st, load, allMeals };
load().catch((e) => { $('#app').innerHTML = `<div class="wrap"><p>打不开本地数据库：${esc(e.message)}</p><p class="help">Safari 无痕模式下不能用。</p></div>`; });
