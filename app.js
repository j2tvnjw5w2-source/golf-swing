// ゴルフスイング解析：画面の動き
import { analyzeSwing, findSwingCenter, pickFocus, CONNECTIONS, PHASES, PHASE_NAMES, LM } from './analysis.js';

const APP_VERSION = '1.0.0';
const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
$('#ver').textContent = 'v' + APP_VERSION;

// ---------- 設定 ----------
const DEFAULTS = { hand: 'auto', view: 'auto', slow: '1', rate: '30', model: 'full' };
const settings = Object.assign({}, DEFAULTS, safeJSON(localStorage.getItem('golf.settings')));
function safeJSON(s) { try { return JSON.parse(s) || {}; } catch { return {}; } }
function saveSettings() { localStorage.setItem('golf.settings', JSON.stringify(settings)); }

function paintSeg(seg, value) {
  seg.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === String(value)));
}
$$('.seg[data-key]').forEach(seg => {
  const key = seg.dataset.key;
  paintSeg(seg, settings[key]);
  seg.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    settings[key] = b.dataset.v;
    saveSettings();
    paintSeg(seg, settings[key]);
  });
});

// ---------- 画面の切り替え ----------
const screens = ['home', 'prep', 'result', 'history', 'record'];
function show(name) {
  screens.forEach(s => { $('#scr-' + s).hidden = s !== name; });
  const tab = name === 'history' || name === 'record' ? 'history' : 'home';
  $$('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  if (name !== 'result') { const v = $('#resVideo'); if (!v.paused) v.pause(); }
  window.scrollTo(0, 0);
  if (name === 'result') requestAnimationFrame(layoutStage);
}
$$('.tabs button').forEach(b => b.addEventListener('click', () => {
  if (b.dataset.tab === 'history') { renderHistory(); show('history'); }
  else show(cur?.res ? 'result' : cur?.url ? 'prep' : 'home');
}));

// ---------- 処理中の表示 ----------
let cancelFlag = false;
class UserError extends Error {}
class Cancelled extends Error {}
function busy(msg, frac = null, sub = '') {
  $('#busy').hidden = false;
  if (msg != null) $('#busyMsg').textContent = msg;
  if (frac != null) $('#busyBar').style.width = Math.round(frac * 100) + '%';
  $('#busySub').textContent = sub;
}
function idle() { $('#busy').hidden = true; }
$('#bCancel').addEventListener('click', () => { cancelFlag = true; });

// ---------- 今の解析 ----------
let cur = null; // { url, name, range:{start,end}, frames, slow, res, thumbs, recId, memo, created }

$('#file').addEventListener('change', e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  openVideo(URL.createObjectURL(f), f.name);
});

function openVideo(url, name) {
  if (cur?.url) URL.revokeObjectURL(cur.url);
  cur = { url, name, range: { start: null, end: null } };
  const v = $('#prepVideo');
  v.src = url;
  paintRange();
  show('prep');
}

function fmt(t) { return t == null ? '' : t.toFixed(1) + '秒'; }
function paintRange() {
  const r = cur.range;
  $('#rangeTxt').textContent = r.start == null && r.end == null ? '動画全体'
    : `${r.start == null ? '最初' : fmt(r.start)} 〜 ${r.end == null ? '最後' : fmt(r.end)}`;
}
$('#bRangeStart').addEventListener('click', () => { cur.range.start = $('#prepVideo').currentTime; if (cur.range.end != null && cur.range.end <= cur.range.start) cur.range.end = null; paintRange(); });
$('#bRangeEnd').addEventListener('click', () => { cur.range.end = $('#prepVideo').currentTime; if (cur.range.start != null && cur.range.start >= cur.range.end) cur.range.start = null; paintRange(); });
$('#bRangeReset').addEventListener('click', () => { cur.range = { start: null, end: null }; paintRange(); });
$('#bPrepBack').addEventListener('click', () => { $('#prepVideo').pause(); show('home'); });
$('#bAnalyze').addEventListener('click', () => { $('#prepVideo').pause(); runAnalysis(); });
$('#bAgain').addEventListener('click', () => { if (cur?.url) URL.revokeObjectURL(cur.url); cur = null; show('home'); });

// ---------- AI（骨格の推定） ----------
let landmarker = null, landmarkerModel = null, fileset = null, mp = null, tsCounter = 0;
async function getLandmarker() {
  if (landmarker && landmarkerModel === settings.model) return landmarker;
  if (!mp) mp = await import('./vendor/mediapipe/vision_bundle.mjs');
  if (!fileset) fileset = await mp.FilesetResolver.forVisionTasks('./vendor/mediapipe/wasm');
  if (landmarker) { try { landmarker.close(); } catch {} landmarker = null; }
  const make = delegate => mp.PoseLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: `./models/pose_landmarker_${settings.model}.task`, delegate },
    runningMode: 'VIDEO', numPoses: 1,
    minPoseDetectionConfidence: 0.4, minPosePresenceConfidence: 0.4, minTrackingConfidence: 0.4,
  });
  try { landmarker = await make('GPU'); }
  catch (e) { console.warn('GPU が使えないため CPU で動かします', e); landmarker = await make('CPU'); }
  landmarkerModel = settings.model;
  return landmarker;
}

const work = $('#workVideo');
const pcv = document.createElement('canvas');
const pctx = pcv.getContext('2d');
let rvfcOk = 'requestVideoFrameCallback' in HTMLVideoElement.prototype, rvfcMiss = 0;

function waitEvent(el, ev, ms = 8000) {
  return new Promise((res, rej) => {
    const done = () => { clearTimeout(tm); el.removeEventListener(ev, done); res(); };
    const tm = setTimeout(() => { el.removeEventListener(ev, done); rej(new Error(ev + ' がきません')); }, ms);
    el.addEventListener(ev, done);
  });
}
async function loadWork(url) {
  if (work.src !== url || work.readyState < 2) {
    work.src = url;
    work.load();
    await waitEvent(work, 'loadeddata', 20000);
  }
}
async function seek(v, t) {
  t = Math.max(0, Math.min(t, (v.duration || t) - 0.001));
  if (Math.abs(v.currentTime - t) < 1e-4 && v.readyState >= 2) return;
  const p = waitEvent(v, 'seeked', 6000);
  v.currentTime = t;
  await p;
  // Safari などで、seeked の直後はまだ前のコマが描かれることがあるので、新しいコマを待つ
  if (rvfcOk && rvfcMiss < 3) {
    const got = await Promise.race([
      new Promise(r => v.requestVideoFrameCallback(() => r(true))),
      new Promise(r => setTimeout(() => r(false), 250)),
    ]);
    if (got) rvfcMiss = 0; else rvfcMiss++;
  }
}

// 人の周りの切り抜き（動画の画素）。null なら画面全体。
let roi = null;
function setCanvasFor(box) {
  // 切り抜くときは 512 画素まで拡大、画面全体のときは 640 画素まで縮小して AI に渡す
  const k = roi ? 512 / Math.max(box.w, box.h) : Math.min(1, 640 / Math.max(box.w, box.h));
  const w = Math.max(64, Math.round(box.w * k)), h = Math.max(64, Math.round(box.h * k));
  if (pcv.width !== w || pcv.height !== h) { pcv.width = w; pcv.height = h; }
}
function fullBox() { return { x: 0, y: 0, w: work.videoWidth, h: work.videoHeight }; }

async function detectAt(tv) {
  await seek(work, tv);
  const b = roi || fullBox();
  setCanvasFor(b);
  drawCrop(pctx, work, b, pcv.width, pcv.height);
  tsCounter += 33;
  const r = landmarker.detectForVideo(pcv, tsCounter);
  const lm = r.landmarks && r.landmarks[0], wl = r.worldLandmarks && r.worldLandmarks[0];
  return {
    tv,
    p: lm ? lm.map(l => [b.x + l.x * b.w, b.y + l.y * b.h, l.visibility ?? 1]) : null,
    w: wl ? wl.map(l => [l.x, l.y, l.z]) : null,
  };
}

// 人がどこに写っているかを、何コマかで探す。小さく写っていれば、その周りを切り抜いて拡大して読む。
async function locatePerson(s, e) {
  roi = null;
  await landmarker.setOptions({ runningMode: 'IMAGE' });
  const VW = work.videoWidth, VH = work.videoHeight;
  const found = [];
  try {
    const N = 10;
    for (let k = 0; k < N; k++) {
      if (cancelFlag) throw new Cancelled();
      await seek(work, s + (e - s) * (k + 0.5) / N);
      const b = fullBox();
      setCanvasFor(b);
      drawCrop(pctx, work, b, pcv.width, pcv.height);
      const r = landmarker.detect(pcv);
      const lm = r.landmarks && r.landmarks[0];
      if (lm) {
        const P = lm.map(l => [l.x * VW, l.y * VH]);
        const top = P[0][1], foot = Math.max(P[27][1], P[28][1]);
        found.push({ cx: (P[23][0] + P[24][0]) / 2, cy: (top + foot) / 2, h: (foot - top) * 1.12 });
      }
      busy(null, 0.05 * (k + 1) / N, '人の位置を探しています…');
    }
  } finally {
    await landmarker.setOptions({ runningMode: 'VIDEO' });
  }
  if (!found.length) return false;
  const med = a => a.sort((x, y) => x - y)[a.length >> 1];
  const cx = med(found.map(f => f.cx)), cy = med(found.map(f => f.cy)), h = med(found.map(f => f.h));
  const side = 2.4 * h;
  if (side < 0.75 * Math.max(VW, VH)) roi = { x: cx - side / 2, y: cy - side / 2, w: side, h: side };
  return true;
}

async function sample(s, e, step, msg, p0, p1) {
  const n = Math.max(1, Math.floor((e - s) / step + 1e-6) + 1);
  const out = [];
  for (let k = 0; k < n; k++) {
    if (cancelFlag) throw new Cancelled();
    out.push(await detectAt(s + k * step));
    if (k % 2 === 0 || k === n - 1) busy(msg, p0 + (p1 - p0) * (k + 1) / n, `${k + 1} / ${n} コマ`);
  }
  return out;
}

async function runAnalysis() {
  cancelFlag = false;
  busy('AI を準備しています…', 0, '初回は約25MBを読み込みます（2回目からは速くなります）');
  let wake = null;
  try { wake = await navigator.wakeLock?.request('screen'); } catch {}
  try {
    await getLandmarker();
    if (cancelFlag) throw new Cancelled();
    busy('動画を読み込んでいます…', 0, '');
    await loadWork(cur.url);
    const VW = work.videoWidth, VH = work.videoHeight;
    if (!VW || !VH) throw new UserError('この動画は読み込めませんでした。');
    const dur = work.duration;
    let s = cur.range.start ?? 0, e = cur.range.end ?? dur;
    if (e - s < 0.5) throw new UserError('解析する範囲が短すぎます。');
    busy('人の位置を探しています…', 0, '');
    await locatePerson(s, e);
    const slow = Number(settings.slow) || 1;
    const fineLen = 3.6 * slow;
    let p0 = 0.05;
    if (e - s > fineLen * 1.4) {
      const step = Math.max(0.1, (e - s) / 300);
      const coarse = await sample(s, e, step, 'スイングを探しています…', 0.05, 0.3);
      const c = findSwingCenter(coarse, slow);
      if (c == null) {
        throw new UserError(coarse.every(f => !f.p)
          ? '体が見つかりませんでした。全身が写るように撮った動画で試してください。'
          : 'スイングが見つかりませんでした。「ここから」「ここまで」でスイングの範囲を決めて、もう一度試してください。');
      }
      s = Math.max(s, c - 2.2 * slow);
      e = Math.min(e, c + 1.4 * slow);
      p0 = 0.3;
    }
    const step = Math.max(1 / Number(settings.rate), slow / 120);
    const frames = await sample(s, e, step, '骨格を読み取っています…', p0, 0.95);
    frames.forEach(f => { f.t = (f.tv - s) / slow; });
    const res = analyzeSwing(frames, { hand: settings.hand, view: settings.view });
    if (!res.ok) throw new UserError(res.error);
    cur.frames = frames;
    cur.slow = slow;
    cur.recId = Date.now();
    cur.created = new Date().toISOString();
    cur.memo = '';
    busy('結果をまとめています…', 0.97, '');
    await applyResult(res);
    show('result');
    showResultFirstFrame();
  } catch (err) {
    if (err instanceof Cancelled) { /* やめた */ }
    else if (err instanceof UserError) alert(err.message);
    else { console.error(err); alert('解析できませんでした：' + (err && err.message || err)); }
  } finally {
    idle();
    try { await wake?.release(); } catch {}
  }
}

// 結果をそろえる（写真を作り、記録に残す）
async function applyResult(res) {
  cur.res = res;
  cur.box = cropBox(res);
  cur.thumbs = await makeThumbs(res, cur.box);
  await saveCurrent();
  await renderResult();
}

// ---------- 人の周りの切り抜き ----------
const KEY_PTS = [0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];
function cropBox(res, aspect = 3 / 4) {
  const VW = work.videoWidth, VH = work.videoHeight;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const { address, finish } = res.phases;
  for (let i = address; i <= finish; i++) {
    for (const j of KEY_PTS) {
      const q = res.pts[i][j];
      x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]);
    }
  }
  const m = 0.22 * Math.max(x1 - x0, y1 - y0);
  x0 -= m; x1 += m; y0 -= m; y1 += m * 0.5;
  let w = x1 - x0, h = y1 - y0;
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  if (w / h > aspect) h = w / aspect; else w = h * aspect;
  // 動画より大きくなりすぎないように
  const f = Math.min(1, VW / w, VH / h);
  if (f < 1 && w * f >= VW * 0.98 && h * f >= VH * 0.98) { w *= f; h *= f; }
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}

// 切り抜いて描く（はみ出たところは黒）
function drawCrop(ctx, src, box, dw, dh) {
  const SW = src.videoWidth, SH = src.videoHeight;
  ctx.fillStyle = '#111';
  ctx.fillRect(0, 0, dw, dh);
  const sx = Math.max(0, box.x), sy = Math.max(0, box.y);
  const ex = Math.min(SW, box.x + box.w), ey = Math.min(SH, box.y + box.h);
  if (ex <= sx || ey <= sy) return;
  const k = dw / box.w;
  ctx.drawImage(src, sx, sy, ex - sx, ey - sy, (sx - box.x) * k, (sy - box.y) * k, (ex - sx) * k, (ey - sy) * k);
}

async function makeThumbs(res, box) {
  const cv = document.createElement('canvas');
  cv.width = 300; cv.height = 400;
  const ctx = cv.getContext('2d');
  const out = {};
  for (const ph of PHASES) {
    const i = res.phases[ph];
    await seek(work, res.tv[i]);
    drawCrop(ctx, work, box, cv.width, cv.height);
    const k = cv.width / box.w;
    drawPose(ctx, res.pts[i], res.hand, k, box.x, box.y, 2);
    out[ph] = cv.toDataURL('image/jpeg', 0.78);
  }
  return out;
}

// ---------- 骨格の描画 ----------
const COL = { lead: '#ff8a3d', trail: '#35b6ff', mid: '#ffffff', back: '#35b6ff', down: '#ff4d4d', follow: 'rgba(255,255,255,.75)', line: '#ffe14d' };
function leadSet(hand) {
  return new Set(hand === 'R' ? [11, 13, 15, 23, 25, 27, 31] : [12, 14, 16, 24, 26, 28, 32]);
}
function drawPose(ctx, pts, hand, k, ox, oy, lw) {
  const L = leadSet(hand);
  const X = q => (q[0] - ox) * k, Y = q => (q[1] - oy) * k;
  ctx.lineCap = 'round';
  ctx.lineWidth = lw * 2;
  for (const [a, b] of CONNECTIONS) {
    const both = L.has(a) && L.has(b), none = !L.has(a) && !L.has(b);
    ctx.strokeStyle = a === 11 && b === 12 || a === 23 && b === 24 ? COL.mid : both ? COL.lead : none ? COL.trail : COL.mid;
    ctx.beginPath(); ctx.moveTo(X(pts[a]), Y(pts[a])); ctx.lineTo(X(pts[b]), Y(pts[b])); ctx.stroke();
  }
  // 首から頭
  const sh = [(pts[11][0] + pts[12][0]) / 2, (pts[11][1] + pts[12][1]) / 2];
  ctx.strokeStyle = COL.mid;
  ctx.beginPath(); ctx.moveTo(X(sh), Y(sh)); ctx.lineTo(X(pts[0]), Y(pts[0])); ctx.stroke();
  ctx.fillStyle = '#fff';
  for (const j of KEY_PTS) {
    ctx.beginPath(); ctx.arc(X(pts[j]), Y(pts[j]), lw * 2.2, 0, Math.PI * 2); ctx.fill();
  }
  // 頭
  ctx.strokeStyle = '#fff'; ctx.lineWidth = lw * 1.5;
  ctx.beginPath(); ctx.arc(X(pts[0]), Y(pts[0]), lw * 7, 0, Math.PI * 2); ctx.stroke();
}

function drawTrail(ctx, res, k, ox, oy, lw) {
  const { address, top, impact, finish } = res.phases;
  const H = res.hands;
  const seg = (a, b, color) => {
    ctx.strokeStyle = color; ctx.lineWidth = lw * 2; ctx.lineJoin = 'round';
    ctx.beginPath();
    for (let i = a; i <= b; i++) {
      const x = (H[i][0] - ox) * k, y = (H[i][1] - oy) * k;
      i === a ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    }
    ctx.stroke();
  };
  seg(address, top, COL.back);
  seg(top, impact, COL.down);
  seg(impact, finish, COL.follow);
  for (const [i, c] of [[address, '#fff'], [top, COL.back], [impact, COL.down], [finish, '#fff']]) {
    ctx.fillStyle = c; ctx.strokeStyle = '#000'; ctx.lineWidth = lw;
    ctx.beginPath(); ctx.arc((H[i][0] - ox) * k, (H[i][1] - oy) * k, lw * 4, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  }
}

// ---------- 結果の画面 ----------
const rv = $('#resVideo'), ov = $('#overlay'), octx = ov.getContext('2d');
const view = { skel: true, trail: true, draw: false, zoom: false, w: 0, h: 0, k: 1, ox: 0, oy: 0, dpr: 1 };
let lines = [], drag = null;

function showResultFirstFrame() {
  const go = async () => {
    try { await seek(rv, cur.res.tv[cur.res.phases.address]); } catch {}
    layoutStage();
    render();
  };
  if (rv.readyState >= 1) go(); else rv.addEventListener('loadeddata', go, { once: true });
}

async function renderResult() {
  const res = cur.res;
  if (rv.src !== cur.url) { rv.src = cur.url; rv.load(); }
  rv.playbackRate = 1;
  paintSeg($('#speedSeg'), '1');
  lines = [];
  view.draw = false;
  $('#tDraw').classList.remove('on'); $('#tClear').hidden = true; $('#stage').classList.remove('drawing');
  // 人が小さく写っているときは最初から拡大
  view.zoom = cur.box.h < (work.videoHeight || 1) * 0.6;
  $('#tZoom').classList.toggle('on', view.zoom);

  // 場面のボタン
  $('#phaseBtns').innerHTML = PHASES.map(ph =>
    `<button data-ph="${ph}">${PHASE_NAMES[ph]}<small>${res.times[ph].toFixed(2)}秒</small></button>`).join('');

  paintSeg($('#fixView'), res.view);
  paintSeg($('#fixHand'), res.hand);
  $('#judgeLine').innerHTML =
    `撮影の向き：<b>${res.view === 'face' ? '正面' : '後方'}</b>（${res.view === res.viewAuto && settings.view === 'auto' ? '自動判定' : '指定'}）　` +
    `利き手：<b>${res.hand === 'R' ? '右打ち' : '左打ち'}</b>（${res.hand === res.handAuto && settings.hand === 'auto' ? '自動判定' : '指定'}）<br>` +
    `長さ（cm）は${res.scaleBasis}をもとにした目安です。`;

  const ub = $('#unreliable');
  ub.hidden = res.reliable;
  if (!res.reliable) {
    ub.innerHTML = `<b>⚠ この結果は信頼性が低いかもしれません</b><ul>${res.reasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul>
      4つの場面の写真が合っているか確かめてください。合っていなければ、人が大きく写るように撮り直すか、「ここから」「ここまで」で範囲を決めて解析し直してください。`;
  }
  renderThumbs($('#thumbs'), cur.thumbs, true);
  const prev = await previousRecord(cur.recId, res.view);
  renderFocus($('#focus'), res.metrics);
  renderMetrics($('#metrics'), res.metrics, prev);
  $('#memo').value = cur.memo || '';
  $('#memoSaved').hidden = true;
}

function renderThumbs(el, thumbs, seekable) {
  el.innerHTML = PHASES.map(ph =>
    `<div class="thumb" data-ph="${ph}"><img src="${thumbs[ph]}" alt="${PHASE_NAMES[ph]}"><span>${PHASE_NAMES[ph]}</span></div>`).join('');
  el.querySelectorAll('.thumb').forEach(d => d.addEventListener('click', () => {
    if (seekable) goPhase(d.dataset.ph);
    else { $('#zoomImg').src = thumbs[d.dataset.ph]; $('#zoom').hidden = false; }
  }));
}
$('#zoom').addEventListener('click', () => { $('#zoom').hidden = true; });

const LEVEL_TXT = { good: '良い', warn: '注意', bad: '要改善', info: '参考' };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function renderFocus(el, metrics) {
  const f = pickFocus(metrics);
  const tempo = metrics.find(m => m.id === 'tempo');
  if (!f) {
    el.className = 'card focus lv-good';
    el.innerHTML = `<div class="f-kicker">今回のまとめ</div><div class="f-title">大きく直すところは見つかりませんでした</div>
      <p class="f-body">この形を保ちましょう。${tempo ? `テンポは ${esc(tempo.text)} でした。` : ''}</p>`;
    return;
  }
  const others = metrics.filter(m => m !== f && (m.level === 'bad' || m.level === 'warn')).length;
  el.className = 'card focus lv-' + f.level;
  el.innerHTML = `<div class="f-kicker">今回いちばん直したいところ</div>
    <div class="f-title">${esc(f.label)}：${esc(f.text)}</div>
    <p class="f-body">${esc(f.advice)}</p>
    ${f.drill ? `<div class="f-drill"><b>練習の例</b>　${esc(f.drill)}</div>` : ''}
    ${others ? `<p class="f-body muted" style="margin:8px 0 0;font-size:14px">ほかに気になるところが ${others} つあります（下の項目を見てください）。</p>` : ''}`;
}

function renderMetrics(el, metrics, prev) {
  const pm = prev ? Object.fromEntries(prev.metrics.map(m => [m.id, m])) : {};
  el.innerHTML = metrics.map(m => {
    const p = pm[m.id];
    return `<div class="metric lv-${m.level}">
      <div class="m-head"><span class="m-label">${esc(m.label)}</span><span class="badge">${LEVEL_TXT[m.level]}</span></div>
      <div class="m-value">${esc(m.text)}</div>
      ${m.sub ? `<div class="m-sub">${esc(m.sub)}</div>` : ''}
      ${p ? `<div class="m-prev">前回（${esc(shortDate(prev.created))}）：${esc(p.text)}</div>` : ''}
      ${m.advice ? `<div class="m-advice">${esc(m.advice)}</div>` : ''}
      ${m.advice && m.drill ? `<div class="m-drill">練習の例：${esc(m.drill)}</div>` : ''}
      ${m.ref ? `<div class="m-ref">${esc(m.ref)}</div>` : ''}
    </div>`;
  }).join('');
}

function shortDate(iso) {
  const d = new Date(iso);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// 向き・利き手を直して計算し直す（骨格の読み取りはやり直さない）
for (const [id, key] of [['#fixView', 'view'], ['#fixHand', 'hand']]) {
  $(id).addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (!b || !cur?.res || cur.res[key] === b.dataset.v) return;
    const opts = { view: cur.res.view, hand: cur.res.hand, [key]: b.dataset.v };
    const res = analyzeSwing(cur.frames, opts);
    if (!res.ok) { alert(res.error); return; }
    busy('計算し直しています…', 0.5, '');
    try {
      await loadWork(cur.url);
      await applyResult(res);
      showResultFirstFrame();
    } finally { idle(); }
  });
}

$('#bMemo').addEventListener('click', async () => {
  cur.memo = $('#memo').value;
  await saveCurrent();
  $('#memoSaved').hidden = false;
});

// ---------- 再生 ----------
function layoutStage() {
  if (!cur?.res || $('#scr-result').hidden) return;
  const VW = rv.videoWidth || work.videoWidth, VH = rv.videoHeight || work.videoHeight;
  if (!VW) return;
  const wrap = $('#stage').parentElement;
  const availW = wrap.clientWidth, maxH = Math.max(240, window.innerHeight * 0.58);
  let w, h;
  if (view.zoom) {
    const b = cur.box;
    h = Math.min(maxH, availW / (b.w / b.h)); w = h * (b.w / b.h);
    if (w > availW) { w = availW; h = w / (b.w / b.h); }
    const f = w / b.w; // 動画の画素 → 画面
    view.k = f;
    view.ox = b.x; view.oy = b.y;
  } else {
    h = Math.min(maxH, availW / (VW / VH)); w = h * (VW / VH);
    view.k = w / VW; view.ox = 0; view.oy = 0;
  }
  view.w = w; view.h = h;
  const st = $('#stage');
  st.style.width = w + 'px'; st.style.height = h + 'px';
  // 動画自体は、拡大のときは大きく置いて切り抜く
  const vw = VW * view.k, vh = VH * view.k;
  Object.assign(rv.style, { inset: 'auto', width: vw + 'px', height: vh + 'px', left: (-view.ox * view.k) + 'px', top: (-view.oy * view.k) + 'px' });
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  ov.width = Math.round(w * dpr); ov.height = Math.round(h * dpr);
  ov.style.width = w + 'px'; ov.style.height = h + 'px';
  view.dpr = dpr;
  render();
}
window.addEventListener('resize', layoutStage);

function frameIndex(tv) {
  const a = cur.res.tv;
  let lo = 0, hi = a.length - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < tv) lo = m + 1; else hi = m; }
  if (lo > 0 && Math.abs(a[lo - 1] - tv) < Math.abs(a[lo] - tv)) lo--;
  return lo;
}

function render() {
  if (!cur?.res || !view.w) return;
  const res = cur.res;
  const tv = rv.currentTime;
  const i = frameIndex(tv);
  const dpr = view.dpr, k = view.k * dpr;
  octx.clearRect(0, 0, ov.width, ov.height);
  const lw = Math.max(1.2, Math.min(3, view.w / 220)) * dpr;
  if (view.trail) drawTrail(octx, res, k, view.ox, view.oy, lw * 0.8);
  // 動画の範囲の外では骨格を出さない
  const inRange = tv >= res.tv[0] - 0.05 && tv <= res.tv[res.tv.length - 1] + 0.05;
  if (view.skel && inRange) drawPose(octx, res.pts[i], res.hand, k, view.ox, view.oy, lw);
  octx.strokeStyle = COL.line; octx.lineWidth = lw * 1.6; octx.lineCap = 'round';
  for (const l of lines.concat(drag ? [drag] : [])) {
    octx.beginPath();
    octx.moveTo((l[0] - view.ox) * k, (l[1] - view.oy) * k);
    octx.lineTo((l[2] - view.ox) * k, (l[3] - view.oy) * k);
    octx.stroke();
  }
  // 操作部
  const t0 = res.tv[0], t1 = res.tv[res.tv.length - 1];
  $('#seek').value = Math.round(1000 * (tv - t0) / (t1 - t0));
  $$('#phaseBtns button').forEach(b => b.classList.toggle('on', res.phases[b.dataset.ph] === i));
  $$('#thumbs .thumb').forEach(b => b.classList.toggle('on', res.phases[b.dataset.ph] === i));
  drawChart(i);
}

let raf = 0;
function loop() {
  const res = cur?.res;
  if (!res) return;
  const t0 = res.tv[0], t1 = res.tv[res.tv.length - 1];
  if (rv.currentTime >= t1 - 0.001) rv.currentTime = t0; // 範囲の中をくり返す
  render();
  if (!rv.paused) raf = requestAnimationFrame(loop);
}
rv.addEventListener('play', () => { $('#bPlay').textContent = '❚❚ 止める'; cancelAnimationFrame(raf); loop(); });
rv.addEventListener('pause', () => { $('#bPlay').textContent = '▶ 再生'; render(); });
rv.addEventListener('seeked', render);
rv.addEventListener('loadedmetadata', layoutStage);

$('#bPlay').addEventListener('click', () => {
  if (rv.paused) {
    const res = cur.res;
    if (rv.currentTime >= res.tv[res.tv.length - 1] - 0.01 || rv.currentTime < res.tv[0]) rv.currentTime = res.tv[0];
    rv.play().catch(e => console.warn(e));
  } else rv.pause();
});
function stepFrame(d) {
  rv.pause();
  const res = cur.res;
  const i = Math.max(0, Math.min(res.tv.length - 1, frameIndex(rv.currentTime) + d));
  rv.currentTime = res.tv[i];
}
$('#bPrev').addEventListener('click', () => stepFrame(-1));
$('#bNext').addEventListener('click', () => stepFrame(1));
$('#seek').addEventListener('input', e => {
  rv.pause();
  const res = cur.res, t0 = res.tv[0], t1 = res.tv[res.tv.length - 1];
  rv.currentTime = t0 + (t1 - t0) * e.target.value / 1000;
});
function goPhase(ph) { rv.pause(); rv.currentTime = cur.res.tv[cur.res.phases[ph]]; }
$('#phaseBtns').addEventListener('click', e => { const b = e.target.closest('button'); if (b) goPhase(b.dataset.ph); });
$('#speedSeg').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  rv.playbackRate = Number(b.dataset.v);
  paintSeg($('#speedSeg'), b.dataset.v);
});
$('#tSkel').addEventListener('click', e => { view.skel = !view.skel; e.currentTarget.classList.toggle('on', view.skel); render(); });
$('#tTrail').addEventListener('click', e => { view.trail = !view.trail; e.currentTarget.classList.toggle('on', view.trail); render(); });
$('#tZoom').addEventListener('click', e => { view.zoom = !view.zoom; e.currentTarget.classList.toggle('on', view.zoom); layoutStage(); });
$('#tDraw').addEventListener('click', e => {
  view.draw = !view.draw;
  e.currentTarget.classList.toggle('on', view.draw);
  $('#stage').classList.toggle('drawing', view.draw);
  $('#tClear').hidden = !view.draw && !lines.length;
  if (view.draw) rv.pause();
});
$('#tClear').addEventListener('click', () => { lines = []; $('#tClear').hidden = !view.draw; render(); });

// 線を引く（動画の画素で覚えるので、拡大しても位置がずれない）
function toVideoPx(e) {
  const r = ov.getBoundingClientRect();
  return [view.ox + (e.clientX - r.left) / view.k, view.oy + (e.clientY - r.top) / view.k];
}
ov.addEventListener('pointerdown', e => {
  if (!view.draw) { if (!rv.paused) rv.pause(); else $('#bPlay').click(); return; }
  ov.setPointerCapture(e.pointerId);
  const p = toVideoPx(e);
  drag = [p[0], p[1], p[0], p[1]];
});
ov.addEventListener('pointermove', e => {
  if (!drag) return;
  const p = toVideoPx(e);
  drag[2] = p[0]; drag[3] = p[1];
  render();
});
ov.addEventListener('pointerup', () => {
  if (!drag) return;
  if (Math.hypot(drag[2] - drag[0], drag[3] - drag[1]) * view.k > 8) lines.push(drag);
  drag = null;
  $('#tClear').hidden = false;
  render();
});

// ---------- グラフ ----------
const chart = $('#chart');
function drawChart(cursor) {
  const res = cur.res;
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  const W = chart.clientWidth, H = chart.clientHeight;
  if (!W) return;
  if (chart.width !== Math.round(W * dpr)) { chart.width = Math.round(W * dpr); chart.height = Math.round(H * dpr); }
  const c = chart.getContext('2d');
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, W, H);
  const padL = 6, padR = 6, padT = 22, padB = 8;
  const t = res.t, n = t.length;
  const X = tt => padL + (tt - t[0]) / (t[n - 1] - t[0]) * (W - padL - padR);
  const hy = res.series.hy, sp = res.series.speed;
  const hmin = Math.min(...hy), hmax = Math.max(...hy), smax = Math.max(...sp) || 1;
  const Yh = v => padT + (1 - (v - hmin) / (hmax - hmin || 1)) * (H - padT - padB);
  const Ys = v => padT + (1 - v / smax) * (H - padT - padB);
  c.strokeStyle = '#eef1ef'; c.lineWidth = 1;
  for (let g = 0; g <= 4; g++) { const y = padT + g * (H - padT - padB) / 4; c.beginPath(); c.moveTo(padL, y); c.lineTo(W - padR, y); c.stroke(); }
  const line = (arr, Y, col, w) => {
    c.strokeStyle = col; c.lineWidth = w; c.beginPath();
    arr.forEach((v, i) => (i ? c.lineTo(X(t[i]), Y(v)) : c.moveTo(X(t[i]), Y(v))));
    c.stroke();
  };
  line(sp, Ys, '#d9822b', 1.6);
  line(hy, Yh, '#1d6b45', 2.4);
  c.font = '11px sans-serif'; c.textAlign = 'center';
  for (const ph of PHASES) {
    const x = X(t[res.phases[ph]]);
    c.strokeStyle = '#9aa8a0'; c.setLineDash([3, 3]); c.lineWidth = 1;
    c.beginPath(); c.moveTo(x, padT - 4); c.lineTo(x, H - padB); c.stroke(); c.setLineDash([]);
    c.fillStyle = '#4b5a51';
    c.fillText(PHASE_NAMES[ph].slice(0, 3), Math.min(W - 18, Math.max(18, x)), 12);
  }
  if (cursor != null) {
    const x = X(t[cursor]);
    c.strokeStyle = '#c62f2f'; c.lineWidth = 2;
    c.beginPath(); c.moveTo(x, padT - 6); c.lineTo(x, H - padB); c.stroke();
  }
}
chart.addEventListener('pointerdown', e => {
  const res = cur?.res; if (!res) return;
  const r = chart.getBoundingClientRect();
  const f = Math.max(0, Math.min(1, (e.clientX - r.left - 6) / (r.width - 12)));
  const tt = res.t[0] + f * (res.t[res.t.length - 1] - res.t[0]);
  let best = 0;
  res.t.forEach((v, i) => { if (Math.abs(v - tt) < Math.abs(res.t[best] - tt)) best = i; });
  rv.pause();
  rv.currentTime = res.tv[best];
});

// ---------- 記録（スマホの中に保存） ----------
const DB = (() => {
  let opening = null;
  const open = () => opening || (opening = new Promise((res, rej) => {
    const r = indexedDB.open('golf-swing', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('records', { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((res, rej) => {
      const tx = db.transaction('records', mode);
      const req = fn(tx.objectStore('records'));
      tx.oncomplete = () => res(req && req.result);
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error);
    });
  };
  return {
    put: r => run('readwrite', s => s.put(r)),
    del: id => run('readwrite', s => s.delete(id)),
    all: () => run('readonly', s => s.getAll()),
    get: id => run('readonly', s => s.get(id)),
  };
})();
try { navigator.storage?.persist?.(); } catch {}

const keepMetric = m => ({ id: m.id, label: m.label, value: m.value, unit: m.unit, text: m.text, sub: m.sub, level: m.level, advice: m.advice, drill: m.drill, ref: m.ref });
async function saveCurrent() {
  const r = cur.res;
  const rec = {
    id: cur.recId, created: cur.created, name: cur.name || '', memo: cur.memo || '',
    view: r.view, hand: r.hand, tempo: r.tempo, backswing: r.backswing, downswing: r.downswing,
    scaleBasis: r.scaleBasis, reliable: r.reliable, reasons: r.reasons, metrics: r.metrics.map(keepMetric), thumbs: cur.thumbs, version: APP_VERSION,
  };
  try { await DB.put(rec); }
  catch (e) { console.warn(e); alert('記録を保存できませんでした（スマホの空き容量を確かめてください）。'); }
}
async function previousRecord(id, viewName) {
  try {
    const all = await DB.all();
    return all.filter(r => r.id < id && r.view === viewName).sort((a, b) => b.id - a.id)[0] || null;
  } catch { return null; }
}

async function renderHistory() {
  let all = [];
  try { all = await DB.all(); } catch (e) { console.warn(e); }
  all.sort((a, b) => b.id - a.id);
  const el = $('#histList');
  if (!all.length) {
    el.innerHTML = '<div class="empty">まだ記録がありません。<br>動画を解析すると、ここに残ります。</div>';
    $('#trendCard').hidden = true;
    return;
  }
  el.innerHTML = all.map(r => {
    const dots = r.metrics.filter(m => m.level !== 'info')
      .map(m => `<span class="dot lv-${m.level}">${esc(m.label.replace(/（.*?）/g, ''))}</span>`).join('');
    return `<button class="hist-item" data-id="${r.id}">
      <img src="${r.thumbs?.top || ''}" alt="">
      <div class="hist-main">
        <div class="hist-date">${esc(shortDate(r.created))}　${r.view === 'face' ? '正面' : '後方'}・${r.hand === 'R' ? '右打ち' : '左打ち'}</div>
        <div class="hist-sub">テンポ ${r.tempo.toFixed(1)} : 1${r.memo ? '　' + esc(r.memo.slice(0, 24)) : ''}</div>
        <div class="hist-dots">${dots}</div>
      </div></button>`;
  }).join('');
  el.querySelectorAll('.hist-item').forEach(b => b.addEventListener('click', () => openRecord(Number(b.dataset.id))));
  const pts = all.slice(0, 30).reverse();
  $('#trendCard').hidden = pts.length < 2;
  if (pts.length >= 2) requestAnimationFrame(() => drawTrend(pts));
}

function drawTrend(recs) {
  const cv = $('#trend');
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  const W = cv.clientWidth, H = cv.clientHeight;
  cv.width = W * dpr; cv.height = H * dpr;
  const c = cv.getContext('2d');
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  const lo = 1.5, hi = 4.5, pad = 26;
  const X = i => pad + i * (W - pad - 10) / (recs.length - 1);
  const Y = v => 10 + (1 - (Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo)) * (H - 30);
  c.fillStyle = '#e6f4ec';
  c.fillRect(pad, Y(3.5), W - pad - 10, Y(2.5) - Y(3.5));
  c.font = '11px sans-serif'; c.fillStyle = '#66736b'; c.textAlign = 'right';
  for (const v of [2, 3, 4]) c.fillText(v + ':1', pad - 4, Y(v) + 4);
  c.strokeStyle = '#1d6b45'; c.lineWidth = 2; c.beginPath();
  recs.forEach((r, i) => (i ? c.lineTo(X(i), Y(r.tempo)) : c.moveTo(X(i), Y(r.tempo))));
  c.stroke();
  c.fillStyle = '#1d6b45';
  recs.forEach((r, i) => { c.beginPath(); c.arc(X(i), Y(r.tempo), 3.5, 0, Math.PI * 2); c.fill(); });
  c.textAlign = 'center'; c.fillStyle = '#66736b';
  c.fillText('緑の帯＝目安（2.5〜3.5）', W / 2 + pad / 2, H - 4);
}

let openRec = null;
async function openRecord(id) {
  const r = await DB.get(id);
  if (!r) return;
  openRec = r;
  $('#recHead').innerHTML = `<b>${esc(shortDate(r.created))}</b>　${r.view === 'face' ? '正面' : '後方'}・${r.hand === 'R' ? '右打ち' : '左打ち'}　${esc(r.name)}`;
  renderThumbs($('#recThumbs'), r.thumbs, false);
  const ub = $('#recUnreliable');
  ub.hidden = r.reliable !== false;
  if (r.reliable === false) ub.innerHTML = `<b>⚠ 信頼性が低いかもしれない結果です</b><ul>${(r.reasons || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul>`;
  renderFocus($('#recFocus'), r.metrics);
  renderMetrics($('#recMetrics'), r.metrics, await previousRecord(r.id, r.view));
  $('#recMemoCard').hidden = !r.memo;
  $('#recMemo').textContent = r.memo || '';
  show('record');
}
$('#bRecBack').addEventListener('click', () => { renderHistory(); show('history'); });
$('#bRecDelete').addEventListener('click', async () => {
  if (!openRec || !confirm('この記録を消します。よろしいですか？')) return;
  await DB.del(openRec.id);
  openRec = null;
  renderHistory();
  show('history');
});

// ---------- アプリとして入れたときの準備 ----------
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(e => console.warn(e));
}

// テスト用
window.__golf = { get cur() { return cur; }, get roi() { return roi; }, settings, openVideo, DB };
