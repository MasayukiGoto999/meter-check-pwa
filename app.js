'use strict';
/* 現場メーターチェック 試作 v0.4
 * 画像からメーターの数字を読み取り（端末内処理）、CSVで出力する。
 * v0.3: メーター名を現場写真の名前に合わせた（8メーター・10ボタン）。点検は日付単位。複数の点検者に対応。
 * v0.4: メーターごとの表示形式（表示の種類・桁数・小数の位置）を使う専用の読み取り（meterocr.js）に変更。
 *       小数1位のメーター／整数のメーター、LPGは0〜100%の範囲を値のチェックに追加。
 */
const APP_VERSION = '0.4.0';
const TESS_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';

// ---------- メーター定義 ----------
// decimals: 小数の桁数（0=整数）。range: 値の範囲。fmt: 読み取りに使う表示形式（meterocr.js）。frame: 枠の合わせ方の案内
const LED = { type: 'led7', lit: 'rsat', cw: 0.65, cweight: 3, shear: 0.15 };
const DIAL01 = { dx: 1.38, dy: -0.285, r: 0.2 };   // ×0.1 の赤い針（数字窓の右上。位置は窓の幅を1とした割合）
const METERS = [
  { id: 'cubicle',    name: 'キュービクル電力', cumulative: true, decimals: 0,
    fmt: { type: 'lcd7', cells: 7, keepFirst: 4, cw: 0.65, cweight: 3, shear: 0.1 },
    frame: '「電力量」の数字7桁（0694.210 の全体）に枠を合わせてください。整数部分（4桁）を読みます。' },
  { id: 'water_main', name: '水道元', cumulative: true, decimals: 1,
    fmt: { type: 'drum', cells: 6, decimals: 1, ink: 'light', vcrop: [0.1, 0.9] },
    frame: '黒い5桁と赤い1桁（小数1位）の数字窓に枠を合わせてください。' },
  { id: 'lpg',        name: 'LPG受入前', cumulative: false, decimals: 0, range: [0, 100], unit: '%',
    fmt: { type: 'needle', counterweight: true, ray: [0.4, 0.6], limit: [0, 100],
      scale: { points: [[-118, 15], [-95.6, 20], [-59.4, 30], [0, 50], [62.6, 70], [99.7, 80], [123, 85]] } },
    frame: '丸い文字盤（目盛りの外周）に枠を合わせてください。' },
  { id: 'a_hi',       name: 'A号流量計-1', sub: '上2桁', digits: 2, group: 'a', fmt: { ...LED, cells: 2 },
    frame: '光っている2桁の数字に枠を合わせてください。' },
  { id: 'a_lo',       name: 'A号流量計-2', sub: '下4桁', digits: 4, group: 'a', fmt: { ...LED, cells: 4 },
    frame: '光っている4桁の数字に枠を合わせてください（右下の点は入れなくてかまいません）。' },
  { id: 'b_hi',       name: 'B号流量計-1', sub: '上2桁', digits: 2, group: 'b', fmt: { ...LED, cells: 2 },
    frame: '光っている2桁の数字に枠を合わせてください。' },
  { id: 'b_lo',       name: 'B号流量計-2', sub: '下4桁', digits: 4, group: 'b', fmt: { ...LED, cells: 4 },
    frame: '光っている4桁の数字に枠を合わせてください（右下の点は入れなくてかまいません）。' },
  { id: 'softener',   name: 'ボイラー軟水メーター', cumulative: true, decimals: 1,
    fmt: { type: 'lcd7', cells: 5, decimals: 1, cw: 0.8, cweight: 3, shear: 0.1, sub: { dx: 0.15, dy: 0.34, h: 0.57, ar: 0.4 } },
    frame: 'm³ の大きい数字5桁に枠を合わせてください。小数1位は右隣の小さい L の数字の先頭から読みます。' },
  { id: 'well',       name: 'ユニットクーラー用井戸水', cumulative: true, decimals: 1,
    fmt: { type: 'drum', cells: 6, decimals: 1, ink: 'dark', dial: DIAL01 },
    frame: '6桁の数字窓に枠を合わせてください。小数1位は右上の「×0.1」の赤い針から読みます（写真に入れてください）。' },
  { id: 'tank_in',    name: '上水タンク入口', cumulative: true, decimals: 1,
    fmt: { type: 'drum', cells: 6, decimals: 1, ink: 'dark', dial: DIAL01 },
    frame: '6桁の数字窓に枠を合わせてください。小数1位は右上の「×0.1」の赤い針から読みます（写真に入れてください）。' },
];
// 上2桁と下4桁を組み合わせて1つの値にするメーター
const GROUPS = {
  a: { name: 'A号流量計', hi: 'a_hi', lo: 'a_lo' },
  b: { name: 'B号流量計', hi: 'b_hi', lo: 'b_lo' },
};
const meterById = id => METERS.find(m => m.id === id);

// CSVの列（1回の点検 = 1行）。メーターの並びどおりで、上2桁・下4桁は組み合わせた値を1列で出す
const CSV_COLS = [
  ['点検日', r => recDate(r)],
  ['点検者', r => r.inspector],
  ...METERS.filter(m => !m.group || m.id === GROUPS[m.group].lo).map(m => m.group
    ? [GROUPS[m.group].name, r => combined(r, m.group)]
    : [m.name, r => getVal(r, m.id)]),
  ['備考', r => r.note],
];

// ---------- 保存（IndexedDB。使えないときはメモリ） ----------
const Store = (() => {
  const mem = { records: new Map(), kv: new Map() };
  let dbPromise;
  function open() {
    if (!dbPromise) {
      dbPromise = new Promise(resolve => {
        try {
          const rq = indexedDB.open('meter-check', 1);
          rq.onupgradeneeded = () => {
            rq.result.createObjectStore('records', { keyPath: 'id' });
            rq.result.createObjectStore('kv');
          };
          rq.onsuccess = () => resolve(rq.result);
          rq.onerror = () => { console.warn('IndexedDB unavailable', rq.error); resolve(null); };
        } catch (e) { console.warn('IndexedDB unavailable', e); resolve(null); }
      });
    }
    return dbPromise;
  }
  async function run(storeName, mode, make, fallback) {
    const db = await open();
    if (!db) return fallback();
    return new Promise((resolve, reject) => {
      const t = db.transaction(storeName, mode);
      const r = make(t.objectStore(storeName));
      t.oncomplete = () => resolve(r.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }
  const clone = v => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  return {
    allRecords: () => run('records', 'readonly', s => s.getAll(), () => [...mem.records.values()].map(clone)),
    putRecord: r => run('records', 'readwrite', s => s.put(r), () => { mem.records.set(r.id, clone(r)); }),
    deleteRecord: id => run('records', 'readwrite', s => s.delete(id), () => { mem.records.delete(id); }),
    get: k => run('kv', 'readonly', s => s.get(k), () => clone(mem.kv.get(k))),
    set: (k, v) => run('kv', 'readwrite', s => s.put(v, k), () => { mem.kv.set(k, clone(v)); }),
    available: async () => !!(await open()),
  };
})();

// ---------- 小物 ----------
const $ = sel => document.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const pad2 = n => String(n).padStart(2, '0');
function localDT(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
const localDate = (d = new Date()) => localDT(d).slice(0, 10);
/** 点検日（YYYY-MM-DD）。v0.2以前の「点検日時」で保存した記録にも対応する */
const recDate = r => ((r && (r.date || r.datetime)) || '').slice(0, 10);
/** 並べ替え用：点検日、同じ日なら最初に保存した順 */
const recKey = r => `${recDate(r)}|${r.createdAt || '9999'}`;
const toHalfWidth = s => s.replace(/[０-９．]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, ms);
}

// ---------- 値の取り出し・結合・チェック ----------
const getVal = (rec, id) => (rec && rec.values && rec.values[id] && rec.values[id].value) || '';

/** ボイラー：上2桁 × 10000 + 下4桁（先頭の0は残して6桁の文字列にする） */
function combined(rec, g) {
  const G = GROUPS[g];
  const hi = getVal(rec, G.hi), lo = getVal(rec, G.lo);
  if (!hi || !lo) return '';
  return hi.padStart(2, '0') + lo.padStart(4, '0');
}

/** 直前に保存された点検から、getterで取れる最初の値を返す */
function previousValue(rec, getter) {
  const list = state.records
    .filter(r => r.id !== rec.id && recKey(r) <= recKey(rec))
    .sort((a, b) => recKey(b).localeCompare(recKey(a)));
  for (const r of list) {
    const v = getter(r);
    if (v) return { value: v, date: recDate(r), inspector: r.inspector };
  }
  return null;
}

function checkMeter(rec, id, value) {
  const m = meterById(id);
  const w = [];
  if (!value) return w;
  if (!/^\d+(\.\d+)?$/.test(value)) w.push('数字以外の文字が入っています');
  if (m.digits) {
    if (value.includes('.')) w.push('このメーターに小数点は入りません');
    const len = value.replace('.', '').length;
    if (len !== m.digits) w.push(`${m.sub}なので${m.digits}桁のはずです（いまは${len}桁）`);
  }
  if (m.decimals === 0 && value.includes('.')) w.push('このメーターは整数で記録します（小数点は入りません）');
  if (m.decimals === 1 && /^\d+(\.\d+)?$/.test(value) && !/^\d+\.\d$/.test(value)) w.push('小数1位まで記録します（例：12345.6）');
  if (m.range && /^\d+(\.\d+)?$/.test(value)) {
    const n = parseFloat(value);
    if (n < m.range[0] || n > m.range[1]) w.push(`${m.range[0]}〜${m.range[1]}${m.unit || ''}の範囲のはずです`);
  }
  if (m.cumulative) {
    const prev = previousValue(rec, r => getVal(r, id));
    if (prev && parseFloat(value) < parseFloat(prev.value)) w.push(`前回値（${prev.value}）より小さくなっています`);
  }
  if (m.group) {
    const tmp = { ...rec, values: { ...rec.values, [id]: { value } } };
    const c = combined(tmp, m.group);
    if (c) {
      const prev = previousValue(rec, r => combined(r, m.group));
      if (prev && Number(c) < Number(prev.value)) {
        w.push(`${GROUPS[m.group].name}（結合後 ${c}）が前回値（${prev.value}）より小さくなっています`);
      }
    }
  }
  return w;
}

function recordWarnings(rec) {
  const out = [];
  for (const m of METERS) {
    const v = getVal(rec, m.id);
    if (!v) continue;
    // 結合値の前回比較は下4桁側にまとめて出す（同じ警告が2回出ないように）
    for (const w of checkMeter(rec, m.id, v)) {
      if (m.group && m.id === GROUPS[m.group].hi && w.includes('結合後')) continue;
      out.push(`${m.name}：${w}`);
    }
  }
  for (const [g, G] of Object.entries(GROUPS)) {
    const hi = getVal(rec, G.hi), lo = getVal(rec, G.lo);
    if (!!hi !== !!lo) out.push(`${G.name}：上2桁と下4桁の片方しか入力されていません（CSVでは空欄になります）`);
  }
  return out;
}

// ---------- 状態 ----------
const state = {
  draft: null,     // いま編集中の点検
  dirty: false,    // 未保存の変更があるか
  records: [],     // 保存済みの点検
  reader: null,    // 読み取り画面の状態
  inspectors: [],  // この端末で使った点検者の名前（新しい順）
  frames: {},      // メーターごとに最後に使った枠（写真の幅・高さに対する割合）
};

function newDraft(inspector = '') {
  return { id: uid(), date: localDate(), inspector, note: '', values: {}, createdAt: null, updatedAt: null };
}
const isSaved = rec => state.records.some(r => r.id === rec.id);

async function persistDraft() {
  try { await Store.set('draft', { draft: state.draft, dirty: state.dirty }); }
  catch (e) { console.warn(e); toast('端末への一時保存に失敗しました'); }
}
function markDirty() {
  state.dirty = true;
  persistDraft();
  renderSaveState();
}

// ---------- 画面切り替え ----------
function showView(name) {
  for (const v of ['home', 'reader', 'history']) $('#view-' + v).hidden = v !== name;
  document.body.classList.toggle('reading', name === 'reader');
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === name));
  window.scrollTo(0, 0);
  if (name === 'home') renderHome();
  if (name === 'history') renderHistory();
}

// ---------- 点検画面 ----------
function renderSaveState() {
  const el = $('#save-state');
  const saved = isSaved(state.draft);
  el.className = 'save-state ' + (state.dirty ? 'dirty' : saved ? 'saved' : '');
  el.textContent = state.dirty
    ? (saved ? '● 保存済みの点検を修正中（未保存の変更あり）' : '● まだ保存していません')
    : (saved ? '✓ 保存済み' : '');
}

function renderHome() {
  const d = state.draft;
  $('#in-date').value = recDate(d);
  $('#in-inspector').value = d.inspector;
  renderInspectorList();
  $('#in-note').value = d.note;
  renderSaveState();

  const done = METERS.filter(m => getVal(d, m.id)).length;
  $('#progress-line').textContent = `入力済み ${done} / ${METERS.length}`;

  const warnByMeter = {};
  for (const m of METERS) {
    const v = getVal(d, m.id);
    warnByMeter[m.id] = v ? checkMeter(d, m.id, v).length : 0;
  }

  let html = '';
  for (const m of METERS) {
    const val = d.values[m.id];
    const v = getVal(d, m.id);
    const thumb = val && val.photo
      ? `<img class="thumb" src="${val.photo}" alt="">`
      : `<span class="thumb empty">${v ? '✎' : '📷'}</span>`;
    const tag = val ? ({ ocr: '自動読み取り', edited: '読み取り後に修正', manual: '手入力' }[val.source] || '') : '';
    html += `<li><button class="meter-card ${v ? 'done' : ''}" data-id="${m.id}">
      ${thumb}
      <span class="body">
        <span class="name">${esc(m.name)}${m.sub ? `<span class="sub">${esc(m.sub)}</span>` : ''}</span><br>
        <span class="value ${v ? '' : 'empty'}">${v ? esc(v) : '未入力'}</span>
        ${tag ? `<br><span class="tag">${tag}</span>` : ''}
      </span>
      ${warnByMeter[m.id] ? '<span class="warn-dot" title="確認が必要">⚠</span>' : ''}
    </button></li>`;
    if (m.group && m.id === GROUPS[m.group].lo) {
      const c = combined(d, m.group);
      html += `<li class="combined">${esc(GROUPS[m.group].name)}（CSVに出る値）<br>${c
        ? `<b>${esc(c)}</b> <span class="muted">＝ 上2桁 ${esc(getVal(d, GROUPS[m.group].hi).padStart(2, '0'))} ＋ 下4桁 ${esc(getVal(d, m.id).padStart(4, '0'))}</span>`
        : '<span class="muted">上2桁と下4桁の両方を入れると表示されます</span>'}</li>`;
    }
  }
  $('#meter-list').innerHTML = html;

  const warns = recordWarnings(d);
  $('#home-warnings').innerHTML = warns.length
    ? `<div class="warnings"><b>確認してください</b><ul>${warns.map(w => `<li>${esc(w)}</li>`).join('')}</ul></div>`
    : '';
}

/** 保存用のレコードを作る（同期処理。共有シートをすぐ開けるように await しない） */
function prepareSave() {
  const d = state.draft;
  const missing = METERS.filter(m => !getVal(d, m.id));
  if (!d.inspector.trim() && !confirm('点検者が入っていません。このまま保存しますか？')) return null;
  const sameDay = state.records.filter(r => r.id !== d.id && recDate(r) === recDate(d));
  if (sameDay.length && !confirm(`${recDate(d)} の点検はすでに${sameDay.length}件保存されています（${[...new Set(sameDay.map(r => r.inspector || '点検者なし'))].join('、')}）。\n\n別の点検として保存しますか？`)) return null;
  if (missing.length && !confirm(`未入力が${missing.length}件あります。\n\n${missing.map(m => '・' + m.name).join('\n')}\n\nこのまま保存しますか？`)) return null;
  rememberInspector(d.inspector).then(renderInspectorList);
  const now = new Date().toISOString();
  const rec = { ...d, createdAt: d.createdAt || now, updatedAt: now };
  state.draft = rec;
  const i = state.records.findIndex(r => r.id === rec.id);
  if (i >= 0) state.records[i] = rec; else state.records.push(rec);
  state.dirty = false;
  return rec;
}
async function commitSave(rec) {
  try {
    await Store.putRecord(rec);
    await persistDraft();
  } catch (e) {
    console.error(e);
    alert('保存に失敗しました：' + e.message);
  }
  renderSaveState();
}

// ---------- 読み取り画面 ----------
function openReader(id) {
  const m = meterById(id);
  const cur = state.draft.values[id];
  state.reader = { id, src: null, sel: null, ocr: cur ? cur.ocr : null, photo: cur ? cur.photo : null, photoChanged: false };
  $('#reader-name').textContent = m.name;
  $('#reader-sub').textContent = [m.digits ? `${m.sub}（${m.digits}桁）を読み取ります。` : '', m.frame || ''].join('');
  $('#value-input').value = getVal(state.draft, id);
  $('#ocr-preview').hidden = true;
  $('#crop-wrap').hidden = true;
  setStatus('写真を撮るか、写真を選んでください。手で入力することもできます。');
  showPrev();
  updateReaderWarnings();
  showView('reader');
  if (cur && cur.photo) {
    loadImage(cur.photo).then(img => {
      if (!state.reader || state.reader.id !== id) return;
      setSource(img, cur.sel);
      setStatus('前回撮った写真です。撮り直すこともできます。');
    }).catch(() => {});
  }
}

function showPrev() {
  const r = state.reader;
  const m = meterById(r.id);
  let prev = null;
  if (m.cumulative) prev = previousValue(state.draft, rec => getVal(rec, m.id));
  if (m.group) prev = previousValue(state.draft, rec => getVal(rec, m.id));
  $('#prev-value').textContent = prev ? `前回値：${prev.value}（${prev.date}${prev.inspector ? '・' + prev.inspector : ''}）` : '';
}

function updateReaderWarnings() {
  const r = state.reader;
  if (!r) return;
  const v = toHalfWidth($('#value-input').value.trim());
  const w = checkMeter(state.draft, r.id, v);
  $('#reader-warnings').innerHTML = w.length
    ? `<div class="warnings"><ul>${w.map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>` : '';
}

function setStatus(text, busy = false) {
  const el = $('#ocr-status');
  el.textContent = text;
  el.classList.toggle('busy', busy);
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('画像を読み込めませんでした'));
    img.src = src;
  });
}

/** 画像を作業用キャンバス（長辺1600px）に描いて読み取り元にする */
function setSource(img, sel) {
  const max = 1600;
  const w0 = img.naturalWidth || img.width, h0 = img.naturalHeight || img.height;
  const s = Math.min(1, max / Math.max(w0, h0));
  const c = document.createElement('canvas');
  c.width = Math.round(w0 * s); c.height = Math.round(h0 * s);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  state.reader.src = c;
  state.reader.sel = sel && sel.w > 0 && sel.x + sel.w <= c.width + 1 && sel.y + sel.h <= c.height + 1 ? sel : defaultSel(c);
  $('#crop-wrap').hidden = false;
  drawCrop();
}

function defaultSel(c) {
  // 前回このメーターで使った枠があれば、同じ位置から始める（同じ場所から撮ることが多いため）
  const f = state.reader && state.frames[state.reader.id];
  if (f) return { x: c.width * f.x, y: c.height * f.y, w: c.width * f.w, h: c.height * f.h };
  return { x: c.width * 0.1, y: c.height * 0.35, w: c.width * 0.8, h: c.height * 0.3 };
}

async function onFileChosen(e) {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file || !state.reader) return;
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url);
    state.reader.photoChanged = true;
    setSource(img, null);
    runOCR();
  } catch (err) {
    alert(err.message);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function rotateSource() {
  const r = state.reader;
  if (!r || !r.src) return;
  const s = r.src;
  const c = document.createElement('canvas');
  c.width = s.height; c.height = s.width;
  const ctx = c.getContext('2d');
  ctx.translate(c.width, 0);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(s, 0, 0);
  r.src = c;
  r.sel = defaultSel(c);
  r.photoChanged = true;
  drawCrop();
  runOCR();
}

// ----- 枠の描画とドラッグ -----
function drawCrop() {
  const r = state.reader;
  const cv = $('#crop-canvas');
  if (!r || !r.src) return;
  const cssW = cv.parentElement.clientWidth - 16;
  const scale = cssW / r.src.width;
  const cssH = Math.round(r.src.height * scale);
  const dpr = window.devicePixelRatio || 1;
  cv.style.height = cssH + 'px';
  cv.width = Math.round(cssW * dpr);
  cv.height = Math.round(cssH * dpr);
  const ctx = cv.getContext('2d');
  const k = cv.width / r.src.width;
  ctx.drawImage(r.src, 0, 0, cv.width, cv.height);
  const s = r.sel;
  ctx.fillStyle = 'rgba(0,0,0,.5)';
  ctx.beginPath();
  ctx.rect(0, 0, cv.width, cv.height);
  ctx.rect(s.x * k, s.y * k, s.w * k, s.h * k);
  ctx.fill('evenodd');
  ctx.strokeStyle = '#3fd0ff';
  ctx.lineWidth = 3 * dpr;
  ctx.strokeRect(s.x * k, s.y * k, s.w * k, s.h * k);
  drawGuides(ctx, k, dpr, s, meterById(r.id).fmt);
}

/** 枠の中に、桁の区切り（7セグ・ドラム）や文字盤の円（針）の目安を描く */
function drawGuides(ctx, k, dpr, s, f) {
  if (!f) return;
  ctx.save();
  ctx.strokeStyle = 'rgba(63,208,255,.85)';
  ctx.lineWidth = 1.5 * dpr;
  ctx.setLineDash([6 * dpr, 4 * dpr]);
  const X = x => x * k, Y = y => y * k;
  if (f.type === 'needle') {
    ctx.beginPath(); ctx.ellipse(X(s.x + s.w / 2), Y(s.y + s.h / 2), s.w / 2 * k, s.h / 2 * k, 0, 0, Math.PI * 2); ctx.stroke();
  } else {
    const N = f.cells;
    const pitch = f.type === 'drum' ? s.w / N : s.w / (N - 1 + (f.cw ?? 0.75));
    const gapHalf = f.type === 'drum' ? 0 : pitch * (1 - (f.cw ?? 0.75)) / 2;
    for (let i = 1; i < N; i++) {
      const x = s.x + i * pitch - gapHalf;
      ctx.beginPath(); ctx.moveTo(X(x), Y(s.y)); ctx.lineTo(X(x), Y(s.y + s.h)); ctx.stroke();
    }
    if (f.dial) {   // ×0.1 の針の位置の目安
      const r = f.dial.r * s.w;
      ctx.beginPath(); ctx.arc(X(s.x + f.dial.dx * s.w), Y(s.y + f.dial.dy * s.w), r * k, 0, Math.PI * 2); ctx.stroke();
    }
    if (f.sub) {    // 小数1位の小さい数字の位置の目安
      const h = s.h * f.sub.h;
      ctx.strokeRect(X(s.x + s.w + s.h * f.sub.dx), Y(s.y + s.h * f.sub.dy), h * f.sub.ar * k, h * k);
    }
  }
  ctx.restore();
}

function setupCropDrag() {
  const cv = $('#crop-canvas');
  let start = null;
  const toSrc = e => {
    const rect = cv.getBoundingClientRect();
    const src = state.reader.src;
    return {
      x: Math.max(0, Math.min(src.width, (e.clientX - rect.left) / rect.width * src.width)),
      y: Math.max(0, Math.min(src.height, (e.clientY - rect.top) / rect.height * src.height)),
    };
  };
  cv.addEventListener('pointerdown', e => {
    if (!state.reader || !state.reader.src) return;
    cv.setPointerCapture(e.pointerId);
    start = { p: toSrc(e), prevSel: state.reader.sel };
  });
  cv.addEventListener('pointermove', e => {
    if (!start) return;
    const p = toSrc(e);
    state.reader.sel = {
      x: Math.min(start.p.x, p.x), y: Math.min(start.p.y, p.y),
      w: Math.abs(p.x - start.p.x), h: Math.abs(p.y - start.p.y),
    };
    drawCrop();
  });
  const end = () => {
    if (!start) return;
    const s = state.reader.sel;
    const minSize = state.reader.src.width * 0.03;
    if (s.w < minSize || s.h < minSize) {
      state.reader.sel = start.prevSel;  // 小さすぎる枠は無視（タップしただけ）
      drawCrop();
    } else {
      runOCR();
    }
    start = null;
  };
  cv.addEventListener('pointerup', end);
  cv.addEventListener('pointercancel', end);
}

// ----- 文字認識（OCR） -----
let workerPromise = null;
function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.crossOrigin = 'anonymous';  // オフライン用にキャッシュできるよう CORS で読む
    s.src = src; s.onload = resolve;
    s.onerror = () => reject(new Error('文字認識の部品を読み込めませんでした（初回はネット接続が必要です）'));
    document.head.appendChild(s);
  });
}
const OCR_STEP_JA = {
  'loading tesseract core': '部品を読み込み中',
  'initializing tesseract': '準備中',
  'loading language traineddata': '学習データを読み込み中',
  'loading language traineddata (from cache)': '学習データを読み込み中',
  'initializing api': '準備中',
  'recognizing text': '読み取り中',
};
let ocrProgressHandler = null;
function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      if (!window.Tesseract) await loadScript(TESS_URL);
      const w = await Tesseract.createWorker('eng', 1, {
        logger: m => { if (ocrProgressHandler) ocrProgressHandler(m); },
      });
      await w.setParameters({
        tessedit_char_whitelist: '0123456789.',
        tessedit_pageseg_mode: '7',   // 1行のテキストとして読む
      });
      return w;
    })();
    workerPromise.catch(() => { workerPromise = null; });
  }
  return workerPromise;
}

/** 切り出し → 拡大 → グレー化 → 2値化など。variant ごとに前処理を変える */
function preprocess(src, sel, variant) {
  const targetH = 120;
  let s = targetH / sel.h;
  if (sel.w * s > 1600) s = 1600 / sel.w;
  const w = Math.max(1, Math.round(sel.w * s)), h = Math.max(1, Math.round(sel.h * s));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, sel.x, sel.y, sel.w, sel.h, 0, 0, w, h);
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  const n = w * h;
  let g = new Uint8ClampedArray(n);
  for (let i = 0; i < n; i++) g[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];

  if (variant === 'gray') {
    // コントラストを広げるだけ（2%〜98%を0〜255へ）
    const hist = new Uint32Array(256);
    for (let i = 0; i < n; i++) hist[g[i]]++;
    let lo = 0, hi = 255, acc = 0;
    for (let t = 0; t < 256; t++) { acc += hist[t]; if (acc > n * 0.02) { lo = t; break; } }
    acc = 0;
    for (let t = 255; t >= 0; t--) { acc += hist[t]; if (acc > n * 0.02) { hi = t; break; } }
    const range = Math.max(1, hi - lo);
    let sum = 0;
    for (let i = 0; i < n; i++) { g[i] = (g[i] - lo) * 255 / range; sum += g[i]; }
    if (sum / n < 128) for (let i = 0; i < n; i++) g[i] = 255 - g[i];  // 暗い背景なら反転
  } else {
    const t = otsu(g);
    let dark = 0;
    for (let i = 0; i < n; i++) { g[i] = g[i] > t ? 255 : 0; if (!g[i]) dark++; }
    if (dark > n / 2) for (let i = 0; i < n; i++) g[i] = 255 - g[i];  // 文字を黒・背景を白にそろえる
    clearBorder(g, w, h);  // 枠の端に触れている黒い部分（メーターの縁など）を消す
    if (variant === 'thick') g = erodeWhite(g, w, h, Math.max(1, Math.round(h / 60)));  // 7セグの切れ目をつなぐ
  }

  const p = 20;  // 余白
  const out = document.createElement('canvas');
  out.width = w + p * 2; out.height = h + p * 2;
  const octx = out.getContext('2d');
  octx.fillStyle = '#fff';
  octx.fillRect(0, 0, out.width, out.height);
  for (let i = 0; i < n; i++) { d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = g[i]; d[i * 4 + 3] = 255; }
  octx.putImageData(img, p, p);
  return { canvas: out, g, w, h };
}

/** 画像の端につながっている黒い部分を白で塗りつぶす */
function clearBorder(g, w, h) {
  const stack = [];
  const push = i => { if (g[i] === 0) { g[i] = 255; stack.push(i); } };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  while (stack.length) {
    const i = stack.pop(), x = i % w;
    if (x > 0) push(i - 1);
    if (x < w - 1) push(i + 1);
    if (i >= w) push(i - w);
    if (i < (h - 1) * w) push(i + w);
  }
}

/** 7セグメント表示の数字を読む（文字認識が苦手な液晶表示向け）。読めなければ null */
const SEG_MAP = {
  abcdef: '0', bc: '1', abdeg: '2', abcdg: '3', bcfg: '4', acdfg: '5', acdefg: '6', cdefg: '6',
  abc: '7', abcf: '7', abcdefg: '8', abcdfg: '9', abcfg: '9',
};
function decodeSevenSeg(g0, w, h) {
  // 斜めの表示に対応するため、横方向にずらして（せん断）数字の間のすき間が一番多くなる角度を選ぶ
  const off = Math.ceil(0.3 * h / 2) + 1, W = w + off * 2;
  let best = null;
  for (let a = -0.3; a <= 0.301; a += 0.05) {
    const g = new Uint8Array(W * h).fill(255);
    for (let y = 0; y < h; y++) {
      const dx = Math.round(a * (y - h / 2)) + off;
      for (let x = 0; x < w; x++) if (g0[y * w + x] === 0) g[y * W + x + dx] = 0;
    }
    const cols = new Uint16Array(W);
    for (let y = 0; y < h; y++) for (let x = 0; x < W; x++) if (!g[y * W + x]) cols[x]++;
    let empty = 0;
    for (let x = 0; x < W; x++) if (!cols[x]) empty++;
    if (!best || empty > best.empty) best = { g, cols, empty };
  }
  const { g, cols } = best;
  const ink = (x0, x1, y0, y1) => {
    let c = 0, n = 0;
    for (let y = Math.max(0, y0); y <= Math.min(h - 1, y1); y++)
      for (let x = Math.max(0, x0); x <= Math.min(W - 1, x1); x++) { n++; if (!g[y * W + x]) c++; }
    return n ? c / n : 0;
  };
  // 黒がある列のかたまり ＝ 1文字分
  const boxes = [];
  for (let x = 0; x < W; x++) {
    if (!cols[x]) continue;
    let x1 = x;
    while (x1 + 1 < W && cols[x1 + 1]) x1++;
    let y0 = h, y1 = -1;
    for (let y = 0; y < h; y++) for (let xx = x; xx <= x1; xx++) if (!g[y * W + xx]) { if (y < y0) y0 = y; if (y > y1) y1 = y; break; }
    boxes.push({ x0: x, x1, y0, y1, bw: x1 - x + 1, bh: y1 - y0 + 1 });
    x = x1;
  }
  if (!boxes.length) return null;
  const maxH = Math.max(...boxes.map(b => b.bh));
  const bottom = Math.max(...boxes.filter(b => b.bh > maxH * 0.6).map(b => b.y1));
  let text = '';
  for (const b of boxes) {
    if (b.bh < maxH * 0.6) {
      // 小さい点が下の方にあれば小数点
      if (b.bh < maxH * 0.3 && b.bw < maxH * 0.35 && b.y1 > bottom - maxH * 0.2 && text && !text.includes('.')) text += '.';
      continue;
    }
    if (b.bw < b.bh * 0.35) { text += '1'; continue; }
    const R = (rx0, rx1, ry0, ry1) => ink(
      Math.round(b.x0 + b.bw * rx0), Math.round(b.x0 + b.bw * rx1),
      Math.round(b.y0 + b.bh * ry0), Math.round(b.y0 + b.bh * ry1));
    const on = {
      a: R(0.3, 0.7, 0, 0.15), g: R(0.3, 0.7, 0.43, 0.57), d: R(0.3, 0.7, 0.85, 1),
      f: R(0, 0.25, 0.2, 0.4), b: R(0.75, 1, 0.2, 0.4), e: R(0, 0.25, 0.6, 0.8), c: R(0.75, 1, 0.6, 0.8),
    };
    const key = Object.keys(on).filter(k => on[k] > 0.25).sort().join('');
    const digit = SEG_MAP[key];
    if (!digit) return null;
    text += digit;
  }
  text = text.replace(/\.$/, '');
  return /\d/.test(text) ? text : null;
}

function otsu(g) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < g.length; i++) hist[g[i]]++;
  const total = g.length;
  let sum = 0;
  for (let t = 0; t < 256; t++) sum += t * hist[t];
  let sumB = 0, wB = 0, best = 0, thr = 127;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; thr = t; }
  }
  return thr;
}

/** 黒い部分を太らせる（最小値フィルタ、縦横に分けて処理） */
function erodeWhite(g, w, h, r) {
  const tmp = new Uint8ClampedArray(g.length), out = new Uint8ClampedArray(g.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = 255;
    for (let k = -r; k <= r; k++) { const xx = x + k; if (xx >= 0 && xx < w && g[y * w + xx] < m) m = g[y * w + xx]; }
    tmp[y * w + x] = m;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = 255;
    for (let k = -r; k <= r; k++) { const yy = y + k; if (yy >= 0 && yy < h && tmp[yy * w + x] < m) m = tmp[yy * w + x]; }
    out[y * w + x] = m;
  }
  return out;
}

function cleanText(text, m) {
  let t = toHalfWidth(text || '').replace(/[^0-9.]/g, '');
  if (m.digits) return t.replace(/\./g, '');
  const i = t.indexOf('.');
  if (i >= 0) t = t.slice(0, i + 1) + t.slice(i + 1).replace(/\./g, '');
  return t.replace(/^\.+|\.+$/g, '');
}

let ocrSeq = 0;
async function runOCR() {
  const r = state.reader;
  if (!r || !r.src) return;
  const token = ++ocrSeq;
  const m = meterById(r.id);
  const alive = () => token === ocrSeq && state.reader === r;
  if (m.fmt && typeof MeterOCR !== 'undefined') { await runMeterOCR(r, m, alive); return; }
  setStatus('文字認識を準備しています…', true);
  ocrProgressHandler = msg => {
    if (!alive() || !msg.status || msg.status === 'recognizing text') return;
    const label = OCR_STEP_JA[msg.status] || msg.status;
    setStatus(`${label}… ${Math.round((msg.progress || 0) * 100)}%（初回のみ時間がかかります）`, true);
  };
  let worker;
  try {
    worker = await getWorker();
  } catch (e) {
    if (alive()) setStatus(e.message + ' 手で入力してください。');
    return;
  }
  if (!alive()) return;
  setStatus('読み取り中…', true);
  let best = null;
  const consider = (text, conf, canvas, variant) => {
    if (!text) return;
    const score = conf + (m.digits ? (text.length === m.digits ? 50 : -30) : 0);
    if (!best || score > best.score) best = { text, conf, score, canvas, variant };
  };
  // 7セグ表示用の読み取り。全桁を形で判定できたときだけ結果が出るので、確からしさは85%とみなす
  // （普通の数字の文字認識が90%以上の自信を持つときはそちらを優先する）
  const base = preprocess(r.src, r.sel, 'otsu');
  consider(cleanText(decodeSevenSeg(base.g, base.w, base.h), m), 85, base.canvas, '7seg');
  for (const variant of ['otsu', 'thick', 'gray']) {
    const { canvas } = variant === 'otsu' ? base : preprocess(r.src, r.sel, variant);
    let data;
    try {
      ({ data } = await worker.recognize(canvas));
    } catch (e) {
      console.warn(e);
      continue;
    }
    if (!alive()) return;
    const text = cleanText(data.text, m);
    consider(text, data.confidence, canvas, variant);
    if (text && m.digits && text.length === m.digits && data.confidence > 85) break;  // 十分なら打ち切り
  }
  if (!alive()) return;
  if (!best) {
    r.ocr = null;
    setStatus('読み取れませんでした。枠を数字に合わせ直すか、手で入力してください。');
    $('#ocr-preview').hidden = true;
    return;
  }
  r.ocr = best.text;
  $('#value-input').value = best.text;
  $('#ocr-preview').src = best.canvas.toDataURL();
  $('#ocr-preview').hidden = false;
  const conf = Math.round(best.conf);
  setStatus(`読み取り結果：${best.text}（確からしさ ${conf}%${conf < 70 ? '・要確認' : ''}）写真と見比べて確認してください。`);
  updateReaderWarnings();
}

/** 表示形式を使う読み取り（meterocr.js）。ドラム式は、使えるときだけ文字認識も1桁ずつ併用する */
async function runMeterOCR(r, m, alive) {
  let opt = {};
  if (m.fmt.type === 'drum') {
    setStatus('読み取り中…', true);
    try {
      const worker = await Promise.race([getWorker(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 15000))]);
      opt = {
        ocrChar: async c => {
          await worker.setParameters({ tessedit_pageseg_mode: '10' });
          try { const { data } = await worker.recognize(c); return { text: data.text, conf: data.confidence }; }
          finally { await worker.setParameters({ tessedit_pageseg_mode: '7' }); }
        },
      };
    } catch (e) { console.warn('文字認識なしで読み取ります', e); }
  }
  if (!alive()) return;
  setStatus('読み取り中…', true);
  await new Promise(res => setTimeout(res, 30));   // 表示を更新してから計算する
  let res = null;
  try { res = await MeterOCR.read(r.src, r.sel, m.fmt, opt); } catch (e) { console.warn(e); }
  if (!alive()) return;
  if (!res || !res.text) {
    r.ocr = null;
    $('#ocr-preview').hidden = true;
    setStatus('読み取れませんでした。' + (m.frame || '枠を数字に合わせ直してください。') + ' 手で入力することもできます。');
    return;
  }
  r.ocr = res.text;
  $('#value-input').value = res.text;
  const pv = res.debug && (res.debug.grid ? MeterOCR.drawGrid(res) : res.debug.line);
  if (pv) { $('#ocr-preview').src = pv.toDataURL(); $('#ocr-preview').hidden = false; } else $('#ocr-preview').hidden = true;
  const conf = Math.round(res.conf);
  setStatus(`読み取り結果：${res.text}${m.unit || ''}（確からしさ ${conf}%${conf < 70 ? '・要確認' : ''}）写真と見比べて確認してください。`);
  updateReaderWarnings();
}

function photoFrom(canvas) {
  const max = 1024;
  const s = Math.min(1, max / Math.max(canvas.width, canvas.height));
  const c = document.createElement('canvas');
  c.width = Math.round(canvas.width * s); c.height = Math.round(canvas.height * s);
  c.getContext('2d').drawImage(canvas, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.7);
}

function confirmReader(goNext) {
  const r = state.reader;
  if (!r) return;
  const m = meterById(r.id);
  const v = toHalfWidth($('#value-input').value.trim());
  if (!v) {
    if (state.draft.values[r.id] && !confirm(`${m.name}の値を消しますか？`)) return;
    delete state.draft.values[r.id];
  } else {
    const warns = checkMeter(state.draft, r.id, v);
    if (warns.length && !confirm(`${warns.map(w => '・' + w).join('\n')}\n\nこのまま登録しますか？`)) return;
    const source = r.ocr == null ? 'manual' : (v === r.ocr ? 'ocr' : 'edited');
    state.draft.values[r.id] = {
      value: v,
      ocr: r.ocr,
      source,
      photo: r.src ? (r.photoChanged || !r.photo ? photoFrom(r.src) : r.photo) : null,
      sel: r.src ? r.sel : null,
      at: new Date().toISOString(),
    };
  }
  if (v && r.src && r.sel) {   // 次回このメーターを撮るときの枠の初期位置として覚える
    const c = r.src;
    state.frames[r.id] = { x: r.sel.x / c.width, y: r.sel.y / c.height, w: r.sel.w / c.width, h: r.sel.h / c.height };
    Store.set('frames', state.frames).catch(() => {});
  }
  markDirty();
  ocrSeq++;  // 進行中の読み取り結果は捨てる
  state.reader = null;
  if (goNext) {
    const idx = METERS.findIndex(x => x.id === m.id);
    const next = [...METERS.slice(idx + 1), ...METERS.slice(0, idx)].find(x => !getVal(state.draft, x.id));
    if (next) { openReader(next.id); return; }
    toast('すべて入力しました');
  }
  showView('home');
}

// ---------- CSV ----------
function csvEscape(v) {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function buildCSV(records) {
  const rows = [...records]
    .sort((a, b) => recKey(a).localeCompare(recKey(b)))
    .map(r => CSV_COLS.map(([, f]) => f(r)));
  const lines = [CSV_COLS.map(([h]) => h), ...rows].map(row => row.map(csvEscape).join(','));
  return '﻿' + lines.join('\r\n') + '\r\n';  // BOM付きUTF-8・CRLF（Windows版Excelで文字化けしない）
}
/** 1回分のCSVのファイル名：meter_点検日_点検者.csv（複数の人が出しても区別できるように） */
function csvName(rec) {
  const who = (rec.inspector || '').trim().replace(/[\\/:*?"<>|\s]+/g, '');
  return `meter_${recDate(rec).replace(/-/g, '')}${who ? '_' + who : ''}.csv`;
}

/** 共有シート（ファイルに保存・メール・AirDrop等）で出す。使えなければダウンロード */
async function shareCSV(records, filename) {
  const file = new File([buildCSV(records)], filename, { type: 'text/csv' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: filename });
      return;
    } catch (e) {
      if (e.name === 'AbortError') return;
      console.warn('share failed, falling back to download', e);
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  toast(`${filename} を出力しました`);
}

/** 点検者の候補（この端末で使った名前）を入力欄の候補に出す */
function renderInspectorList() {
  const names = [...new Set([...state.inspectors, ...state.records.map(r => (r.inspector || '').trim())].filter(Boolean))];
  $('#inspector-list').innerHTML = names.map(n => `<option value="${esc(n)}"></option>`).join('');
}
async function rememberInspector(name) {
  name = (name || '').trim();
  if (!name) return;
  state.inspectors = [name, ...state.inspectors.filter(n => n !== name)].slice(0, 20);
  await Store.set('inspectors', state.inspectors).catch(() => {});
}

// ---------- 履歴画面 ----------
function renderHistory() {
  const list = [...state.records].sort((a, b) => recKey(b).localeCompare(recKey(a)));
  $('#history-list').innerHTML = list.length ? list.map(r => {
    const done = METERS.filter(m => getVal(r, m.id)).length;
    const warns = recordWarnings(r).length;
    return `<li class="history-item">
      <div class="h-title">${esc(recDate(r))}　${esc(r.inspector || '（点検者なし）')}</div>
      <div class="h-meta">入力 ${done}/${METERS.length}${warns ? `　⚠ 確認 ${warns}件` : ''}${r.id === state.draft.id ? '　（点検画面で表示中）' : ''}</div>
      <div class="row">
        <button class="btn small" data-act="open" data-id="${r.id}">開く・直す</button>
        <button class="btn small" data-act="csv" data-id="${r.id}">CSV</button>
        <button class="btn small danger" data-act="delete" data-id="${r.id}">削除</button>
      </div>
    </li>`;
  }).join('') : '<li class="empty-text">まだ保存した点検はありません。</li>';
}

async function renderInfo() {
  const idb = await Store.available();
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  let usage = '';
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      usage = `　使用容量 約${(est.usage / 1024 / 1024).toFixed(1)}MB`;
    }
  } catch (e) { /* 取れなくてもよい */ }
  let offline = '未対応（http で開いている、またはブラウザが非対応）';
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    const reg = await navigator.serviceWorker.getRegistration().catch(() => null);
    offline = reg && reg.active ? '有効（電波がなくても開けます）' : '準備中（一度閉じて開き直すと有効になります）';
  }
  $('#info').innerHTML = `バージョン ${APP_VERSION}<br>
    オフライン：${offline}<br>
    データ保存：${idb ? 'この端末に保存（IndexedDB）' : '<b style="color:var(--danger)">一時保存のみ（アプリを閉じると消えます）</b>'}${usage}<br>
    起動方法：${standalone ? 'ホーム画面から起動' : 'ブラウザで表示中（ホーム画面に追加するとアプリのように使えます）'}`;
}

// ---------- イベント ----------
function bindEvents() {
  document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => showView(t.dataset.tab)));

  $('#in-date').addEventListener('change', e => {
    state.draft.date = e.target.value;
    delete state.draft.datetime;
    markDirty(); renderHome();
  });
  $('#in-inspector').addEventListener('input', e => {
    state.draft.inspector = e.target.value;
    markDirty();
  });
  $('#in-inspector').addEventListener('change', e => {
    Store.set('lastInspector', e.target.value.trim()).catch(() => {});
    rememberInspector(e.target.value).then(renderInspectorList);
  });
  $('#in-note').addEventListener('input', e => { state.draft.note = e.target.value; markDirty(); });

  $('#meter-list').addEventListener('click', e => {
    const b = e.target.closest('.meter-card');
    if (b) openReader(b.dataset.id);
  });

  $('#btn-save').addEventListener('click', () => {
    const rec = prepareSave();
    if (!rec) return;
    commitSave(rec).then(() => toast('保存しました'));
  });
  $('#btn-export-current').addEventListener('click', () => {
    let rec = state.draft;
    if (state.dirty || !isSaved(rec)) {
      rec = prepareSave();
      if (!rec) return;
      commitSave(rec);  // 共有シートを先に開くため待たない
    }
    shareCSV([rec], csvName(rec));
  });
  $('#btn-new').addEventListener('click', () => {
    if (state.dirty && !confirm('保存していない変更があります。破棄して新しい点検を始めますか？')) return;
    state.draft = newDraft(state.draft.inspector);
    state.dirty = false;
    persistDraft();
    renderHome();
    toast('新しい点検を始めました');
  });

  $('#btn-camera').addEventListener('click', () => $('#file-camera').click());
  $('#btn-library').addEventListener('click', () => $('#file-library').click());
  $('#file-camera').addEventListener('change', onFileChosen);
  $('#file-library').addEventListener('change', onFileChosen);
  $('#btn-rotate').addEventListener('click', rotateSource);
  $('#btn-ocr').addEventListener('click', runOCR);
  $('#value-input').addEventListener('input', updateReaderWarnings);
  $('#value-input').addEventListener('keydown', e => { if (e.key === 'Enter') e.target.blur(); });
  $('#btn-confirm-next').addEventListener('click', () => confirmReader(true));
  $('#btn-confirm').addEventListener('click', () => confirmReader(false));
  $('#btn-reader-back').addEventListener('click', () => {
    const r = state.reader;
    const v = toHalfWidth($('#value-input').value.trim());
    if (r && v !== getVal(state.draft, r.id) && !confirm('確定していない値は消えます。一覧へ戻りますか？')) return;
    ocrSeq++;
    state.reader = null;
    showView('home');
  });
  window.addEventListener('resize', () => { if (state.reader) drawCrop(); });
  setupCropDrag();

  $('#history-list').addEventListener('click', async e => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const rec = state.records.find(r => r.id === b.dataset.id);
    if (!rec) return;
    if (b.dataset.act === 'open') {
      if (state.dirty && rec.id !== state.draft.id && !confirm('点検画面に保存していない変更があります。破棄して開きますか？')) return;
      if (rec.id !== state.draft.id || !state.dirty) {
        state.draft = JSON.parse(JSON.stringify(rec));
        state.dirty = false;
        persistDraft();
      }
      showView('home');
    } else if (b.dataset.act === 'csv') {
      shareCSV([rec], csvName(rec));
    } else if (b.dataset.act === 'delete') {
      if (!confirm(`${recDate(rec)}（${rec.inspector || '点検者なし'}）の点検を削除します。元に戻せません。よろしいですか？`)) return;
      await Store.deleteRecord(rec.id);
      state.records = state.records.filter(r => r.id !== rec.id);
      if (state.draft.id === rec.id) { state.draft.createdAt = null; state.dirty = true; persistDraft(); }
      renderHistory();
      toast('削除しました');
    }
  });
  $('#btn-export-period').addEventListener('click', () => {
    const from = $('#in-from').value, to = $('#in-to').value;
    const list = state.records.filter(r => {
      const d = recDate(r);
      return (!from || d >= from) && (!to || d <= to);
    });
    if (!list.length) { alert('この期間の点検はありません。'); return; }
    shareCSV(list, `meter_${(from || 'start').replace(/-/g, '')}-${(to || 'end').replace(/-/g, '')}.csv`);
  });
  $('#btn-warmup').addEventListener('click', async () => {
    const st = $('#warmup-status');
    ocrProgressHandler = m => {
      if (m.status) st.textContent = `${OCR_STEP_JA[m.status] || m.status}… ${Math.round((m.progress || 0) * 100)}%`;
    };
    st.textContent = '準備しています…';
    try {
      await getWorker();
      st.textContent = '準備できました。電波がない場所でも読み取れるはずです（iPhoneでは要確認）。';
    } catch (e) {
      st.textContent = e.message;
    }
  });
}

// ---------- 起動 ----------
async function init() {
  bindEvents();
  try {
    state.records = (await Store.allRecords()) || [];
    state.inspectors = (await Store.get('inspectors')) || [];
    state.frames = (await Store.get('frames')) || {};
    const saved = await Store.get('draft');
    if (saved && saved.draft) {
      state.draft = saved.draft;
      state.dirty = !!saved.dirty;
      if (!state.draft.date) state.draft.date = recDate(state.draft) || localDate();
    } else {
      state.draft = newDraft((await Store.get('lastInspector')) || '');
    }
  } catch (e) {
    console.error(e);
    state.draft = state.draft || newDraft();
  }
  const today = new Date();
  $('#in-from').value = localDate(new Date(today.getFullYear(), today.getMonth(), 1));
  $('#in-to').value = localDate(today);
  showView('home');
  renderInfo();

  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(e => console.warn('SW registration failed', e));
  }
}
init();
