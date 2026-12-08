// ゴルフスイング解析：骨格の点の並びから、区切り（アドレス・トップ・インパクト・フィニッシュ）と各項目を求める。
// 画面や AI には触らない純粋な計算だけ（node のテストからも読み込む）。
//
// frames: [{ t: 実時間の秒, tv: 動画上の秒, p: [[x,y,vis]×33]（動画の画素）| null, w: [[x,y,z]×33]（m）| null }]

export const LM = {
  NOSE: 0, LS: 11, RS: 12, LE: 13, RE: 14, LW: 15, RW: 16,
  LH: 23, RH: 24, LK: 25, RK: 26, LA: 27, RA: 28,
};

// 骨格の線（描画用）
export const CONNECTIONS = [
  [11, 12], [11, 23], [12, 24], [23, 24],
  [11, 13], [13, 15], [12, 14], [14, 16],
  [23, 25], [25, 27], [24, 26], [26, 28],
  [27, 31], [28, 32],
];

export const PHASES = ['address', 'top', 'impact', 'finish'];
export const PHASE_NAMES = { address: 'アドレス', top: 'トップ', impact: 'インパクト', finish: 'フィニッシュ' };

// ---------- 小さな道具 ----------
const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, ((a[2] ?? 0) + (b[2] ?? 0)) / 2];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], (a[2] ?? 0) - (b[2] ?? 0)];
const len2 = v => Math.hypot(v[0], v[1]);
const len3 = v => Math.hypot(v[0], v[1], v[2] ?? 0);
const deg = r => r * 180 / Math.PI;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

function median(arr) {
  const a = arr.filter(Number.isFinite).sort((x, y) => x - y);
  if (!a.length) return NaN;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

function argmax(a, lo = 0, hi = a.length - 1) {
  let k = -1, best = -Infinity;
  for (let i = Math.max(0, lo); i <= Math.min(a.length - 1, hi); i++) if (a[i] > best) { best = a[i]; k = i; }
  return k;
}
function argmin(a, lo = 0, hi = a.length - 1) {
  let k = -1, best = Infinity;
  for (let i = Math.max(0, lo); i <= Math.min(a.length - 1, hi); i++) if (a[i] < best) { best = a[i]; k = i; }
  return k;
}

// 角度 a-b-c（b が頂点）。3次元。
function jointAngle(a, b, c) {
  const u = sub(a, b), v = sub(c, b);
  const d = u[0] * v[0] + u[1] * v[1] + (u[2] ?? 0) * (v[2] ?? 0);
  const n = len3(u) * len3(v);
  return n > 0 ? deg(Math.acos(clamp(d / n, -1, 1))) : NaN;
}

function wrap180(a) { return ((a + 540) % 360) - 180; }

// 見えなかったコマを前後のコマから直線で埋める。半分以上見えなければ null。
export function interpolate(list) {
  const n = list.length;
  const ok = list.map(x => !!x);
  const cnt = ok.filter(Boolean).length;
  if (cnt === 0 || cnt < n * 0.5) return null;
  const out = new Array(n);
  let prev = -1;
  for (let i = 0; i < n; i++) {
    if (ok[i]) { out[i] = list[i].map(q => q.slice()); prev = i; continue; }
    let next = i + 1;
    while (next < n && !ok[next]) next++;
    if (prev < 0) out[i] = list[next].map(q => q.slice());
    else if (next >= n) out[i] = list[prev].map(q => q.slice());
    else {
      const r = (i - prev) / (next - prev);
      out[i] = list[prev].map((q, j) => q.map((v, k) => v + (list[next][j][k] - v) * r));
    }
  }
  return out;
}

// 中心の移動平均（端は窓を縮める）
export function smooth(P, win) {
  if (win <= 1) return P;
  const n = P.length, h = win >> 1;
  return P.map((_, i) => {
    const lo = Math.max(0, i - h), hi = Math.min(n - 1, i + h), c = hi - lo + 1;
    return P[i].map((q, j) => q.map((_, k) => {
      let s = 0;
      for (let t = lo; t <= hi; t++) s += P[t][j][k];
      return s / c;
    }));
  });
}

// 時間での微分（中央差分）
function deriv(a, t) {
  const n = a.length;
  return a.map((_, i) => {
    const i0 = Math.max(0, i - 1), i1 = Math.min(n - 1, i + 1);
    const dt = t[i1] - t[i0];
    return dt > 0 ? (a[i1] - a[i0]) / dt : 0;
  });
}

function idxAtTime(t, time) {
  for (let i = 0; i < t.length; i++) if (t[i] >= time) return i;
  return t.length - 1;
}

const hands = p => mid(p[LM.LW], p[LM.RW]);
const shoulders = p => mid(p[LM.LS], p[LM.RS]);
const hips = p => mid(p[LM.LH], p[LM.RH]);

// 手元の上下の速さ（体の大きさで割った値）。下向きが＋。
function handSeries(P, t) {
  const S = median(P.map(p => len2(sub(shoulders(p), hips(p)))));
  const H = P.map(hands);
  const hy = H.map(h => h[1] / S), hx = H.map(h => h[0] / S);
  const vy = deriv(hy, t), vx = deriv(hx, t);
  const speed = vy.map((v, i) => Math.hypot(v, vx[i]));
  return { S, H, hy, hx, vy, vx, speed };
}

// 粗く読んだコマから、ダウンスイング（手元がいちばん速く下りる所）の動画上の時刻を返す。見つからなければ null。
export function findSwingCenter(frames, slow = 1) {
  if (frames.length < 5) return null;
  const P = interpolate(frames.map(f => f.p));
  if (!P) return null;
  const t = frames.map(f => f.tv / slow);
  const { vy } = handSeries(smooth(P, 3), t);
  const m = argmax(vy, 1, vy.length - 2);
  if (m < 0 || vy[m] < 1.5) return null;
  return frames[m].tv;
}

// ---------- 本体 ----------
export function analyzeSwing(frames, opts = {}) {
  const n = frames.length;
  if (n < 12) return { ok: false, error: '解析できるコマが少なすぎます。もう少し長い動画にしてください。' };

  const t = frames.map(f => f.t);
  const dts = [];
  for (let i = 1; i < n; i++) dts.push(t[i] - t[i - 1]);
  const fps = 1 / median(dts);

  const Praw = interpolate(frames.map(f => f.p));
  if (!Praw) return { ok: false, error: '体が見つかりませんでした。全身が写るように撮った動画で試してください。' };
  const Wraw = interpolate(frames.map(f => f.w));

  let win = Math.max(3, Math.round(0.07 * fps));
  if (win % 2 === 0) win++;
  const P = smooth(Praw, win);
  const W = Wraw ? smooth(Wraw, win) : null;

  const { S, H, hy, vy, speed } = handSeries(P, t);
  if (!(S > 0)) return { ok: false, error: '体の大きさが測れませんでした。' };

  // 1) ダウンスイング：手元が速く下りるコマ。速い順に調べ、トップから十分に下りているものを選ぶ
  //    （手のぶれや、スイングの途中で切れた動画を、スイングと取り違えないため）
  const topOf = m => {
    // 2) トップ（切り返し）：ダウンスイングからさかのぼって、手元が下りに転じたコマ。
    //    手元がトップで少し止まる人もいるので、「いちばん高いコマ」ではなく「下り始めたコマ」にする。
    const topLo = idxAtTime(t, t[m] - 2.5);
    const highest = argmin(hy, topLo, m);
    let top = m;
    while (top > topLo && vy[top - 1] > 0) top--;
    let yLow0 = -Infinity;
    for (let i = topLo; i <= m; i++) yLow0 = Math.max(yLow0, hy[i]);
    // 下りに転じた所がいちばん高い所よりずっと低ければ（途中のゆれ）、いちばん高い所を使う
    if (hy[top] - hy[highest] > 0.15 * (yLow0 - hy[highest])) top = highest;
    return top;
  };
  const cands = [];
  for (let i = 1; i < n - 1; i++) if (vy[i] >= 2 && vy[i] >= vy[i - 1] && vy[i] >= vy[i + 1]) cands.push(i);
  cands.sort((x, y) => vy[y] - vy[x]);
  let m = -1, top = -1;
  for (const c of cands.slice(0, 12)) {
    const tp = topOf(c);
    // 下りた量：トップから下（ダウンスイング）まで胴の長さの 0.7 倍以上、しかも 0.6 秒以内
    let yBottom = -Infinity, iBottom = c;
    for (let i = c; i <= idxAtTime(t, t[c] + 0.3); i++) if (hy[i] > yBottom) { yBottom = hy[i]; iBottom = i; }
    // 上がった量：トップの前 3 秒の間に、手元が低い所から上がってきている（バックスイングがある）
    let yBefore = -Infinity;
    for (let i = idxAtTime(t, t[tp] - 3.0); i < tp; i++) yBefore = Math.max(yBefore, hy[i]);
    if (yBottom - hy[tp] >= 0.7 && yBefore - hy[tp] >= 0.7 && t[iBottom] - t[tp] <= 0.6) { m = c; top = tp; break; }
  }
  // トップは、手元がはっきり下り始めたコマ（下りの速さが最大の 1 割を超えた所）に合わせる。
  // 手元はクラブより先に下り始め、クラブは少し遅れて切り返すため、手元が止まった所よりこちらがクラブのトップに近い。
  if (m >= 0) {
    while (top < m && vy[top] < 0.1 * vy[m]) top++;
  }
  if (m < 0) {
    return { ok: false, error: 'スイングが見つかりませんでした。1回のスイング全体（アドレス〜フィニッシュ）が入った動画にしてください。スロー動画のときは、ホームの「スロー動画」の設定も確かめてください。' };
  }

  // 3) アドレス：トップより前で、手元が低く止まっている最後のコマ（＝テークバックの始まり）
  const peak = Math.max(...speed.slice(top, Math.min(n, m + 3)));
  const still = clamp(0.06 * peak, 0.4, 1.5);
  const lo = idxAtTime(t, t[top] - 3.0);
  let yLow = -Infinity;
  for (let i = lo; i <= top; i++) yLow = Math.max(yLow, hy[i]);
  const yThr = hy[top] + 0.7 * (yLow - hy[top]);
  let address = -1;
  for (let i = top - 1; i >= lo; i--) {
    if (speed[i] < still && hy[i] >= yThr) { address = i; break; }
  }
  const addressFound = address >= 0;
  if (!addressFound) address = argmax(hy, lo, top);
  if (address >= top) address = Math.max(0, top - 1);

  // 4) インパクト：ダウンスイングのあと、手元がアドレスの位置にいちばん近づくコマ
  const a = H[address];
  let impact = -1, bestD = Infinity;
  for (let i = Math.max(top + 1, idxAtTime(t, t[m] - 0.08)); i <= idxAtTime(t, t[m] + 0.3); i++) {
    const d = len2(sub(H[i], a));
    if (d < bestD) { bestD = d; impact = i; }
  }
  if (impact < 0) impact = Math.min(n - 1, m + 1);

  // 5) フィニッシュ：インパクトのあと 2 秒以内で手元がいちばん高くなったところに着いたコマ
  const fHi = idxAtTime(t, t[impact] + 2.0);
  let yMin = Infinity;
  for (let i = impact; i <= fHi; i++) yMin = Math.min(yMin, hy[i]);
  let finish = fHi;
  for (let i = impact + 1; i <= fHi; i++) if (hy[i] <= yMin + 0.08) { finish = i; break; }

  const ph = { address, top, impact, finish };

  // ---------- 撮影の向き・利き手 ----------
  const around = (i, f) => median([-2, -1, 0, 1, 2].map(d => f(P[clamp(i + d, 0, n - 1)])));
  const shW = around(address, p => Math.abs(p[LM.LS][0] - p[LM.RS][0]));
  const torsoA = around(address, p => len2(sub(shoulders(p), hips(p))));
  const ratio = shW / torsoA;
  let viewAuto = ratio > 0.5 ? 'face' : 'dtl';
  if (W && ratio > 0.3 && ratio < 0.65) {
    const v = sub(W[address][LM.LS], W[address][LM.RS]);
    viewAuto = Math.abs(v[0]) >= Math.abs(v[2]) ? 'face' : 'dtl';
  }
  const view = opts.view === 'face' || opts.view === 'dtl' ? opts.view : viewAuto;

  let handAuto;
  if (view === 'face') {
    // 正面：右打ちならバックスイングで手元が画面の左へ動く
    handAuto = H[top][0] - H[address][0] < 0 ? 'R' : 'L';
  } else {
    // 後方：右打ちなら画面の右（ボールのほう）を向いている
    const face = around(address, p => p[LM.NOSE][0] - hips(p)[0]);
    handAuto = face > 0 ? 'R' : 'L';
  }
  const hand = opts.hand === 'R' || opts.hand === 'L' ? opts.hand : handAuto;
  const R = hand === 'R';
  const dir = R ? 1 : -1; // 正面：目標の向き／後方：ボールの向き（画面の x）
  const lead = R ? { s: LM.LS, e: LM.LE, w: LM.LW } : { s: LM.RS, e: LM.RE, w: LM.RW };
  const names = {
    leadArm: R ? '左腕' : '右腕',
    trailFoot: R ? '右足' : '左足',
    leadFoot: R ? '左足' : '右足',
  };

  // ---------- 長さの目安（cm）----------
  // 画面の画素を cm に直す。AI の推定した体の寸法（m）を使うため、おおよその値。
  let cmPerPx, scaleBasis;
  if (W) {
    if (view === 'face') {
      const wsh = median(W.map(w => len3(sub(w[LM.LS], w[LM.RS]))));
      cmPerPx = wsh * 100 / shW;
      scaleBasis = '肩幅';
    } else {
      const wt = median(W.map(w => len3(sub(shoulders(w), hips(w)))));
      cmPerPx = wt * 100 / torsoA;
      scaleBasis = '胴の長さ';
    }
  }
  if (!Number.isFinite(cmPerPx) || cmPerPx <= 0) {
    cmPerPx = (view === 'face' ? 38 / shW : 50 / torsoA);
    scaleBasis = '標準的な体格';
  }
  const cm = px => px * cmPerPx;

  // ---------- 各項目 ----------
  const metrics = [];
  const add = m => metrics.push(m);
  const nose = i => P[i][LM.NOSE];
  const hip = i => hips(P[i]);

  // テンポ
  const bs = t[top] - t[address], ds = t[impact] - t[top];
  const tempo = bs / ds;
  {
    let level = 'good', advice = '';
    if (!(tempo >= 2.5 && tempo <= 3.5)) {
      level = tempo >= 2.0 && tempo <= 4.5 ? 'warn' : 'bad';
      advice = tempo < 2.5
        ? 'バックスイングが速め、または切り返しを急いでいる可能性があります。'
        : 'ダウンスイングがゆっくりめ、またはトップで止まりすぎている可能性があります。';
    }
    add({
      id: 'tempo', label: 'テンポ（上げる時間：下ろす時間）', value: tempo, unit: '',
      text: `${tempo.toFixed(1)} : 1`,
      sub: `バックスイング ${bs.toFixed(2)}秒 ／ ダウンスイング ${ds.toFixed(2)}秒`,
      level, advice,
      drill: tempo < 2.5
        ? '「イチ・ニ・サン」で上げて「シ」で打つ数え方で素振り。トップで一瞬止まる意識を。'
        : tempo > 3.5 ? 'トップから一気に振り抜く素振り。切り返しで止まらず、下半身から動き出す。' : '',
      ref: '目安は 3:1 前後（プロのテンポとしてよく言われる比率）。1秒30コマの動画では±0.3ほどずれることがあります。',
    });
  }

  // 頭の動き
  const dHead = i => sub(nose(i), nose(address));
  if (view === 'face') {
    const latTop = cm(dHead(top)[0]) * dir, latImp = cm(dHead(impact)[0]) * dir;
    const worst = Math.max(Math.abs(latTop), Math.abs(latImp));
    const lr = v => (Math.abs(v) < 0.5 ? '動きなし' : v > 0 ? `目標側へ ${v.toFixed(0)}cm` : `後ろ側へ ${(-v).toFixed(0)}cm`);
    add({
      id: 'headLat', label: '頭の左右の動き', value: latImp, unit: 'cm',
      text: lr(latImp), sub: `トップ：${lr(latTop)} ／ インパクト：${lr(latImp)}（アドレスから）`,
      level: worst <= 5 ? 'good' : worst <= 10 ? 'warn' : 'bad',
      advice: worst > 5 ? '頭が左右に動いています。ミート率が下がる原因になりやすい動きです。' : '',
      drill: 'アドレスで頭の横に目印（棒・影など）を決め、頭が目印から離れないように素振り。',
      ref: '目安：アドレスから 5cm 以内。',
    });
  }
  {
    const upImp = -cm(dHead(impact)[1]);
    add({
      id: 'headUp', label: '頭の上下（インパクト）', value: upImp, unit: 'cm',
      text: Math.abs(upImp) < 0.5 ? '動きなし' : upImp > 0 ? `${upImp.toFixed(0)}cm 上がった` : `${(-upImp).toFixed(0)}cm 下がった`,
      sub: 'アドレスの頭の高さと比べて',
      level: Math.abs(upImp) <= 4 ? 'good' : Math.abs(upImp) <= 8 ? 'warn' : 'bad',
      advice: upImp > 4 ? '体が起き上がっています（トップやダフリの原因になりやすい動き）。'
        : upImp < -4 ? '体が沈み込んでいます（ダフリの原因になりやすい動き）。' : '',
      drill: upImp > 4 ? 'お尻を壁につけてアドレスし、インパクトまでお尻が壁から離れないように素振り。'
        : upImp < -4 ? '膝の高さを変えない意識で。ハーフスイングで頭の高さを確かめる。' : '',
      ref: '目安：上下 4cm 以内。',
    });
  }
  if (view === 'dtl') {
    const fwd = cm(dHead(impact)[0]) * dir;
    add({
      id: 'headFwd', label: '頭の前後（インパクト）', value: fwd, unit: 'cm',
      text: Math.abs(fwd) < 0.5 ? '動きなし' : fwd > 0 ? `ボール側へ ${fwd.toFixed(0)}cm` : `体の後ろ側へ ${(-fwd).toFixed(0)}cm`,
      sub: 'アドレスの頭の位置と比べて',
      level: Math.abs(fwd) <= 5 ? 'good' : Math.abs(fwd) <= 10 ? 'warn' : 'bad',
      advice: fwd > 5 ? '頭がボール側へ近づいています。前傾が崩れている可能性があります。'
        : fwd < -5 ? '頭が後ろへ下がっています。体が起き上がっている可能性があります。' : '',
      drill: '前傾の角度を保ったままのハーフスイングで、頭の位置を確かめる。',
      ref: '目安：前後 5cm 以内。',
    });
  }

  // 正面：腰の左右（スウェー・体重移動）
  if (view === 'face') {
    const sway = cm(sub(hip(top), hip(address))[0]) * -dir;
    add({
      id: 'sway', label: '腰の横ずれ（トップ）', value: sway, unit: 'cm',
      text: Math.abs(sway) < 0.5 ? 'ずれなし' : sway > 0 ? `後ろ側へ ${sway.toFixed(0)}cm` : `目標側へ ${(-sway).toFixed(0)}cm`,
      sub: 'アドレスからトップまでの腰の中心の動き',
      level: sway > 12 || sway < -8 ? 'bad' : sway > 6 || sway < -4 ? 'warn' : 'good',
      advice: sway > 6 ? `腰が${names.trailFoot}の外側へ流れています（スウェー）。`
        : sway < -4 ? 'トップで腰が目標側へ動いています（体重が逆に乗る「リバースピボット」の可能性）。' : '',
      drill: sway > 6 ? `${names.trailFoot}の膝を少し内側に向けたまま上げる。${names.trailFoot}の内側で体重を受ける。`
        : sway < -4 ? `バックスイングで${names.trailFoot}側へ体重を乗せる意識の素振り。` : '',
      ref: '目安：後ろ側へ 6cm 以内。',
    });
    const slide = cm(sub(hip(impact), hip(address))[0]) * dir;
    add({
      id: 'shift', label: '体重移動（インパクトの腰の位置）', value: slide, unit: 'cm',
      text: Math.abs(slide) < 0.5 ? 'アドレスと同じ' : slide > 0 ? `目標側へ ${slide.toFixed(0)}cm` : `後ろ側へ ${(-slide).toFixed(0)}cm`,
      sub: 'アドレスと比べたインパクトの腰の中心',
      level: slide >= 2 ? 'good' : slide >= -3 ? 'warn' : 'bad',
      advice: slide < 2 ? `インパクトで腰が目標側へ移っていません。${names.trailFoot}に体重が残っている可能性があります。` : '',
      drill: `「ステップ打ち」：${names.leadFoot}を上げてから踏み込みと同時に振り下ろす素振り。`,
      ref: '目安：アドレスより目標側（腰が少し先に出る）。',
    });
  }

  // 後方：前傾角・お尻の前への出
  if (view === 'dtl') {
    const bend = i => {
      const v = sub(shoulders(P[i]), hip(i));
      return deg(Math.atan2(v[0] * dir, -v[1]));
    };
    const b0 = bend(address), bT = bend(top), bI = bend(impact);
    const lost = b0 - bI;
    add({
      id: 'spine', label: '前傾角の維持', value: lost, unit: '°',
      text: Math.abs(lost) < 1 ? '保てている' : lost > 0 ? `${lost.toFixed(0)}° 起き上がった` : `${(-lost).toFixed(0)}° 深くなった`,
      sub: `アドレス ${b0.toFixed(0)}° → トップ ${bT.toFixed(0)}° → インパクト ${bI.toFixed(0)}°`,
      level: Math.abs(lost) <= 5 ? 'good' : Math.abs(lost) <= 10 ? 'warn' : 'bad',
      advice: lost > 5 ? 'インパクトで上体が起き上がっています。' : lost < -5 ? 'インパクトで前傾が深くなっています。' : '',
      drill: '胸の前でクラブを抱えて前傾し、角度を変えずに体を回す練習。',
      ref: '目安：アドレスとの差 5° 以内。',
    });
    const ee = cm(sub(hip(impact), hip(address))[0]) * dir;
    add({
      id: 'earlyExt', label: 'お尻の位置（インパクト）', value: ee, unit: 'cm',
      text: Math.abs(ee) < 0.5 ? 'アドレスと同じ' : ee > 0 ? `ボール側へ ${ee.toFixed(0)}cm 出た` : `後ろへ ${(-ee).toFixed(0)}cm 下がった`,
      sub: 'アドレスと比べた腰の中心',
      level: ee <= 4 ? 'good' : ee <= 8 ? 'warn' : 'bad',
      advice: ee > 4 ? '腰がボール側へ出ています（アーリーエクステンション）。手元の通り道が窮屈になります。' : '',
      drill: 'お尻のすぐ後ろに椅子やゴルフバッグを置いてアドレスし、インパクトまでお尻が離れないように振る。',
      ref: '目安：ボール側へ 4cm 以内。',
    });
  }

  // リード腕の伸び（トップ）
  // 後方からは、トップの腕がほぼ画面と平行になるので画面上の角度で判定する。
  // 正面からは腕が奥へ向いて縮んで見え、AI の奥行きの推定も外れやすいので参考にとどめる。
  {
    const dtl = view === 'dtl';
    const src = dtl ? P : (W || P);
    const ang = jointAngle(src[top][lead.s], src[top][lead.e], src[top][lead.w]);
    const level = !dtl ? 'info' : ang >= 160 ? 'good' : ang >= 140 ? 'warn' : 'bad';
    add({
      id: 'leadArm', label: `${names.leadArm}の伸び（トップ）`, value: ang, unit: '°',
      text: `${ang.toFixed(0)}°`, sub: 'ひじの角度（180°でまっすぐ）',
      level,
      advice: dtl && ang < 160 ? `トップで${names.leadArm}が曲がっています。スイングが小さくなり、打点がばらつきやすくなります。` : '',
      drill: `トップを少し小さくしてでも${names.leadArm}を伸ばす。両わきにタオルを挟んだハーフスイング。`,
      ref: dtl ? '目安：160° 以上。'
        : '正面からはトップで腕が奥へ向くため、ひじの角度は正確に測れません（参考値）。後方から撮った動画で判定します。',
    });
  }

  // 肩と腰の回転（トップ）— 奥行きは AI の推定
  if (W) {
    const yaw = (w, a, b) => { const v = sub(w[a], w[b]); return deg(Math.atan2(v[2], v[0])); };
    const sh = Math.abs(wrap180(yaw(W[top], LM.LS, LM.RS) - yaw(W[address], LM.LS, LM.RS)));
    const hp = Math.abs(wrap180(yaw(W[top], LM.LH, LM.RH) - yaw(W[address], LM.LH, LM.RH)));
    add({
      id: 'turn', label: '肩と腰の回転（トップ）', value: sh, unit: '°',
      text: `肩 ${sh.toFixed(0)}° ／ 腰 ${hp.toFixed(0)}°`, sub: `肩と腰の差 ${(sh - hp).toFixed(0)}°`,
      level: 'info', advice: '', drill: '',
      ref: '奥行きは AI の推定のため参考値です（実際より小さく出やすい）。一般には肩 90°・腰 45° 前後が目安と言われます。',
      extra: { shoulder: sh, hip: hp },
    });
  }

  // 手元の速さ（参考）
  {
    let vmax = 0;
    for (let i = top; i <= Math.min(n - 1, impact + 1); i++) vmax = Math.max(vmax, speed[i]);
    const ms = vmax * S * cmPerPx / 100;
    add({
      id: 'handSpeed', label: '手元の最大の速さ（ダウンスイング）', value: ms, unit: 'm/秒',
      text: `${ms.toFixed(1)} m/秒`, sub: 'クラブヘッドではなく手元の速さ',
      level: 'info', advice: '', drill: '',
      ref: '自分の前回と比べるための参考値です（動画のコマ数で変わります）。',
    });
  }

  // 結果の信頼性：スイング中に骨格を読めなかったコマが多い、または時間が不自然
  const reasons = [];
  let seen = 0;
  for (let i = address; i <= finish; i++) if (frames[i].p) seen++;
  const coverage = seen / (finish - address + 1);
  if (coverage < 0.8) reasons.push(`スイング中の ${Math.round((1 - coverage) * 100)}% のコマで体を読み取れませんでした`);
  if (bs < 0.35 || bs > 3) reasons.push(`バックスイングの時間（${bs.toFixed(2)}秒）が普通ではありません`);
  if (ds < 0.12 || ds > 1.0) reasons.push(`ダウンスイングの時間（${ds.toFixed(2)}秒）が普通ではありません`);
  if (!addressFound) reasons.push('アドレスで止まっている所が見つかりませんでした');

  // 結果
  return {
    reliable: reasons.length === 0, reasons, coverage,
    ok: true,
    view, viewAuto, hand, handAuto, fps, ratio,
    phases: ph, addressFound,
    times: { address: t[address], top: t[top], impact: t[impact], finish: t[finish] },
    tempo, backswing: bs, downswing: ds,
    cmPerPx, scaleBasis,
    metrics,
    pts: P,                      // なめらかにした骨格（動画の画素）
    hands: H,                    // 手元の位置
    t, tv: frames.map(f => f.tv),
    series: { hy: hy.map(v => -v), speed },
  };
}

// 直したいところの順位：要改善 → 注意。同じなら並び順。
export function pickFocus(metrics) {
  const rank = { bad: 0, warn: 1 };
  return metrics.filter(m => m.level in rank).sort((a, b) => rank[a.level] - rank[b.level])[0] || null;
}
