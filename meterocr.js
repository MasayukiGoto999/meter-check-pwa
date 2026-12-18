'use strict';
/* メーターの種類ごとの読み取り（端末内処理・外部送信なし）
 * 各メーターの表示形式（表示の種類・桁数・小数の位置）が決まっていることを使って読む。
 *   led7  : 赤く光る7セグメント表示（A号・B号流量計）
 *   lcd7  : 液晶の7セグメント表示（キュービクル電力・ボイラー軟水メーター）
 *   drum  : 数字が回るドラム式カウンター（井戸水・上水タンク入口・水道元）
 *   needle: 針のメーター（LPG受入前）
 * 枠（sel）は「数字の列」または「文字盤」に合わせてもらう。7セグは枠の中を桁数で等分し、
 * 位置・大きさ・傾きを少しずつ変えて、一番きれいに数字として読める並びを探す。
 *
 * MeterOCR.read(canvas, sel, fmt, { ocrLine, ocrChar }) → Promise<{ text, conf(0-100), detail } | null>
 *   ocrLine / ocrChar(canvas) : ドラム式用の文字認識（Tesseract）。{ text, conf } を返す。
 */
const MeterOCR = (() => {
  // ---------- 共通 ----------
  /** sel の周りに余白 pad（割合）をつけて切り出し、高さ targetH に縮める */
  function grab(src, sel, targetH, pad = 0) {
    const px = sel.w * pad, py = sel.h * pad;
    const sx = Math.max(0, sel.x - px), sy = Math.max(0, sel.y - py);
    const ex = Math.min(src.width, sel.x + sel.w + px), ey = Math.min(src.height, sel.y + sel.h + py);
    const s = targetH / (ey - sy);
    const w = Math.max(1, Math.round((ex - sx) * s)), h = Math.max(1, Math.round((ey - sy) * s));
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, sx, sy, ex - sx, ey - sy, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data;
    const n = w * h, R = new Float32Array(n), G = new Float32Array(n), B = new Float32Array(n), Y = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      R[i] = d[i * 4]; G[i] = d[i * 4 + 1]; B[i] = d[i * 4 + 2];
      Y[i] = 0.299 * R[i] + 0.587 * G[i] + 0.114 * B[i];
    }
    const box = { x: (sel.x - sx) * s, y: (sel.y - sy) * s, w: sel.w * s, h: sel.h * s };
    return { w, h, R, G, B, Y, canvas: c, box, scale: s };
  }

  function otsu(vals) {
    const hist = new Float64Array(256);
    for (const v of vals) hist[Math.max(0, Math.min(255, Math.round(v)))]++;
    const total = vals.length;
    let sum = 0;
    for (let t = 0; t < 256; t++) sum += t * hist[t];
    let sumB = 0, wB = 0, best = -1, thr = 127;
    for (let t = 0; t < 256; t++) {
      wB += hist[t]; if (!wB) continue;
      const wF = total - wB; if (!wF) break;
      sumB += t * hist[t];
      const mB = sumB / wB, mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; thr = t; }
    }
    return thr;
  }

  /** 2つのかたまりに分ける（1次元の k-means）。{ lo, hi } */
  function twoMeans(vals) {
    let lo = Infinity, hi = -Infinity;
    for (const v of vals) { if (v < lo) lo = v; if (v > hi) hi = v; }
    if (hi - lo < 1e-6) return { lo, hi };
    for (let it = 0; it < 12; it++) {
      const thr = (lo + hi) / 2;
      let sl = 0, nl = 0, sh = 0, nh = 0;
      for (const v of vals) { if (v > thr) { sh += v; nh++; } else { sl += v; nl++; } }
      const nlo = nl ? sl / nl : lo, nhi = nh ? sh / nh : hi;
      if (Math.abs(nlo - lo) < 0.01 && Math.abs(nhi - hi) < 0.01) break;
      lo = nlo; hi = nhi;
    }
    return { lo, hi };
  }

  /** 読んだ数字の列を決まった形式（小数の位置）にする */
  function format(digits, fmt) {
    if (!digits || /[^0-9]/.test(digits)) return null;
    if (fmt.decimals) {
      const k = digits.length - fmt.decimals;
      if (k <= 0) return null;
      return digits.slice(0, k) + '.' + digits.slice(k);
    }
    return digits;
  }

  // ---------- 7セグメント（格子に合わせて読む） ----------
  // 1桁の枠を (u: 0〜1 左→右, t: 0〜1 上→下) で表したときの、各セグメントの中心線
  const SEG_LINES = {
    a: { h: true, t: 0.07, u0: 0.3, u1: 0.7 },
    g: { h: true, t: 0.5, u0: 0.3, u1: 0.7 },
    d: { h: true, t: 0.93, u0: 0.3, u1: 0.7 },
    f: { h: false, u: 0.1, t0: 0.2, t1: 0.38 },
    b: { h: false, u: 0.9, t0: 0.2, t1: 0.38 },
    e: { h: false, u: 0.1, t0: 0.62, t1: 0.8 },
    c: { h: false, u: 0.9, t0: 0.62, t1: 0.8 },
  };
  const SEG_KEYS = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  const PATTERNS = [
    ['0', 'abcdef'], ['1', 'bc'], ['2', 'abdeg'], ['3', 'abcdg'], ['4', 'bcfg'], ['5', 'acdfg'],
    ['6', 'acdefg'], ['6', 'cdefg'], ['7', 'abc'], ['7', 'abcf'], ['8', 'abcdefg'], ['9', 'abcdfg'], ['9', 'abcfg'],
  ].map(([d, p]) => [d, SEG_KEYS.map(k => p.includes(k))]);
  // 各セグメントの見本の点（u, t）。線の太さ方向に3本、長さ方向に5点
  const SAMPLES = {};
  for (const k of SEG_KEYS) {
    const L = SEG_LINES[k], pts = [];
    for (const off of [-0.035, 0, 0.035]) for (let i = 0; i < 5; i++) {
      const f = i / 4;
      if (L.h) pts.push([L.u0 + (L.u1 - L.u0) * f, L.t + off]);
      else pts.push([L.u + off * 1.6, L.t0 + (L.t1 - L.t0) * f]);
    }
    SAMPLES[k] = pts;
  }

  // 数字の内側の「穴」（どの数字でも消えている場所）。その桁の背景の明るさの基準にする
  const HOLES = [];
  for (const [u, t] of [[0.5, 0.28], [0.5, 0.72]]) { const pts = []; for (const du of [-0.1, 0, 0.1]) for (const dt of [-0.05, 0, 0.05]) pts.push([u + du, t + dt]); HOLES.push(pts); }

  /** 「点灯している強さ」の画像（大きいほど点灯） */
  function litChannel(img, fmt) {
    const n = img.w * img.h, v = new Float32Array(n);
    if (fmt.type === 'led7') {
      // 赤LED：赤の強さに、芯の白っぽさ（緑）を足す。にじみは芯より暗いので区別しやすくなる
      const k = fmt.lit || 'rg';
      for (let i = 0; i < n; i++) {
        const r = img.R[i], g = img.G[i];
        v[i] = k === 'r' ? r : k === 'g' ? g : k === 'rsat' ? Math.min(255, Math.max(0, r - 190) * 3 + g * 0.4) : Math.min(255, 0.75 * r + 0.5 * g);
      }
    } else {
      for (let i = 0; i < n; i++) v[i] = 255 - img.Y[i];
    }
    return v;
  }

  /** 1桁ぶんの枠（左上 x0,y0・幅 cw・高さ ch・傾き shear）で7本のセグメントの値を測る */
  function measureCell(v, W, H, x0, y0, cw, ch, shear, out, o, useHoles = true) {
    const avg = pts => {
      let sum = 0, cnt = 0;
      for (const [u, t] of pts) {
        const y = y0 + t * ch, x = x0 + u * cw + shear * (y0 + ch / 2 - y);
        const xi = Math.round(x), yi = Math.round(y);
        if (xi < 0 || yi < 0 || xi >= W || yi >= H) continue;
        sum += v[yi * W + xi]; cnt++;
      }
      return cnt ? sum / cnt : 0;
    };
    // 穴の明るさ（暗い方）を引いて、照明のむらや反射を打ち消す
    // （LEDは穴まで光がにじむので使わない）
    const base = useHoles ? Math.min(avg(HOLES[0]), avg(HOLES[1])) : 0;
    for (let s = 0; s < 7; s++) out[o + s] = avg(SAMPLES[SEG_KEYS[s]]) - base;
  }
  const gridPitch = (g, N) => (g.x1 - g.x0) / (N - 1 + g.cw);
  function measure(v, W, H, g, N, useHoles) {
    const out = new Float32Array(N * 7);
    const pitch = gridPitch(g, N), cw = pitch * g.cw, ch = g.y1 - g.y0;
    for (let i = 0; i < N; i++) measureCell(v, W, H, g.x0 + i * pitch, g.y0, cw, ch, g.shear, out, i * 7, useHoles);
    return out;
  }

  /** 1桁を数字に当てはめる。lo/hi は「消灯」「点灯」の代表値 */
  function decodeCell(vals, o, lo, hi, allowBlank) {
    const span = Math.max(1, hi - lo);
    const q = SEG_KEYS.map((_, s) => Math.max(0, Math.min(1, (vals[o + s] - lo) / span)));
    const ranked = PATTERNS.map(([d, p]) => [d, p.reduce((c, on, s) => c + (on ? 1 - q[s] : q[s]), 0)]);
    if (allowBlank) ranked.push(['', q.reduce((a, b) => a + b, 0)]);
    ranked.sort((a, b) => a[1] - b[1]);
    const uniq = []; for (const r of ranked) if (!uniq.some(u => u[0] === r[0])) uniq.push(r);
    return { digit: uniq[0][0], cost: uniq[0][1], alt: uniq.slice(1, 3), q };
  }
  function decodeAll(vals, N, fmt) {
    // 値は「穴（背景）との差」なので 0 が消灯の基準。消えたセグメントの残像があれば lo はそれより上になる
    const tm = twoMeans(vals);
    const lo = fmt.type === 'lcd7' ? Math.max(0, tm.lo) : tm.lo, hi = Math.max(lo + 1, tm.hi);
    let cost = 0;
    const cells = [];
    for (let i = 0; i < N; i++) {
      const c = decodeCell(vals, i * 7, lo, hi, i < (fmt.blankLead ?? 0));
      cells.push(c); cost += c.cost;
    }
    return { cells, cost, contrast: Math.max(0, hi - lo) / 255, lo, hi };
  }

  /** 赤LED：枠の中で強く光っている範囲に枠を詰める（枠が大きめでも読めるように） */
  function fitLED(src, sel) {
    const x0 = Math.max(0, Math.round(sel.x)), y0 = Math.max(0, Math.round(sel.y));
    const w = Math.min(src.width - x0, Math.round(sel.w)), h = Math.min(src.height - y0, Math.round(sel.h));
    if (w < 4 || h < 4) return sel;
    const d = src.getContext('2d', { willReadFrequently: true }).getImageData(x0, y0, w, h).data;
    // 行・列ごとの光っている画素の数から範囲を決める（ぽつんとした反射は無視）
    const cols = new Uint32Array(w), rows = new Uint32Array(h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; if (d[i] > 225 && d[i] - d[i + 2] > 60) { cols[x]++; rows[y]++; } }
    const span = (a, min) => { let s0 = -1, s1 = -1; for (let i = 0; i < a.length; i++) if (a[i] >= min) { if (s0 < 0) s0 = i; s1 = i; } return [s0, s1]; };
    const [cx0, cx1] = span(cols, Math.max(2, h * 0.02)), [ry0, ry1] = span(rows, Math.max(2, w * 0.01));
    if (cx0 < 0 || ry0 < 0) return sel;
    const fit = { x: x0 + cx0, y: y0 + ry0, w: cx1 - cx0 + 1, h: ry1 - ry0 + 1 };
    return fit.w > w * 0.2 && fit.h > h * 0.2 ? fit : sel;
  }

  function readSevenSeg(src, sel0, fmt) {
    const N = fmt.cells;
    const sel = fmt.type === 'led7' && fmt.autoFit !== false ? fitLED(src, sel0) : sel0;
    const img = grab(src, sel, 140, fmt.sub ? 0.3 : 0.12);
    const v = litChannel(img, fmt);
    const { w: W, h: H, box } = img;
    const cw = fmt.cw ?? 0.75;           // 数字の幅 ÷ 桁の間隔
    let best = null;
    const tried = [];
    const tryGrid = g => {
      const r = decodeAll(measure(v, W, H, g, N, fmt.type === 'lcd7'), N, fmt);
      // 数字の形に合うほど（cost 小）、点灯と消灯の差がはっきりしているほど（contrast 大）良い
      const score = r.cost / N - (fmt.cweight ?? 2.5) * r.contrast;
      const e = { score, g, r };
      tried.push(e);
      if (!best || score < best.score) best = e;
    };
    // 粗く探してから細かく探す
    const sh0 = fmt.shear ?? 0.1;
    const shears = [-0.15, -0.075, 0, 0.075, 0.15].map(d => sh0 + d);
    const dx = box.w * 0.04, dy = box.h * 0.06;
    for (const sh of shears) for (let a = -2; a <= 2; a++) for (let b = -2; b <= 2; b++) for (let c = -1; c <= 1; c++) for (let d = -1; d <= 1; d++) {
      tryGrid({ x0: box.x + a * dx, x1: box.x + box.w + b * dx, y0: box.y + c * dy, y1: box.y + box.h + d * dy, shear: sh, cw });
    }
    for (let round = 1; round <= 3; round++) {
      const g0 = best.g, sx = dx / (2 * round), sy = dy / (2 * round), ss = 0.04 / round;
      for (const sh of [-ss, 0, ss]) for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) for (let d = -1; d <= 1; d++) {
        tryGrid({ x0: g0.x0 + a * sx, x1: g0.x1 + b * sx, y0: g0.y0 + c * sy, y1: g0.y1 + d * sy, shear: g0.shear + sh, cw });
      }
    }
    // 当てはまりの良い並び方の上位で「読み」を多数決する（1つの並びに頼るより枠のずれに強い）
    const T = fmt.voteT ?? 0;
    if (T > 0) {
      const key = e => e.r.cells.map(c => c.digit || '_').join('');
      const votes = new Map();
      tried.sort((a, b) => a.score - b.score);
      for (const e of tried.slice(0, fmt.voteK ?? 60)) { const k = key(e); votes.set(k, (votes.get(k) || 0) + Math.exp(-(e.score - best.score) / T)); }
      const win = [...votes.entries()].sort((a, b) => b[1] - a[1])[0][0];
      best = tried.find(e => key(e) === win);
    }
    const { r, g } = best;
    let cells = r.cells;
    if (fmt.keepFirst) cells = cells.slice(0, fmt.keepFirst);
    if (fmt.keepLast) cells = cells.slice(-fmt.keepLast);
    // 小さい桁（例：軟水メーターの L 表示の先頭＝0.1m³の桁）を、大きい数字の右隣の決まった位置で読む
    let sub = null;
    if (fmt.sub) {
      const ch = g.y1 - g.y0, sb = fmt.sub;
      let sBest = null;
      const out = new Float32Array(7);
      for (let a = -4; a <= 6; a++) for (let b = -3; b <= 3; b++) for (let k = -2; k <= 2; k++) {
        const sh = ch * (sb.h + k * 0.04);
        const x0 = g.x1 + ch * (sb.dx + a * 0.03), y0 = g.y0 + ch * (sb.dy + b * 0.03);
        measureCell(v, W, H, x0, y0, sh * sb.ar, sh, g.shear, out, 0, true);
        const c = decodeCell(out, 0, r.lo, r.hi, false);
        if (!sBest || c.cost < sBest.cost) sBest = { ...c, box: [x0, y0, sh * sb.ar, sh] };
      }
      sub = sBest; cells = [...cells, sub];
    }
    const digits = cells.map(c => c.digit).join('');
    const worst = Math.max(...cells.map(c => c.cost));
    const margin = Math.min(...cells.map(c => (c.alt[0] ? c.alt[0][1] : 7) - c.cost));
    const conf = Math.round(Math.max(0, Math.min(100, 100 - worst * 45 + Math.min(1.5, margin) * 10 - (r.contrast < 0.12 ? 30 : 0))));
    return {
      digits, conf,
      detail: { all: r.cells.map(c => c.digit || '_').join(''), contrast: +r.contrast.toFixed(2), shear: +g.shear.toFixed(3), cells: cells.map(c => `${c.digit || '_'}:${c.cost.toFixed(2)}`), q: r.cells.map(c => c.q.map(x => x.toFixed(1)).join('')), lohi: [Math.round(r.lo), Math.round(r.hi)] },
      debug: { img, grid: g, N, sub },
    };
  }

  // ---------- ドラム式（枠を桁数で等分し、1行にまとめ直して文字認識） ----------
  async function readDrum(src, sel0, fmt, opt) {
    const N = fmt.cells;
    // 窓の上下に見える隣の数字を避けるため、枠の上下を少し削ることがある（メーターごとの設定）
    const [vc0, vc1] = fmt.vcrop || [0, 1];
    const sel = { x: sel0.x, y: sel0.y + sel0.h * vc0, w: sel0.w, h: sel0.h * (vc1 - vc0) };
    const cellH = 80, img = grab(src, sel, cellH, 0);
    const { w: IW, h: IH, Y } = img;
    // 影やむらに強いよう、周りの平均より暗い（明るい）ところを数字とする
    const rad = Math.round(IH * 0.35);
    const integ = new Float64Array((IW + 1) * (IH + 1));
    for (let y = 0; y < IH; y++) { let row = 0; for (let x = 0; x < IW; x++) { row += Y[y * IW + x]; integ[(y + 1) * (IW + 1) + x + 1] = integ[y * (IW + 1) + x + 1] + row; } }
    const localMean = (x, y, cx0, cx1) => {
      const x0 = Math.max(cx0, x - rad), x1 = Math.min(cx1, x + rad + 1), y0 = Math.max(0, y - rad), y1 = Math.min(IH, y + rad + 1);
      return (integ[y1 * (IW + 1) + x1] - integ[y0 * (IW + 1) + x1] - integ[y1 * (IW + 1) + x0] + integ[y0 * (IW + 1) + x0]) / ((x1 - x0) * (y1 - y0));
    };
    const light = fmt.ink === 'light';      // 黒いドラムに白い数字
    // 1桁の切り出しは間隔より広めにとり、その中で中央に近い数字を選ぶ（枠が少しずれても拾える）
    const pitch = IW / N, cw = Math.round(pitch * 1.25), gap = 18;
    const out = document.createElement('canvas');
    out.width = N * (cw + gap) + gap; out.height = IH + 24;
    const octx = out.getContext('2d');
    octx.fillStyle = '#fff'; octx.fillRect(0, 0, out.width, out.height);
    const cellCanvases = [], offsets = [], glyphs = [];
    for (let i = 0; i < N; i++) {
      const x0 = Math.max(0, Math.min(IW - cw, Math.round(i * pitch + (pitch - cw) / 2)));
      const ink = new Uint8Array(cw * IH);
      for (let y = 0; y < IH; y++) for (let x = 0; x < cw; x++) {
        const v = Y[y * IW + x0 + x], m = localMean(x0 + x, y, x0, x0 + cw);   // 平均はその桁の中だけで取る（隣のドラムの色に引っぱられない）
        ink[y * cw + x] = (light ? v > m + 18 : v < m - 18) ? 1 : 0;
      }
      // 窓の縁（横いっぱいの線）とドラムの仕切り（端の縦線）を消す
      for (let y = 0; y < IH; y++) { let n = 0; for (let x = 0; x < cw; x++) n += ink[y * cw + x]; if (n > cw * 0.7) for (let x = 0; x < cw; x++) ink[y * cw + x] = 0; }
      for (let x = 0; x < cw; x++) {
        let n = 0; for (let y = 0; y < IH; y++) n += ink[y * cw + x];
        if (n > IH * 0.8) for (let y = 0; y < IH; y++) ink[y * cw + x] = 0;
      }
      clearBorderInk(ink, cw, IH);
      glyphs.push(mainGlyph(ink, cw, IH));
      const c = document.createElement('canvas'); c.width = cw; c.height = IH;
      const cctx = c.getContext('2d'); const id = cctx.createImageData(cw, IH);
      for (let j = 0; j < ink.length; j++) { const p = ink[j] ? 0 : 255; id.data[j * 4] = id.data[j * 4 + 1] = id.data[j * 4 + 2] = p; id.data[j * 4 + 3] = 255; }
      cctx.putImageData(id, 0, 0);
      octx.drawImage(c, gap + i * (cw + gap), 12);
      cellCanvases.push(c);
    }
    // 1桁ずつ、数字の形の見本と比べる
    const res = cellCanvases.map((c, i) => matchGlyph(c, glyphs[i]));
    // 文字認識（Tesseract）でも1桁ずつ読み、両方の結果を合わせる
    if (opt && opt.ocrChar) {
      for (let i = 0; i < N; i++) {
        const g = glyphs[i]; if (!g || g.rel < 0.45) continue;
        const pc = document.createElement('canvas'); const sc = 60 / g.h;
        pc.width = Math.round(g.w * sc) + 40; pc.height = 100;
        const pctx = pc.getContext('2d'); pctx.fillStyle = '#fff'; pctx.fillRect(0, 0, pc.width, pc.height);
        const gc = document.createElement('canvas'); gc.width = g.w; gc.height = g.h;
        const gctx = gc.getContext('2d'), id = gctx.createImageData(g.w, g.h);
        for (let j = 0; j < g.pix.length; j++) { const p = g.pix[j] ? 0 : 255; id.data[j * 4] = id.data[j * 4 + 1] = id.data[j * 4 + 2] = p; id.data[j * 4 + 3] = 255; }
        gctx.putImageData(id, 0, 0); pctx.drawImage(gc, 20, 20, g.w * sc, 60);
        const rc = await opt.ocrChar(pc);
        const d = (rc.text || '').replace(/[^0-9]/g, '').slice(0, 1);
        const t = res[i];
        if (d && (!t || rc.conf >= 60 || d === t.digit || d === t.second)) res[i] = { digit: d, score: t ? t.score : 0, second: t ? t.digit : '', conf: Math.round(d === (t && t.digit) ? Math.max(rc.conf, t.conf) : Math.min(rc.conf, 75)), by: 'ocr' };
      }
    }
    let digits = res.map(x => x ? x.digit : '?').join('');
    let conf = Math.min(...res.map(x => x ? x.conf : 0));
    for (let i = 0; i < N; i++) offsets[i] = glyphs[i] ? glyphs[i].offset : 0;
    // 回転途中のドラム：数字は下から上がってくるので、数字が窓の下寄りなら「まだ1つ前の数字」
    const rolled = [];
    if (digits.length === N) {
      const arr = digits.split('');
      for (let i = 0; i < N; i++) if (offsets[i] > (fmt.rollThr ?? 0.1)) { arr[i] = String((+arr[i] + 9) % 10); rolled.push(i); }
      digits = arr.join('');
      if (rolled.length) conf = Math.min(conf, 70);
    }
    // 小数1位を「×0.1」の赤い針から読む（数字窓との位置関係はメーターの形で決まっている）
    let dial = null;
    if (fmt.dial && digits.length === N) {
      dial = readRedDial(src, sel0, fmt.dial);
      if (dial) { digits += String(dial.digit); conf = Math.min(conf, dial.conf); }
      else conf = Math.min(conf, 20);
    }
    return { digits, conf: Math.round(conf), detail: { match: res.map(x => x ? `${x.digit}:${x.score.toFixed(2)}/${x.second}` : '?'), offsets: offsets.map(o => +o.toFixed(2)), rolled, dial: dial && dial.detail }, debug: { line: out, glyphs } };
  }

  /** 1桁の枠の中から「数字本体」を取り出す：中央に近く、背の高いかたまり（横に重なるものはまとめる） */
  function mainGlyph(m, w, h) {
    const lab = new Int32Array(w * h).fill(-1), comps = [], stack = [];
    for (let i = 0; i < w * h; i++) {
      if (!m[i] || lab[i] >= 0) continue;
      const c = { x0: w, x1: -1, y0: h, y1: -1, n: 0, id: comps.length };
      lab[i] = c.id; stack.push(i);
      while (stack.length) {
        const j = stack.pop(), x = j % w, y = (j - x) / w; c.n++;
        if (x < c.x0) c.x0 = x; if (x > c.x1) c.x1 = x; if (y < c.y0) c.y0 = y; if (y > c.y1) c.y1 = y;
        if (x > 0 && m[j - 1] && lab[j - 1] < 0) { lab[j - 1] = c.id; stack.push(j - 1); }
        if (x < w - 1 && m[j + 1] && lab[j + 1] < 0) { lab[j + 1] = c.id; stack.push(j + 1); }
        if (y > 0 && m[j - w] && lab[j - w] < 0) { lab[j - w] = c.id; stack.push(j - w); }
        if (y < h - 1 && m[j + w] && lab[j + w] < 0) { lab[j + w] = c.id; stack.push(j + w); }
      }
      comps.push(c);
    }
    // 背が高く、細すぎない（仕切りの線ではない）かたまり。幅の基準は1桁の間隔（= w / 1.25）
    const tall = comps.filter(c => c.y1 - c.y0 + 1 >= h * 0.3 && c.x1 - c.x0 + 1 >= w / 1.25 * 0.13);
    if (!tall.length) return null;
    const cx = w / 2;
    tall.sort((a, b) => Math.abs((a.x0 + a.x1) / 2 - cx) - Math.abs((b.x0 + b.x1) / 2 - cx) || b.n - a.n);
    const g = { ...tall[0], ids: [tall[0].id] };
    // 横に重なる小さいかたまり（数字の欠けた部分）もまとめる
    for (const c of comps) if (c !== tall[0] && c.x1 >= g.x0 && c.x0 <= g.x1 && c.y0 >= g.y0 - h * 0.03 && c.y1 <= g.y1 + h * 0.03) {
      g.ids.push(c.id); g.x0 = Math.min(g.x0, c.x0); g.x1 = Math.max(g.x1, c.x1); g.y0 = Math.min(g.y0, c.y0); g.y1 = Math.max(g.y1, c.y1);
    }
    const set = new Set(g.ids), gw = g.x1 - g.x0 + 1, gh = g.y1 - g.y0 + 1;
    const pix = new Uint8Array(gw * gh);
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) if (set.has(lab[(g.y0 + y) * w + g.x0 + x])) pix[y * gw + x] = 1;
    return { pix, w: gw, h: gh, offset: ((g.y0 + g.y1) / 2 - h / 2) / h, rel: gh / h };
  }

  // 数字の形の見本（端末のフォントで描いて作る）
  const TW = 24, TH = 36;
  let TEMPLATES = null;
  function normGlyph(pix, w, h) {
    // 高さを TH に合わせ（縦横比はそのまま）、幅 TW の中央に置いた濃淡の配列
    const out = new Float32Array(TW * TH), s = TH / h, nw = Math.min(TW, Math.max(1, Math.round(w * s))), ox = Math.floor((TW - nw) / 2);
    for (let y = 0; y < TH; y++) for (let x = 0; x < nw; x++) {
      const sx0 = Math.floor(x / nw * w), sx1 = Math.max(sx0 + 1, Math.floor((x + 1) / nw * w)), sy0 = Math.floor(y / TH * h), sy1 = Math.max(sy0 + 1, Math.floor((y + 1) / TH * h));
      let c = 0, n = 0; for (let yy = sy0; yy < sy1; yy++) for (let xx = sx0; xx < sx1; xx++) { c += pix[yy * w + xx]; n++; }
      out[y * TW + ox + x] = c / n;
    }
    return out;
  }
  function templates() {
    if (TEMPLATES) return TEMPLATES;
    TEMPLATES = [];
    const c = document.createElement('canvas'); c.width = 80; c.height = 100;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    for (const font of ['500 80px Arial, Helvetica, sans-serif', 'bold 80px Arial, Helvetica, sans-serif', '80px "Arial Narrow", "Helvetica Neue", sans-serif', 'bold 80px "DIN Alternate", "Bahnschrift", "Roboto Condensed", sans-serif', '80px Verdana, sans-serif']) {
      for (let d = 0; d <= 9; d++) {
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 80, 100); ctx.fillStyle = '#000'; ctx.font = font; ctx.textBaseline = 'middle'; ctx.textAlign = 'center';
        ctx.fillText(String(d), 40, 50);
        const id = ctx.getImageData(0, 0, 80, 100).data, m = new Uint8Array(8000);
        let x0 = 80, x1 = -1, y0 = 100, y1 = -1;
        for (let i = 0; i < 8000; i++) if (id[i * 4] < 128) { m[i] = 1; const x = i % 80, y = (i - x) / 80; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        if (x1 < 0) continue;
        const gw = x1 - x0 + 1, gh = y1 - y0 + 1, pix = new Uint8Array(gw * gh);
        for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) pix[y * gw + x] = m[(y0 + y) * 80 + x0 + x];
        TEMPLATES.push({ digit: String(d), v: normGlyph(pix, gw, gh), ar: gw / gh });
      }
    }
    return TEMPLATES;
  }
  /** 取り出した数字を見本と比べる（形の重なり具合＋縦横比） */
  function matchGlyph(_c, g) {
    if (!g || g.rel < 0.3) return null;
    const v = normGlyph(g.pix, g.w, g.h), ar = g.w / g.h;
    const best = {};
    for (const t of templates()) {
      let inter = 0, uni = 0;
      for (let i = 0; i < v.length; i++) { inter += Math.min(v[i], t.v[i]); uni += Math.max(v[i], t.v[i]); }
      const sc = inter / Math.max(1, uni) - Math.abs(Math.log(ar / t.ar)) * 0.15;
      if (best[t.digit] == null || sc > best[t.digit]) best[t.digit] = sc;
    }
    const ranked = Object.entries(best).sort((a, b) => b[1] - a[1]);
    const [digit, score] = ranked[0], second = ranked[1][0], gap = score - ranked[1][1];
    // 数字が窓から半分以上はみ出している（回転途中）ときは自信を下げる
    const conf = Math.round(Math.max(0, Math.min(95, score * 90 + gap * 150 - (g.rel < 0.5 ? 25 : 0))));
    return { digit, score, second, conf };
  }

  /** 端に触れている切れ端・小さい点・窓の縁の線を消す */
  function clearBorderInk(m, w, h) {
    const lab = new Int32Array(w * h).fill(-1), stack = [];
    let id = 0;
    for (let i = 0; i < w * h; i++) {
      if (!m[i] || lab[i] >= 0) continue;
      const pix = []; let touch = false, x0 = w, x1 = 0, y0 = h, y1 = 0;
      lab[i] = id; stack.push(i);
      while (stack.length) {
        const j = stack.pop(), x = j % w, y = (j - x) / w; pix.push(j);
        if (y === 0 || y === h - 1) touch = true;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (x > 0 && m[j - 1] && lab[j - 1] < 0) { lab[j - 1] = id; stack.push(j - 1); }
        if (x < w - 1 && m[j + 1] && lab[j + 1] < 0) { lab[j + 1] = id; stack.push(j + 1); }
        if (y > 0 && m[j - w] && lab[j - w] < 0) { lab[j - w] = id; stack.push(j - w); }
        if (y < h - 1 && m[j + w] && lab[j + w] < 0) { lab[j + w] = id; stack.push(j + w); }
      }
      id++;
      const bh = y1 - y0 + 1, bw = x1 - x0 + 1;
      // 消すもの：上下の端の切れ端（隣の数字）／小さい点／横長の線（窓の縁）／細い縦線（ドラムの仕切り）
      if ((touch && bh < h * 0.45) || pix.length < w * h * 0.006 || (bw > w * 0.9 && bh < h * 0.25) || (bw < w * 0.07 && bh > h * 0.3) || (x0 === 0 || x1 === w - 1) && bw < w * 0.2) for (const j of pix) m[j] = 0;
    }
  }

  /** 赤い針の小さな目盛り（0〜9、12時が0で右回り）を読む */
  function readRedDial(src, sel, d) {
    const r = d.r * sel.w;
    const box = { x: sel.x + d.dx * sel.w - r, y: sel.y + d.dy * sel.w - r, w: 2 * r, h: 2 * r };
    if (box.x < 0 || box.y < 0 || box.x + box.w > src.width || box.y + box.h > src.height) return null;
    const img = grab(src, box, 120, 0);
    const { w, h } = img;
    const pts = [];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      // 赤〜色あせたピンクの針も拾う（白い文字盤は R・G・B がほぼ同じ）
      const i = y * w + x, R = img.R[i], G = img.G[i], B = img.B[i];
      if (R > 90 && R - G > 25 && R - B > 8 && R - (G + B) / 2 > 18) pts.push([x, y]);
    }
    if (pts.length < w * h * 0.01) return null;
    // 赤いかたまりの重心（軸の丸い部分に寄る）から一番遠い点の方向が針の先
    // 軸の位置：文字盤の中心（数字窓からの位置で決めた点）付近の赤い点の重心
    const near = pts.filter(p => Math.hypot(p[0] - w / 2, p[1] - h / 2) < w * 0.18);
    const base = near.length > 10 ? near : pts;
    const cx = base.reduce((a, p) => a + p[0], 0) / base.length, cy = base.reduce((a, p) => a + p[1], 0) / base.length;
    const far = pts.map(p => [p, Math.hypot(p[0] - cx, p[1] - cy)]).sort((a, b) => b[1] - a[1]);
    const top = far.slice(0, Math.max(3, Math.round(far.length * 0.03)));
    const tx = top.reduce((a, p) => a + p[0][0], 0) / top.length, ty = top.reduce((a, p) => a + p[0][1], 0) / top.length;
    let ang = Math.atan2(tx - cx, -(ty - cy)) * 180 / Math.PI; if (ang < 0) ang += 360;
    const pos = ang / 36;                       // 0〜10
    const digit = Math.floor(pos + 0.08) % 10;   // 目盛りちょうどを指しているときの測りの誤差を見込む
    // 目盛りの境目に近いほど自信を下げる
    const frac = pos - Math.floor(pos), edge = Math.min(frac, 1 - frac);
    const conf = Math.round(55 + Math.min(0.5, edge) * 80);
    return { digit, conf, detail: { angle: +ang.toFixed(1), pos: +pos.toFixed(2) } };
  }

  // ---------- 針のメーター ----------
  /** 枠＝文字盤（円）。中心から放射状に暗さを測り、一番暗い向き＝針とする */
  function readNeedle(src, sel, fmt) {
    const img = grab(src, sel, 360, 0);
    const { w, h, Y } = img;
    const R = Math.min(w, h) / 2;
    const [r0, r1] = fmt.ray || [0.45, 0.75];
    let best = null;
    for (let oy = -5; oy <= 5; oy++) for (let ox = -5; ox <= 5; ox++) {
      const cx = w / 2 + ox * R * 0.03, cy = h / 2 + oy * R * 0.03;
      const prof = new Float32Array(720);
      for (let a = 0; a < 720; a++) {
        const th = (a / 2) * Math.PI / 180;           // 12時から時計回り
        const sx = Math.sin(th), sy = -Math.cos(th);
        let s = 0, n = 0;
        for (let r = r0; r <= r1; r += 0.015) {
          const x = Math.round(cx + sx * r * R), y = Math.round(cy + sy * r * R);
          if (x < 0 || y < 0 || x >= w || y >= h) continue;
          s += 255 - Y[y * w + x]; n++;
        }
        prof[a] = n ? s / n : 0;
      }
      let mean = 0; for (const p of prof) mean += p; mean /= 720;
      let bi = 0; for (let i = 1; i < 720; i++) if (prof[i] > prof[bi]) bi = i;
      const peak = prof[bi] - mean;
      // 針とおもりは軸をはさんで一直線：正しい中心なら反対側(180度)にも暗い山がある
      let opp = 0; for (let d = -6; d <= 6; d++) opp = Math.max(opp, prof[(bi + 360 + d + 720) % 720] - mean);
      const score = peak + (fmt.counterweight ? opp : 0);
      if (!best || score > best.score) best = { score, peak, angle: bi / 2, prof, mean };
    }
    // 針の反対側に「おもり」がある形：一直線の両端のうち、細い方を針先とする
    const P = best.prof, mean = best.mean;
    const widthAt = a2 => {   // a2: 0.5度単位
      const half = (P[a2] + mean) / 2; let n = 0;
      for (let d = -80; d <= 80; d++) if (P[(a2 + d + 720) % 720] > half) n++;
      return n;
    };
    let a2 = Math.round(best.angle * 2);
    const opp = (a2 + 360) % 720;
    let oppPeak = opp; for (let d = -20; d <= 20; d++) { const j = (opp + d + 720) % 720; if (P[j] > P[oppPeak]) oppPeak = j; }
    if (P[oppPeak] - mean > 0.4 * best.peak && widthAt(oppPeak) < widthAt(a2)) { a2 = oppPeak; best.angle = a2 / 2; best.peak = P[a2] - mean; }
    let ang = best.angle; if (ang > 180) ang -= 360;            // 12時が0、右回りが正
    // 角度 → 目盛り（目盛りの位置の表で折れ線補間）
    const pts = fmt.scale.points;
    let raw;
    if (ang <= pts[0][0]) raw = pts[0][1] + (ang - pts[0][0]) * (pts[1][1] - pts[0][1]) / (pts[1][0] - pts[0][0]);
    else if (ang >= pts[pts.length - 1][0]) { const [p0, p1] = pts.slice(-2); raw = p1[1] + (ang - p1[0]) * (p1[1] - p0[1]) / (p1[0] - p0[0]); }
    else for (let i = 1; i < pts.length; i++) if (ang <= pts[i][0]) { const [x0, y0] = pts[i - 1], [x1, y1] = pts[i]; raw = y0 + (ang - x0) * (y1 - y0) / (x1 - x0); break; }
    const lim = fmt.limit || [pts[0][1], pts[pts.length - 1][1]];
    const inRange = raw >= lim[0] && raw <= lim[1];
    const val = Math.round(Math.max(lim[0], Math.min(lim[1], raw)));
    // 針以外で一番暗い向きとの差を確からしさにする
    let second = 0;
    for (let i = 0; i < 720; i++) {
      const dd = Math.min(Math.abs(i - best.angle * 2), 720 - Math.abs(i - best.angle * 2));
      const dOpp = Math.min(Math.abs(i - (best.angle * 2 + 360) % 720), 720 - Math.abs(i - (best.angle * 2 + 360) % 720));
      if (dd > 30 && dOpp > 40) second = Math.max(second, best.prof[i] - best.mean);
    }
    const conf = Math.round(Math.max(0, Math.min(90, 35 + (best.peak - second) / Math.max(1, best.peak) * 90)) * (inRange ? 1 : 0.3));
    return { digits: String(val), conf, detail: { angle: +best.angle.toFixed(1), raw: +raw.toFixed(1), peak: Math.round(best.peak), second: Math.round(second) } };
  }

  async function read(src, sel, fmt, opt) {
    if (!fmt) return null;
    let r = null;
    if (fmt.type === 'led7' || fmt.type === 'lcd7') r = readSevenSeg(src, sel, fmt);
    else if (fmt.type === 'drum') r = await readDrum(src, sel, fmt, opt);
    else if (fmt.type === 'needle') r = readNeedle(src, sel, fmt);
    if (!r) return null;
    const text = fmt.type === 'needle' ? r.digits : format(r.digits, fmt);
    return { text, raw: r.digits, conf: text ? r.conf : 0, detail: r.detail, debug: r.debug };
  }

  /** 確認用：7セグの格子を画像に描く */
  function drawGrid(r) {
    const { img, grid: g, N, sub } = r.debug;
    const c = document.createElement('canvas'); c.width = img.w; c.height = img.h;
    const ctx = c.getContext('2d'); ctx.drawImage(img.canvas, 0, 0);
    const pitch = gridPitch(g, N), cw = pitch * g.cw, ch = g.y1 - g.y0;
    const dot = (x0, y0, w, hh) => { for (const k of SEG_KEYS) for (const [u, t] of SAMPLES[k]) { const y = y0 + t * hh, x = x0 + u * w + g.shear * (y0 + hh / 2 - y); ctx.fillRect(x - 1, y - 1, 2, 2); } };
    ctx.fillStyle = '#0f0';
    for (let i = 0; i < N; i++) dot(g.x0 + i * pitch, g.y0, cw, ch);
    if (sub) { ctx.fillStyle = '#f0f'; dot(...sub.box); }
    return c;
  }

  return { read, drawGrid };
})();
