// モデム本体を HTML から取り出して Node 上で通信路シミュレーションを行う
//   node tools/sim.js [all|clean|awgn|room|motion|clock|false|packet|long]
//   対象の HTML は既定でリポジトリ直下の ultrasonic-transfer.html(環境変数 HTML で変更可)
// 乱数は固定シードの線形合同法なので、同じ HTML なら毎回同じ結果になる。
// 送信はアプリと同じくパケット形式(バージョン1)。成否はメッセージ単位(全パケットがそろい CRC-32 が一致)で数える。
const fs = require('fs');
const path = require('path');
const HTML = process.env.HTML || path.join(__dirname, '..', 'ultrasonic-transfer.html');
const html = fs.readFileSync(HTML, 'utf8');
const src = html.match(/<script id="modem-core">([\s\S]*?)<\/script>/)[1];
const Modem = new Function(src + '\nreturn Modem;')();
const FS = Modem.FS;

let seed = 1;
const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
const gauss = () => { const u = rand() || 1e-12, v = rand(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };

/** 時間軸の伸縮(受信側クロックが (1+ε(t)) 倍速い/移動によるドップラー)。windowed-sinc 補間 */
function warp(x, epsAt) {
  const out = []; let t = 0; const HW = 24;
  for (let m = 0; t < x.length - 1; m++) {
    const i0 = Math.floor(t); let s = 0;
    for (let k = i0 - HW + 1; k <= i0 + HW; k++) {
      if (k < 0 || k >= x.length) continue;
      const d = t - k, w = 0.5 + 0.5 * Math.cos(Math.PI * d / HW);
      s += x[k] * (d === 0 ? 1 : Math.sin(Math.PI * d) / (Math.PI * d)) * w;
    }
    out.push(s); t += 1 / (1 + epsAt(m / FS));
  }
  return Float64Array.from(out);
}
function convolve(x, taps) {
  const maxD = Math.max(...taps.map(t => t[0]));
  const y = new Float64Array(x.length + maxD);
  for (const [d, g] of taps) for (let i = 0; i < x.length; i++) y[i + d] += g * x[i];
  return y;
}
/** 指数減衰する拡散残響(振幅の時定数 rt 秒) */
function reverbTaps(rt, level) {
  const taps = [];
  for (let d = 48; d < rt * 3 * FS; d += 7) taps.push([d, level * gauss() * Math.exp(-d / (rt * FS)) * 0.25]);
  return taps;
}
const tapsDb = taps => 10 * Math.log10(taps.reduce((a, t) => a + t[1] ** 2, 0));

/** 送信フレームの列。raw なら旧形式(バージョン0)の1フレーム、そうでなければパケットに分けた全フレーム */
function txFrames(bytes, mode, prof, { raw = false, id = Math.floor(rand() * 65536) } = {}) {
  if (raw) return [Modem.buildFrame(bytes, mode, prof, 0)];
  return Modem.packetize(bytes, id).map(p => Modem.buildFrame(p, mode, prof));
}
/** フレームを PKT_GAP の無音でつなぐ */
function concatFrames(frames, gap = Modem.PKT_GAP) {
  const out = new Float32Array(frames.reduce((a, f) => a + f.length, 0) + gap * (frames.length - 1));
  let o = 0;
  for (const f of frames) { out.set(f, o); o += f.length + gap; }
  return out;
}

/**
 * 1回の送受信。bytes を送り、受信器のイベントを集める。
 *   frames: 送るフレーム列(省略時は bytes をパケットに分けて作る)/ raw: 旧形式の1フレームで送る
 *   drop: 無音に置き換える(=失われる)フレームの番号 / tail: 末尾に足す無音(秒)
 * ok は「'message' が届き、CRC-32 が一致し、本文が送信内容と同じ」。
 */
function runOnce({ bytes, mode, prof = 0, snr = 99, eps = 0, epsAt = null, taps = null, thr = 0.45,
  raw = false, frames = null, drop = [], gap = Modem.PKT_GAP, tail = 0.6 }) {
  const frs = frames || txFrames(bytes, mode, prof, { raw });
  let p = 0; const off = Modem.L + Modem.GAP, f0 = frs[0];   // 信号電力は最初のフレームの OFDM 部分で測る
  for (let i = off; i < f0.length; i++) p += f0[i] * f0[i];
  p /= (f0.length - off);
  const x = concatFrames(frs.map((f, k) => (drop.includes(k) ? new Float32Array(f.length) : f)), gap);
  let y = epsAt ? warp(x, epsAt) : eps ? warp(x, () => eps) : Float64Array.from(x);
  if (taps) y = convolve(y, taps);
  const pre = Math.floor((0.3 + 0.3 * rand()) * FS), post = Math.floor(tail * FS);
  const total = new Float32Array(pre + y.length + post);
  const bwFrac = 1875 / (FS / 2);                  // 白色雑音のうち使用帯域に入る割合
  const sigma = snr >= 99 ? 0 : Math.sqrt(p / (Math.pow(10, snr / 10) * bwFrac));
  for (let i = 0; i < total.length; i++) total[i] = (i >= pre && i < pre + y.length ? y[i - pre] : 0) + sigma * gauss();
  const events = [];
  const rx = new Modem.Receiver(ev => { if (ev.type !== 'rho' && ev.type !== 'progress') events.push(ev); });
  rx.threshold = thr;
  for (let i = 0; i < total.length; i += 2048) rx.push(total.subarray(i, i + 2048), i);
  const frameEvs = events.filter(e => e.type === 'frame');
  const fr = frameEvs[frameEvs.length - 1];        // 品質の表示用(最後のフレーム)
  const msg = events.find(e => e.type === 'message');
  const ok = !!(msg && msg.ok && msg.prof === prof && bytes && Buffer.from(msg.bytes).equals(Buffer.from(bytes)));
  const pkts = events.filter(e => e.type === 'packet' && !e.dup).length;
  return { ok, fr, msg, events, pkts, nFrames: frs.length };
}

const enc = s => new TextEncoder().encode(s);
const randBytes = n => Uint8Array.from({ length: n }, () => Math.floor(rand() * 256));

/* ==========================================================================
 *  双方向(半二重)のシミュレーション
 *  2台の端末(受信器 Receiver + リンク Link)を同じ時計(サンプル番号)で動かす。
 *  一方が送った音は、通信路(時計のずれ・残響・遅延)を通して相手の入力に足し、受信側で雑音を加える。
 *  自分の送った音も自分のマイクに大きく入る(自己受信ガードで無視されることを確かめる)。
 * ========================================================================== */
const DPLX = { BLOCK: 1024, LAT: Math.round(0.04 * FS), SCHED: Math.round(0.08 * FS), ECHO: 2 };
let sigPow = 0;                                       // 送信信号(OFDM 部分)の電力。SNR の基準
{
  const f = Modem.buildFrame(new Uint8Array(200).fill(0x5a), 1, 0);
  for (let i = Modem.L + Modem.GAP; i < f.length; i++) sigPow += f[i] * f[i];
  sigPow /= f.length - Modem.L - Modem.GAP;
}
/**
 * 1回の双方向セッション。
 *   msgs: [{ from: 'A'|'B', at: 秒, bytes, mode: 0〜2|'auto', prof }] … at の時刻に送信を依頼する
 *   ab / ba: 方向ごとの通信路 { snr | snrAt(秒), eps | epsAt(秒), taps, drop(info) → true で失う, off: true で相手に届かない }
 *     drop の info = { kind: 'data'|'status'|'poll', seq, n: そのフレームが送られた回数(1始まり), turn, from }
 *   maxT: 打ち切り(秒)。両方の送信が終わり、静かになったら早めに終わる
 *   passive: 応答しない(受信だけする)端末の名前の配列 / echo: 自分の送信音を自分の入力に入れる
 * 戻り値: { res: メッセージごとの結果, ev: { A, B } 各端末のイベント, t: 終了時刻(秒) }
 *   res[i] = { delivered, received, failed(理由), elapsed(送信依頼から送達確認まで、秒), rounds, retrans, modes, snr, dupMsg }
 */
function duplexRun({ msgs, ab = {}, ba = {}, maxT = 120, echo = true, thr = 0.45, passive = [] }) {
  const total = Math.ceil(maxT * FS) + FS;
  const st = ['A', 'B'].map(name => ({ name, inp: new Float32Array(total + 4 * FS), ev: [], sent: new Map(), turn: 0 }));
  const [A, B] = st, chanOf = s => (s === A ? ab : ba), peerOf = s => (s === A ? B : A);
  let now = 0;
  for (const s of st) {
    s.rx = new Modem.Receiver(ev => {
      if (ev.type === 'rho' || ev.type === 'progress') return;
      s.ev.push({ t: now / FS, ...ev });
      s.link.onRx(ev);
    });
    s.rx.threshold = thr;
    s.link = new Modem.Link({
      rand, newId: () => Math.floor(rand() * 65536),
      onEvent: ev => s.ev.push({ t: now / FS, ...ev }),
      transmit: (frames, at) => transmit(s, frames, at),
    });
    s.rx.isGuarded = fr => s.link.isOwn(fr);
    s.link.respond = !passive.includes(s.name);
  }
  /** 送信: フレームを無音 PKT_GAP でつなぎ、自分の入力(エコー)と相手の入力(通信路を通す)に足す */
  function transmit(s, frames, at) {
    const start = Math.max(Math.ceil(at), now + DPLX.SCHED);
    const ch = chanOf(s), peer = peerOf(s), turn = ++s.turn;
    const waves = frames.map(f => Modem.buildFrame(f.bytes, f.mode, f.prof, Modem.LINK_VER));
    const len = waves.reduce((a, w) => a + w.length, 0) + Modem.PKT_GAP * (waves.length - 1);
    const x = new Float32Array(len), y = new Float32Array(len);
    let o = 0;
    waves.forEach((w, i) => {
      const f = frames[i], key = `${f.kind}:${f.seq}`, n = (s.sent.get(key) || 0) + 1;
      s.sent.set(key, n);
      x.set(w, o);
      const lost = ch.off || (ch.drop && ch.drop({ kind: f.kind, seq: f.seq, n, turn, from: s.name }));
      if (!lost) y.set(w, o);
      o += w.length + Modem.PKT_GAP;
    });
    if (echo) for (let i = 0; i < len && start + i < s.inp.length; i++) s.inp[start + i] += DPLX.ECHO * x[i];
    let z = ch.epsAt ? warp(y, tt => ch.epsAt(start / FS + tt)) : ch.eps ? warp(y, () => ch.eps) : y;
    if (ch.taps) z = convolve(z, ch.taps);
    const d = start + DPLX.LAT;
    for (let i = 0; i < z.length && d + i < peer.inp.length; i++) peer.inp[d + i] += z[i];
    return start;
  }
  const bwFrac = 1875 / (FS / 2);
  const sigma = (ch, t) => { const snr = ch.snrAt ? ch.snrAt(t) : ch.snr ?? 99; return snr >= 99 ? 0 : Math.sqrt(sigPow / (10 ** (snr / 10) * bwFrac)); };
  const queue = msgs.map((m, i) => ({ ...m, i })).sort((a, b) => a.at - b.at);
  const res = msgs.map(m => ({ ...m, id: null, delivered: false, failed: null, received: false, tSend: m.at, tDone: null }));
  const blk = new Float32Array(DPLX.BLOCK);
  let quietSince = 0;
  for (now = 0; now < total; now += DPLX.BLOCK) {
    while (queue.length && queue[0].at * FS <= now) {
      const m = queue.shift(), s = m.from === 'A' ? A : B;
      res[m.i].id = s.link.send(m.bytes, { mode: m.mode ?? 'auto', prof: m.prof ?? 0 });
    }
    for (const s of st) {
      const sg = sigma(chanOf(peerOf(s)), now / FS);
      for (let k = 0; k < DPLX.BLOCK; k++) blk[k] = s.inp[now + k] + (sg ? sg * gauss() : 0);
      s.rx.push(blk, now);
      s.link.tick(now + DPLX.BLOCK);
    }
    const busy = st.some(s => s.link.busy || s.link.rx || s.link.owe || s.link.myEnd > now - FS || s.rx.state !== 'search');
    if (busy || queue.length) quietSince = now;
    else if (now - quietSince > 3 * FS) break;
  }
  // 結果の集計: 送った側の delivered / txfail と、受けた側の message
  for (const r of res) {
    const s = r.from === 'A' ? A : B, peer = peerOf(s);
    const d = s.ev.find(e => (e.type === 'delivered' || e.type === 'txfail') && e.id === r.id);
    if (d) {
      r.tDone = d.t; r.delivered = d.type === 'delivered'; r.failed = d.type === 'txfail' ? d.reason : null;
      Object.assign(r, { rounds: d.rounds, retrans: d.retrans, modes: d.modes, snr: d.snr, dur: d.dur });
    }
    const got = peer.ev.filter(e => e.type === 'message' && e.id === r.id);
    r.received = got.length === 1 && got[0].ok && Buffer.from(got[0].bytes).equals(Buffer.from(r.bytes));
    r.dupMsg = got.length > 1;
    r.elapsed = r.tDone !== null ? r.tDone - r.at : null;
  }
  return { res, ev: { A: A.ev, B: B.ev }, t: now / FS };
}

module.exports = { Modem, runOnce, txFrames, concatFrames, reverbTaps, randBytes, enc, gauss, rand, FS, tapsDb, duplexRun, warp, convolve };
if (require.main !== module) return;

const which = process.argv[2] || 'all';
const PN = ['長', '短'];
const trials = (n, fn) => { let ok = 0; for (let i = 0; i < n; i++) if (fn()) ok++; return `${ok}/${n}`; };

if (which === 'all' || which === 'clean') {
  console.log('== クリーン(雑音なし)');
  for (let prof = 0; prof < 2; prof++) for (let mode = 0; mode < 3; mode++) {
    const row = [];
    for (const n of [1, 15, 100, 1023]) {
      const r = runOnce({ bytes: n === 15 ? enc('こんにちは') : randBytes(n), mode, prof });
      row.push(`${n}B${r.nFrames > 1 ? `(${r.nFrames}パケット)` : ''}:${r.ok ? 'OK' : 'NG'}(MER${r.fr ? r.fr.mer.toFixed(0) : '-'})`);
    }
    console.log(`${PN[prof]} mode${mode}: ${row.join(' ')}`);
  }
}
if (which === 'all' || which === 'awgn') {
  console.log('== AWGN 帯域内SNR vs 成功率(100バイト, 各20回)');
  for (let prof = 0; prof < 2; prof++) for (let mode = 0; mode < 3; mode++) {
    const row = [0, 3, 6, 9, 12].map(snr => `${snr}dB:${trials(20, () => runOnce({ bytes: randBytes(100), mode, prof, snr }).ok)}`);
    console.log(`${PN[prof]} ${Modem.MODES[mode].name}: ${row.join('  ')}`);
  }
}
if (which === 'all' || which === 'room') {
  console.log('== 室内模擬(反射+拡散残響) + クロック差 + 雑音(200バイト, 各8回)');
  const disc = [[0, 1], [37, 0.55], [130, -0.35], [260, 0.2]];
  for (const [lvl, rt] of [[0.2, 0.03], [0.35, 0.04]]) {
    const room = [...disc, ...reverbTaps(rt, lvl)];
    console.log(`-- 拡散残響/直接波 = ${tapsDb(room.slice(4)).toFixed(1)} dB, 振幅減衰 ${rt * 1000} ms`);
    for (let prof = 0; prof < 2; prof++) for (let mode = 0; mode < 3; mode++) {
      const row = [[20, 0], [15, 60e-6], [12, -100e-6]].map(([snr, eps]) =>
        `${snr}dB/${(eps * 1e6).toFixed(0)}ppm:${trials(8, () => runOnce({ bytes: randBytes(200), mode, prof, snr, eps, taps: room }).ok)}`);
      console.log(`${PN[prof]} ${Modem.MODES[mode].name}: ${row.join('  ')}`);
    }
  }
}
if (which === 'all' || which === 'motion') {
  console.log('== 移動・手の揺れ(300バイト=2パケット 標準, 18dB, 軽い残響, 各6回)');
  const taps = [[0, 1], [37, 0.5], ...reverbTaps(0.03, 0.15)];
  const cases = [['静止+100ppm', () => 100e-6], ['揺れ±50ppm@1Hz', t => 50e-6 * Math.sin(2 * Math.PI * t)],
    ['揺れ±100ppm@1Hz', t => 100e-6 * Math.sin(2 * Math.PI * t)], ['移動 300ppm(10cm/s)', () => 300e-6], ['移動 600ppm(20cm/s)', () => -600e-6]];
  for (let prof = 0; prof < 2; prof++) {
    const row = cases.map(([name, fn]) => `${name}:${trials(6, () => runOnce({ bytes: randBytes(300), mode: 1, prof, snr: 18, epsAt: fn, taps }).ok)}`);
    console.log(`${PN[prof]}: ${row.join('  ')}`);
  }
}
if (which === 'all' || which === 'clock') {
  // 送信側はパケット(最大237バイト)で送るが、受信側は旧形式の最長フレームも受け付けるので、それで追従を確かめる
  console.log('== クロック差 + 最長フレーム(旧形式 v0 の1フレーム 1023バイト, 15dB)');
  for (let prof = 0; prof < 2; prof++) {
    const row = [];
    for (const eps of [-200e-6, 100e-6]) for (const mode of [0, 1, 2]) {
      const r = runOnce({ bytes: randBytes(1023), mode, prof, snr: 15, eps, raw: true });
      row.push(`${(eps * 1e6).toFixed(0)}ppm/m${mode}:${r.ok ? 'OK' : 'NG'}(推定${r.fr ? r.fr.ppm.toFixed(0) : '-'})`);
    }
    console.log(`${PN[prof]}: ${row.join(' ')}`);
  }
}
if (which === 'all' || which === 'false') {
  console.log('== 誤検出(雑音のみ60秒)');
  let syncs = 0, maxRho = 0;
  const rx = new Modem.Receiver(ev => { if (ev.type === 'sync') syncs++; if (ev.type === 'rho') maxRho = Math.max(maxRho, ev.value); });
  const buf = new Float32Array(2048);
  for (let i = 0; i < 60 * FS; i += 2048) { for (let k = 0; k < 2048; k++) buf[k] = 0.01 * gauss(); rx.push(buf, i); }
  console.log(`同期検出=${syncs} 雑音時の最大ρ=${maxRho.toFixed(3)}`);
}
if (which === 'all' || which === 'packet') {
  console.log('== パケット分割と組み立て(機能確認)');
  let pass = 0, fail = 0;
  const check = (name, cond, info = '') => { if (cond) pass++; else fail++; console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${info ? ' ' + info : ''}`); };
  const types = r => r.events.map(e => e.type).filter(t => t !== 'sync' && t !== 'header' && t !== 'packet').join(',');

  check('CRC-32 の検査値 "123456789" = 0xCBF43926', Modem.crc32(enc('123456789')) === 0xcbf43926);
  // 分割: 最後以外は 6+231 バイト、最後は残り。並べ直すと元に戻る
  let splitOk = true;
  for (const n of [1, 226, 227, 228, 231, 1000, 5000]) {
    const msg = randBytes(n), pk = Modem.packetize(msg, 0xbeef), cnt = Modem.messagePackets(n);
    const parsed = pk.map(Modem.parsePacket);
    const joined = Buffer.concat(parsed.map(q => Buffer.from(q.data)));
    const good = pk.length === cnt && pk.slice(0, -1).every(q => q.length === Modem.PKT_HDR + Modem.PKT_DATA)
      && parsed.every((q, i) => q.id === 0xbeef && q.seq === i && q.total === cnt)
      && joined.length === n + 4 && joined.subarray(0, n).equals(Buffer.from(msg)) && joined.readUInt32BE(n) === Modem.crc32(msg)
      && concatFrames(pk.map(q => Modem.buildFrame(q, 1, 0))).length === Modem.messageSamples(n, 1, 0);
    if (!good) { splitOk = false; console.log(`  分割の不一致: ${n} バイト`); }
  }
  check('分割・ヘッダ・CRC-32 の位置・所要サンプル数(1〜5000バイト)', splitOk);
  check(`最大長 ${Modem.MAX_MSG} バイト = ${Modem.MAX_PKTS} パケット、それを超えると拒否`,
    Modem.messagePackets(Modem.MAX_MSG) === Modem.MAX_PKTS && (() => { try { Modem.packetize(new Uint8Array(Modem.MAX_MSG + 1), 0); return false; } catch (e) { return true; } })());

  // 雑音なしの通信路で、境目の長さを全組み合わせで送る(227B=1パケットちょうど、228B=最後のパケットが1バイト)
  for (let prof = 0; prof < 2; prof++) for (let mode = 0; mode < 3; mode++) {
    const row = [1, 227, 228, 1000].map(n => { const r = runOnce({ bytes: randBytes(n), mode, prof }); return `${n}B/${r.nFrames}pkt:${r.ok ? 'OK' : 'NG'}`; });
    check(`クリーン ${PN[prof]} ${Modem.MODES[mode].name}`, row.every(x => x.endsWith('OK')), row.join(' '));
  }
  {
    const msg = randBytes(500), r = runOnce({ bytes: msg, mode: 1, raw: true });
    check('旧形式(v0)の1フレームも1メッセージとして受信', r.ok && r.msg.ver === 0, types(r));
  }
  {
    const pk = Modem.packetize(enc('バージョン3の後に続くメッセージ'), 7);
    const frames = [Modem.buildFrame(pk[0], 1, 0, Modem.MAX_VER + 1), Modem.buildFrame(pk[0], 1, 0)];
    const r = runOnce({ bytes: enc('バージョン3の後に続くメッセージ'), mode: 1, frames });
    const err = r.events.find(e => e.type === 'error');
    check(`未対応のバージョン(v${Modem.MAX_VER + 1})はヘッダで止め、直後のフレームは受信`, r.ok && err && /バージョン/.test(err.reason) && r.events.filter(e => e.type === 'frame').length === 1, types(r));
  }
  {
    const msg = randBytes(1000), r = runOnce({ bytes: msg, mode: 1, drop: [2] });
    const inc = r.events.find(e => e.type === 'incomplete');
    check('途中のパケットが欠けたら、最後のパケットの時点で欠落を報告', !r.msg && inc && inc.missing.join() === '2' && /最後/.test(inc.reason), types(r));
  }
  {
    const msg = randBytes(1000), r = runOnce({ bytes: msg, mode: 1, drop: [4], tail: 8 });
    const inc = r.events.find(e => e.type === 'incomplete');
    check('最後のパケットが欠けたら、時間切れで欠落を報告', !r.msg && inc && inc.missing.join() === '4' && /時間切れ/.test(inc.reason), types(r));
  }
  {
    const a = randBytes(600), b = randBytes(300);
    const frames = [...txFrames(a, 1, 1), ...txFrames(b, 1, 1)];   // a は3パケット、b は2パケット
    const r = runOnce({ bytes: b, mode: 1, prof: 1, frames, drop: [2] });
    const inc = r.events.find(e => e.type === 'incomplete');
    check('最後が欠けたまま次のメッセージが来たら、前のメッセージの欠落を報告して次を受信',
      r.ok && inc && inc.missing.join() === '2' && r.events.indexOf(inc) < r.events.indexOf(r.msg), types(r));
  }
  {
    const msg = randBytes(700), pk = Modem.packetize(msg, 0x4242);
    pk[1][Modem.PKT_HDR + 10] ^= 0x01;                     // データを1ビット変える(CRC-16 は改ざん後の内容で付く)
    const r = runOnce({ bytes: msg, mode: 1, frames: pk.map(q => Modem.buildFrame(q, 1, 0)) });
    check('パケットの CRC-16 が通っても、メッセージ全体の CRC-32 で誤りを検出', r.msg && !r.msg.ok && r.events.every(e => e.type !== 'frame' || e.ok), types(r));
  }
  {
    const msg = randBytes(400), pk = Modem.packetize(msg, 0x0101);
    const r = runOnce({ bytes: msg, mode: 2, frames: [pk[0], pk[0], pk[1]].map(q => Modem.buildFrame(q, 2, 0)) });
    check('同じパケットが重複しても1つとして扱う', r.ok && r.events.some(e => e.type === 'packet' && e.dup), types(r));
  }
  for (const gap of [0, 240, 1200]) {
    const msg = randBytes(1500), r = runOnce({ bytes: msg, mode: 2, prof: 0, gap, snr: 20, taps: [[0, 1], [37, 0.5], ...reverbTaps(0.03, 0.2)] });
    check(`パケット間の無音 ${gap} サンプルでも次のチャープを見落とさない(高速・残響あり)`, r.ok, `${r.pkts}/${r.nFrames} パケット`);
  }
  console.log(`packet: ${pass} 合格 / ${fail} 不合格`);
  if (fail) process.exitCode = 1;
}
if (which === 'all' || which === 'long') {
  // メッセージ全体の成功には全パケットの成功が必要なので、パケット単位の成功数も表示する
  const fmtR = rs => `${rs.filter(r => r.ok).length}/${rs.length}(パケット ${rs.reduce((a, r) => a + r.pkts, 0)}/${rs.reduce((a, r) => a + r.nFrames, 0)})`;
  const runN = (n, opt) => Array.from({ length: n }, () => runOnce({ bytes: randBytes(opt.len), ...opt }));
  console.log('== 長いメッセージ: AWGN(2000バイト=9パケット, 各5回)');
  const snrs = [[3, 6], [6, 9], [9, 12]];
  for (let prof = 0; prof < 2; prof++) for (let mode = 0; mode < 3; mode++) {
    const row = snrs[mode].map(snr => `${snr}dB:${fmtR(runN(5, { len: 2000, mode, prof, snr }))}`);
    console.log(`${PN[prof]} ${Modem.MODES[mode].name}: ${row.join('  ')}`);
  }
  console.log('== 長いメッセージ: 室内(拡散残響 約 −6dB)+ クロック差 + 雑音(1000バイト=5パケット, 各4回)');
  const room = [[0, 1], [37, 0.55], [130, -0.35], [260, 0.2], ...reverbTaps(0.03, 0.2)];
  for (let prof = 0; prof < 2; prof++) for (let mode = 0; mode < 3; mode++) {
    const row = [[15, 60e-6], [12, -150e-6]].map(([snr, eps]) => `${snr}dB/${(eps * 1e6).toFixed(0)}ppm:${fmtR(runN(4, { len: 1000, mode, prof, snr, eps, taps: room }))}`);
    console.log(`${PN[prof]} ${Modem.MODES[mode].name}: ${row.join('  ')}`);
  }
  console.log('== 長いメッセージ: 手の揺れ(1000バイト=5パケット 標準, 18dB, 軽い残響, 各4回)');
  const taps = [[0, 1], [37, 0.5], ...reverbTaps(0.03, 0.15)];
  for (let prof = 0; prof < 2; prof++) {
    const row = [['揺れ±50ppm@1Hz', t => 50e-6 * Math.sin(2 * Math.PI * t)], ['揺れ±100ppm@1Hz', t => 100e-6 * Math.sin(2 * Math.PI * t)]]
      .map(([name, epsAt]) => `${name}:${fmtR(runN(4, { len: 1000, mode: 1, prof, snr: 18, epsAt, taps }))}`);
    console.log(`${PN[prof]}: ${row.join('  ')}`);
  }
}
if (which === 'all' || which === 'duplex') {
  console.log('== 双方向(半二重)・再送・自動モード(機能確認)');
  let pass = 0, fail = 0;
  const check = (name, cond, info = '') => { if (cond) pass++; else fail++; console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${info ? ' ' + info : ''}`); };
  const MN = ['堅', '標', '速'];
  const desc = x => `${x.delivered ? '送達' : `失敗(${x.failed})`}・受信${x.received ? 'OK' : 'NG'}・${x.elapsed !== null ? x.elapsed.toFixed(1) + '秒' : '-'}・送信${x.rounds}回・再送${x.retrans}・モード${(x.modes || []).map(m => MN[m]).join('')}`;
  const good = x => x.delivered && x.received && !x.dupMsg;
  const turns = (r, who) => r.ev[who].filter(e => e.type === 'turn');

  // 形式 v2 の符号化と復号(音を通さない)
  {
    const L = Modem, data = randBytes(L.L2_DATA);
    const cases = [
      { type: L.T_DATA, id: 0xbeef, seq: 0, total: 1, data: data.subarray(0, 1), rest: 0 },
      { type: L.T_DATA, id: 1, seq: 65534, total: 65535, data, rest: 40192 },   // 残り時間は 256 サンプル単位
      { type: L.T_STATUS, id: 2, total: 9, flags: 0, snr: -3.5, heard: 9, okn: 7, base: 2, bitmap: Uint8Array.of(0xa5, 0x01), rest: 256 },
      { type: L.T_STATUS, id: 3, total: 5, flags: 1, snr: NaN, heard: 1, okn: 1, base: 5, bitmap: new Uint8Array(0), rest: 0 },
      { type: L.T_POLL, id: 4, total: 300, rest: 0 },
    ];
    const same = (a, b) => Object.keys(a).every(k => (a[k] instanceof Uint8Array ? Buffer.from(a[k]).equals(Buffer.from(b[k]))
      : Number.isNaN(a[k]) ? Number.isNaN(b[k]) : a[k] === b[k]));
    const ok = cases.every(c => { const b = L.l2Encode(c), p = L.l2Parse(b); return p && same(c, p) && (c.type !== L.T_DATA || b.length <= L.PKT_HDR + L.PKT_DATA); });
    const bad = [new Uint8Array(6), Uint8Array.of(1, 0, 0, 0, 1, 0, 2, 0, 2, 7), Uint8Array.of(3, 0, 0, 0, 1, 0, 0), Uint8Array.of(9, 0, 0, 0, 1, 0, 1)];
    check('形式 v2 の符号化と復号(DATA・STATUS・POLL)、不正な形は拒否', ok && bad.every(b => L.l2Parse(b) === null));
  }
  {
    const r = duplexRun({ msgs: [{ from: 'A', at: 0.5, bytes: enc('こんにちは、双方向のテストです。') }], ab: { snr: 20 }, ba: { snr: 20 }, maxT: 20 });
    const x = r.res[0];
    check('短文: 送達確認が届き、受信側は1回だけ表示', good(x) && x.rounds === 1 && x.retrans === 0, desc(x));
  }
  {
    const r = duplexRun({ msgs: [{ from: 'A', at: 0.5, bytes: randBytes(2000) }], ab: { snr: 25 }, ba: { snr: 25 }, maxT: 60 });
    const x = r.res[0], t = turns(r, 'A');
    const own = r.ev.A.filter(e => e.type === 'frame' && e.l2 && e.l2.type === Modem.T_DATA).length;
    check('2000バイト(9パケット): 最初の番は2パケットで様子を見て、SNR 25dB なら高速に上げる',
      good(x) && t[0].data.length === 2 && x.modes.join() === '1,2' && x.retrans === 0, desc(x));
    check('自分の送信音(エコー)は自己受信ガードで無視する', own === 0, `自分のデータを受信した回数 ${own}`);
  }
  {
    const msg = randBytes(2000);
    const r = duplexRun({ msgs: [{ from: 'A', at: 0.5, bytes: msg, mode: 1 }], ab: { snr: 20, drop: i => i.kind === 'data' && i.n === 1 && (i.seq === 1 || i.seq === 5) }, ba: { snr: 20 }, maxT: 60 });
    const x = r.res[0], re = turns(r, 'A').flatMap(e => e.data);
    const nack = turns(r, 'B').filter(e => e.status && !(e.status.flags & 1)).length;
    check('途中で欠けたパケット(2, 6 番目)だけを再送して組み立てる', good(x) && x.retrans === 2 && re.length === 11 && nack >= 1, desc(x));
  }
  {
    const r = duplexRun({ msgs: [{ from: 'A', at: 0.5, bytes: enc('完了の受信確認が失われる') }], ab: { snr: 20 }, ba: { snr: 20, drop: i => i.kind === 'status' && i.n === 1 }, maxT: 30 });
    const x = r.res[0], poll = turns(r, 'A').some(e => e.poll);
    check('完了の受信確認が失われたら確認要求を送り、受信側は記録から完了を返す(二重に表示しない)', good(x) && poll, desc(x));
  }
  {
    const r = duplexRun({ msgs: [{ from: 'A', at: 0.5, bytes: randBytes(1500) }], ab: { snr: 20 }, ba: { snr: 20, drop: i => i.kind === 'status' && i.n <= 2 }, maxT: 60 });
    const x = r.res[0];
    check('途中の受信確認が2回続けて失われても、確認要求で続ける', good(x) && turns(r, 'A').filter(e => e.poll).length >= 2, desc(x));
  }
  {
    const r = duplexRun({ msgs: [{ from: 'A', at: 0.5, bytes: enc('相手がいない') }], ab: { off: true }, ba: { snr: 20 }, maxT: 60 });
    const x = r.res[0], polls = turns(r, 'A').filter(e => e.poll).length;
    check(`相手が応答しなければ、確認要求を ${Modem.LK.MAX_SILENT} 回送ってから送信失敗`, !x.delivered && /応答/.test(x.failed || '') && polls === Modem.LK.MAX_SILENT && x.elapsed < 30,
      `${x.failed}・${x.elapsed && x.elapsed.toFixed(1)} 秒`);
  }
  {
    // 応答しない受信側でも、最初の番に収まる長さ(2パケットまで)なら組み立てられる。それより長いと続きが送られない
    const r = duplexRun({ msgs: [{ from: 'A', at: 0.5, bytes: randBytes(400) }], ab: { snr: 20 }, ba: { snr: 20 }, passive: ['B'], maxT: 60 });
    const x = r.res[0];
    check('応答しない設定の受信側(片方向にした端末)も双方向のデータを受信できる。送信側は応答がないので失敗にする', !x.delivered && x.received, desc(x));
  }
  {
    const a = randBytes(700), b = randBytes(500);
    const r = duplexRun({ msgs: [{ from: 'A', at: 0.5, bytes: a }, { from: 'B', at: 2, bytes: b }], ab: { snr: 18 }, ba: { snr: 18 }, maxT: 60 });
    const both = turns(r, 'B').some(e => e.status && e.data.length);
    check('両方向の同時送信: 受信確認と自分のデータを同じ番で送り、どちらも届く', good(r.res[0]) && good(r.res[1]) && both, `A→B ${desc(r.res[0])} / B→A ${desc(r.res[1])}`);
  }
  {
    const r = duplexRun({ msgs: [{ from: 'A', at: 0.5, bytes: randBytes(400) }, { from: 'B', at: 0.5, bytes: randBytes(400) }], ab: { snr: 18 }, ba: { snr: 18 }, maxT: 90 });
    check('2台が同時に話し始めても、乱数でずらして両方届く', good(r.res[0]) && good(r.res[1]), `A→B ${desc(r.res[0])} / B→A ${desc(r.res[1])}`);
  }
  {
    const r = duplexRun({ msgs: [{ from: 'A', at: 0.5, bytes: randBytes(2000) }], ab: { snr: 5 }, ba: { snr: 5 }, maxT: 120 });
    const x = r.res[0];
    check('自動モード: SNR 5dB では堅牢に下げて届ける', good(x) && x.modes[0] === 0 && !x.modes.includes(2), desc(x));
  }
  {
    // 途中で雑音が大きくなる(12秒まで 22dB、その後 6dB)
    const ch = { snrAt: t => (t < 12 ? 22 : 6) };
    const r = duplexRun({ msgs: [{ from: 'A', at: 0.5, bytes: randBytes(4000) }], ab: ch, ba: ch, maxT: 180 });
    const x = r.res[0];
    check('自動モード: 途中で SNR が下がったら、高速から下げて最後まで届ける', good(x) && x.modes.includes(2) && x.modes.includes(0), desc(x));
  }
  {
    const r = duplexRun({ msgs: [{ from: 'A', at: 0.5, bytes: randBytes(1000), mode: 2, prof: 1 }], ab: { snr: 5 }, ba: { snr: 5 }, maxT: 120 });
    const x = r.res[0];
    check('固定モード(短シンボル・高速)では、SNR が低くてもモードを変えず、届かなければ失敗にする', !x.delivered && x.modes.join() === '2', desc(x));
  }
  {
    // 組み立てた CRC-32 が合わない(CRC-16 をすり抜けた誤り)→ 受信側は全部を捨てて送り直してもらう(音を通さない試験)
    const sent = [];
    const R = new Modem.Link({ rand, transmit: (frames, at) => { sent.push(frames); return at; }, onEvent: ev => sent.push(ev) });
    const msg = randBytes(500), chunks = Modem.l2Chunks(msg), total = chunks.length;
    let t = 0;
    const feed = (data, seq) => {
      t += 48000;
      R.tick(t);
      R.onRx({ type: 'frame', ok: true, at: t, endAt: t + 40000, snr: 15, esnr: 14, prof: 0, l2: { type: Modem.T_DATA, rest: 0, id: 0x77, seq, total, data } });
    };
    chunks.forEach((c, s) => { const d = Uint8Array.from(c); if (s === 1) d[3] ^= 0x10; feed(d, s); });
    R.tick(t + 2 * 48000);
    const st = sent.filter(Array.isArray).pop();
    const p = st && Modem.l2Parse(st[0].bytes);
    const reset = sent.some(e => e.type === 'rxreset') && p && p.type === Modem.T_STATUS && (p.flags & 2) && p.base === 0;
    t += 5 * 48000;                                   // 自分の送信(受信確認)の区間が過ぎてから送り直す
    chunks.forEach((c, s) => feed(c, s));
    const msgEv = sent.find(e => e.type === 'message');
    check('組み立てた CRC-32 が合わなければ、全部を捨てて送り直してもらい、正しく組み立てる', reset && msgEv && msgEv.ok && Buffer.from(msgEv.bytes).equals(Buffer.from(msg)));
  }
  console.log(`duplex: ${pass} 合格 / ${fail} 不合格`);
  if (fail) process.exitCode = 1;
}
if (which === 'all' || which === 'file') {
  console.log('== メッセージの中身(テキスト / ファイル)の機能確認');
  let pass = 0, fail = 0;
  const check = (name, cond, info = '') => { if (cond) pass++; else fail++; console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${info ? ' ' + info : ''}`); };
  const same = (a, b) => Buffer.from(a).equals(Buffer.from(b));
  const isFile = (c, name, data) => c.kind === 'file' && c.name === name && same(c.data, data);
  const nbytes = s => enc(s).length;

  {
    const cases = [['a.txt', randBytes(100)], ['日本語のファイル名 (1).pdf', randBytes(1000)], ['空.bin', new Uint8Array(0)],
      ['先頭が0xFF.dat', Uint8Array.of(0xff, 0xff, 0x00)], ['', randBytes(5)], ['🎵.mp3', randBytes(3)]];
    const ok = cases.every(([n, d]) => { const m = Modem.encodeFile(n, d); return m[0] === 0xff && m.length === 2 + nbytes(n) + d.length && isFile(Modem.decodeContent(m), n, d); });
    check('ファイルの符号化と復号(0 バイト・先頭が 0xFF のデータ・空の名前・絵文字の名前を含む)', ok);
  }
  {
    const name = 'あ'.repeat(100) + '.jpeg', m = Modem.encodeFile(name, Uint8Array.of(1, 2)), c = Modem.decodeContent(m);
    const emoji = '🎵'.repeat(70), ce = Modem.decodeContent(Modem.encodeFile(emoji, new Uint8Array(0)));
    check(`長い名前(${nbytes(name)} バイト)は ${Modem.FILE_NAME_MAX} バイト以内に縮め、拡張子を残し、文字の途中で切らない`,
      m[1] <= Modem.FILE_NAME_MAX && c.name === 'あ'.repeat(83) + '.jpeg' && ce.name === '🎵'.repeat(63) && same(c.data, [1, 2]),
      `${c.name.length} 文字・${nbytes(c.name)} バイト / 絵文字 ${nbytes(ce.name)} バイト`);
  }
  {
    const t = Modem.decodeContent(enc('こんにちは')), bad = Modem.decodeContent(Uint8Array.of(0xe3, 0x81));
    const f1 = Modem.decodeContent(Uint8Array.of(0xff)), f2 = Modem.decodeContent(Uint8Array.of(0xff, 5, 0x41, 0x42));
    const f3 = Modem.decodeContent(Uint8Array.of(0xff, 2, 0x41, 0x42));
    check('テキストはそのまま UTF-8 として読み、不正な UTF-8・名前の長さが合わないファイルは誤りにする',
      t.kind === 'text' && t.text === 'こんにちは' && bad.kind === 'error' && /UTF-8/.test(bad.reason)
      && f1.kind === 'error' && f2.kind === 'error' && isFile(f3, 'AB', new Uint8Array(0)));
  }
  {
    const cases = [['photo.png', 'photo.png'], ['../../etc/passwd', '_.._etc_passwd'], ['a\\b:c*?"<>|.txt', 'a_b_c______.txt'],
      ['報告書\u202efdp.exe', '報告書_fdp.exe'], ['x\u0000\u001f\u007f.bin', 'x___.bin'], ['  .hidden. ', 'hidden'],
      ['', 'received-file'], ['...', 'received-file'], ['日本語 ファイル.txt', '日本語 ファイル.txt']];
    const bad = cases.filter(([a, b]) => Modem.safeFileName(a) !== b);
    check('受け取った名前の無害化(パスの区切り・制御文字・向きを変える文字・両端のドット)', !bad.length,
      bad.map(([a]) => `${JSON.stringify(a)} → ${JSON.stringify(Modem.safeFileName(a))}`).join(' '));
  }
  // 通信路を通す: 片方向(パケット形式 v1)と双方向(v2)で、受信側が組み立てたメッセージからファイルを取り出す
  {
    const data = randBytes(1200), msg = Modem.encodeFile('測定データ.csv', data);
    const r = runOnce({ bytes: msg, mode: 1, prof: 0, snr: 15 }), c = r.msg && Modem.decodeContent(r.msg.bytes);
    check('片方向: 1200 バイトのファイル(6パケット)を受信して取り出す', r.ok && isFile(c, '測定データ.csv', data), `${r.pkts}/${r.nFrames} パケット`);
  }
  {
    const data = randBytes(1500), msg = Modem.encodeFile('写真.jpg', data);
    const r = duplexRun({ msgs: [{ from: 'A', at: 0.5, bytes: msg }], ab: { snr: 15, drop: i => i.kind === 'data' && i.seq === 2 && i.n === 1 }, ba: { snr: 15 }, maxT: 60 });
    const x = r.res[0], m = r.ev.B.find(e => e.type === 'message'), c = m && Modem.decodeContent(m.bytes);
    check('双方向: 1500 バイトのファイル(7パケット)を、欠けたパケットを再送して届ける', x.delivered && x.received && isFile(c, '写真.jpg', data) && x.retrans >= 1,
      `${x.elapsed !== null ? x.elapsed.toFixed(1) + '秒' : '-'}・再送 ${x.retrans}`);
  }
  console.log(`file: ${pass} 合格 / ${fail} 不合格`);
  if (fail) process.exitCode = 1;
}
if (which === 'all' || which === 'arq') {
  // 片方向(送りっぱなし)と双方向(再送あり)で、長いメッセージが届く割合と時間を比べる
  const MN = ['堅牢', '標準', '高速'];
  const N = 4, LEN = 2000;
  const avg = a => (a.length ? (a.reduce((p, x) => p + x, 0) / a.length) : NaN);
  const oneWay = (mode, opt) => {
    const rs = Array.from({ length: N }, () => runOnce({ bytes: randBytes(LEN), mode, prof: 0, ...opt }));
    const ok = rs.filter(r => r.ok).length, t = Modem.messageSamples(LEN, mode, 0) / FS;
    return `${ok}/${N}(${t.toFixed(1)}秒)`;
  };
  const duplex = (mode, ch) => {
    const rs = Array.from({ length: N }, () => duplexRun({ msgs: [{ from: 'A', at: 0.5, bytes: randBytes(LEN), mode }], ab: ch, ba: ch, maxT: 240 }).res[0]);
    const ok = rs.filter(x => x.delivered && x.received);
    const modes = [...new Set(ok.flatMap(x => x.modes))].sort().map(m => MN[m][0]).join('');
    return `${ok.length}/${N}(${ok.length ? avg(ok.map(x => x.elapsed)).toFixed(1) + '秒' : '-'}${mode === 'auto' && modes ? '・' + modes : ''})`;
  };
  console.log(`== 片方向と双方向の比較(${LEN}バイト = 片方向 9 / 双方向 9 パケット、長シンボル、各${N}回。時間は送信の依頼から送達確認まで)`);
  console.log('   片方向は送りっぱなし(届いたかは送信側に分からない)。双方向の「自動」の後ろは使ったモード');
  const conds = [
    ['AWGN 3dB', { snr: 3 }], ['AWGN 6dB', { snr: 6 }], ['AWGN 9dB', { snr: 9 }], ['AWGN 15dB', { snr: 15 }],
    ['室内 −6dB・60ppm・12dB', { snr: 12, eps: 60e-6, taps: 'room' }],
  ];
  for (const [name, c] of conds) {
    const taps = c.taps === 'room' ? [[0, 1], [37, 0.55], [130, -0.35], [260, 0.2], ...reverbTaps(0.03, 0.2)] : null;
    const opt = { snr: c.snr, eps: c.eps || 0, taps };
    const ow = [0, 1, 2].map(m => `${MN[m]} ${oneWay(m, opt)}`).join('  ');
    const dx = [1, 'auto'].map(m => `${m === 'auto' ? '自動' : MN[m]} ${duplex(m, opt)}`).join('  ');
    console.log(`${name}\n  片方向: ${ow}\n  双方向: ${dx}`);
  }
  console.log('== 手の揺れ(±100ppm@1Hz、軽い残響、18dB、1000バイト = 5パケット、長シンボル・標準、各4回)');
  {
    const taps = [[0, 1], [37, 0.5], ...reverbTaps(0.03, 0.15)], epsAt = t => 100e-6 * Math.sin(2 * Math.PI * t);
    const ow = Array.from({ length: N }, () => runOnce({ bytes: randBytes(1000), mode: 1, prof: 0, snr: 18, epsAt, taps }));
    const dx = Array.from({ length: N }, () => duplexRun({ msgs: [{ from: 'A', at: 0.5, bytes: randBytes(1000), mode: 1, prof: 0 }],
      ab: { snr: 18, taps, epsAt }, ba: { snr: 18, taps, epsAt }, maxT: 120 }).res[0]);
    console.log(`  片方向: ${ow.filter(r => r.ok).length}/${N}(パケット ${ow.reduce((a, r) => a + r.pkts, 0)}/${ow.reduce((a, r) => a + r.nFrames, 0)})` +
      `  双方向: ${dx.filter(x => x.delivered && x.received).length}/${N}(平均 ${avg(dx.filter(x => x.delivered).map(x => x.elapsed)).toFixed(1)} 秒・再送 ${dx.reduce((a, x) => a + (x.retrans || 0), 0)} パケット)`);
  }
}

/* ---- 以下は自動モードのしきい値を決めたときの試験。時間がかかるので all には含めない ---- */
if (which === 'snrcal') {
  // 受信側が測る SNR(全体の SNR と実効SNR)と、満杯のパケット1つが届く割合の関係(白色雑音・室内残響・高域減衰)
  //   node tools/sim.js snrcal [試行回数(既定 6)]   … docs/DESIGN.md 3.12 の表は 12 回
  const N = +(process.argv[3] || 6);
  const shelf = (() => {                             // 19.1kHz 以上を −8dB(255タップの線形位相 FIR)
    const M = 255, c = (M - 1) / 2, h = new Float64Array(M), lo = 10 ** (-8 / 20);
    const g = f => (f < 18900 ? 1 : f > 19300 ? lo : 1 + (lo - 1) * (f - 18900) / 400);
    for (let n = 0; n < M; n++) {
      let s = g(0);
      for (let k = 1; k <= c; k++) s += 2 * g(k * FS / M) * Math.cos(2 * Math.PI * k * (n - c) / M);
      h[n] = s / M * (0.54 - 0.46 * Math.cos(2 * Math.PI * n / (M - 1)));
    }
    return h;
  })();
  const filt = f => { const y = new Float32Array(f.length); for (let n = 0; n < f.length; n++) { let a = 0; for (let k = 0; k < shelf.length && k <= n; k++) a += shelf[k] * f[n - k]; y[n] = a; } return y; };
  const chans = {
    '白色雑音': { snrs: [0, 2, 4, 6, 8, 10, 12, 14], taps: () => null },
    '室内(拡散残響 約 −6dB)': { snrs: [4, 6, 8, 10, 12, 14, 16, 20], taps: () => [[0, 1], [37, 0.55], [130, -0.35], [260, 0.2], ...reverbTaps(0.03, 0.2)] },
    '高域 −8dB + 反射・残響': { snrs: [4, 6, 8, 10, 12, 14, 16, 20], taps: () => [[0, 1], [192, 0.5], [432, -0.35], ...reverbTaps(0.04, 0.12)], shelf: true },
  };
  const rows = [];
  for (const [chan, c] of Object.entries(chans)) for (let prof = 0; prof < 2; prof++) for (let mode = 0; mode < 3; mode++) for (const snr of c.snrs) for (let i = 0; i < N; i++) {
    const bytes = randBytes(227);                    // 1パケットちょうど(237 バイトのフレーム)
    const frames = c.shelf ? txFrames(bytes, mode, prof).map(filt) : null;
    const r = runOnce({ bytes, mode, prof, snr, taps: c.taps(), eps: (i % 3 - 1) * 50e-6, frames });
    const ev = r.events.find(e => e.type === 'frame' || e.type === 'error');
    if (ev) rows.push({ chan, prof, mode, ok: r.ok, snr: ev.snr, esnr: ev.esnr });
  }
  const bins = [2, 4, 6, 8, 10, 12, 14, 16];
  for (const key of ['esnr', 'snr']) {
    console.log(`== ${key === 'esnr' ? '実効SNR' : '全体の SNR'}(受信側が測った値)ごとの、満杯のパケットが届いた割合(3種類の通信路をまとめて、各${N}回)`);
    for (let prof = 0; prof < 2; prof++) for (let mode = 0; mode < 3; mode++) {
      const cells = bins.slice(0, -1).map((b, i) => {
        const a = rows.filter(x => x.prof === prof && x.mode === mode && x[key] >= b && x[key] < bins[i + 1]);
        return `${b}〜:${a.filter(x => x.ok).length}/${a.length}`;
      });
      console.log(`${PN[prof]} ${Modem.MODES[mode].name}: ${cells.join('  ')}`);
    }
  }
}
if (which === 'modesweep') {
  // 双方向・固定モードで 2000 バイトを送り、送達確認までの時間を比べる(どの実効SNR で速いモードに切り替えると得か)
  //   node tools/sim.js modesweep [モード 0〜2(省略で全部)]
  const modes = process.argv[3] !== undefined ? [+process.argv[3]] : [0, 1, 2], N = 4;
  const room = () => [[0, 1], [37, 0.55], [130, -0.35], [260, 0.2], ...reverbTaps(0.03, 0.2)];
  console.log(`== 双方向・固定モード(2000バイト、長シンボル、各${N}回): 届いた数・平均時間・再送パケット数の平均 / 受信側が知らせた実効SNR の平均`);
  for (const [name, c] of [...[3, 5, 7, 9, 11].map(s => [`AWGN ${s}dB`, { snr: s }]), ...[9, 11, 13].map(s => [`室内 ${s}dB・60ppm`, { snr: s, eps: 60e-6, room: true }])]) {
    const cells = modes.map(mode => {
      const rs = Array.from({ length: N }, () => {
        const ch = { snr: c.snr, eps: c.eps || 0, taps: c.room ? room() : null };
        const r = duplexRun({ msgs: [{ from: 'A', at: 0.5, bytes: randBytes(2000), mode, prof: 0 }], ab: ch, ba: ch, maxT: 300 });
        const snrs = r.ev.A.filter(e => e.type === 'txstatus').map(e => e.snr);
        return { ...r.res[0], esnr: snrs.length ? snrs.reduce((a, b) => a + b) / snrs.length : NaN };
      });
      const ok = rs.filter(x => x.delivered && x.received), avg = a => a.reduce((p, x) => p + x, 0) / a.length;
      return `${Modem.MODES[mode].name} ${ok.length}/${N}${ok.length ? ` ${avg(ok.map(x => x.elapsed)).toFixed(1)}秒 再送${avg(ok.map(x => x.retrans)).toFixed(1)}` : ''} / ${avg(rs.map(x => x.esnr)).toFixed(1)}dB`;
    });
    console.log(`${name}: ${cells.join('  |  ')}`);
  }
}

/* ---- 圧縮。CompressionStream(非同期)を使うので、ほかの項目がすべて終わってから実行する ---- */
if (which === 'all' || which === 'compress') (async () => {
  console.log('== 圧縮(機能確認)');
  let pass = 0, fail = 0;
  const check = (name, cond, info = '') => { if (cond) pass++; else fail++; console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${info ? ' ' + info : ''}`); };
  const same = (a, b) => Buffer.from(a).equals(Buffer.from(b));
  const deflate = async b => new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
  const zipped = (z, more = []) => Uint8Array.from([Modem.ZIP_MARK, ...z, ...more]);
  const jp = enc(Array.from({ length: 40 }, (_, i) => `${i + 1}. 超音波で送る日本語の文です。圧縮の試験をしています。`).join('\n'));
  const csv = enc(Array.from({ length: 150 }, (_, i) => `2026-12-09T10:${String(i % 60).padStart(2, '0')}:00,${(20 + Math.sin(i) * 3).toFixed(2)}`).join('\n'));
  {
    const m = await Modem.packMessage(jp), u = await Modem.unpackMessage(m);
    const f = Modem.encodeFile('温度.csv', csv), fm = await Modem.packMessage(f), fu = await Modem.unpackMessage(fm), fc = fu.content && Modem.decodeContent(fu.content);
    check('縮む文とファイルは 0xFE + deflate-raw にし、展開すると元に戻る', m[0] === 0xfe && m.length < jp.length && u.packed === m.length && same(u.content, jp)
      && fm[0] === 0xfe && fc.kind === 'file' && fc.name === '温度.csv' && same(fc.data, csv),
      `文 ${jp.length} → ${m.length} バイト / ファイル ${f.length} → ${fm.length} バイト`);
  }
  {
    const cases = [enc('こんにちは'), enc('A'), randBytes(2000), Modem.encodeFile('空.txt', new Uint8Array(0))];
    const out = await Promise.all(cases.map(c => Modem.packMessage(c)));
    const back = await Promise.all(cases.map(c => Modem.unpackMessage(c)));
    check('縮まないもの(短文・乱数・空のファイル)は圧縮せずにそのまま送り、受信側もそのまま読む',
      out.every((m, i) => m === cases[i]) && back.every((u, i) => u.packed === 0 && u.content === cases[i]));
  }
  {
    const atMax = await Modem.packMessage(new Uint8Array(Modem.MAX_CONTENT).fill(0x41));
    const bomb = await Modem.packMessage(new Uint8Array(Modem.MAX_CONTENT + 1));
    const t0 = Date.now(), ub = await Modem.unpackMessage(bomb), ms = Date.now() - t0, ua = await Modem.unpackMessage(atMax);
    check(`展開した大きさが上限(${Modem.MAX_CONTENT} バイト)を超える圧縮爆弾は打ち切る。上限ちょうどは展開できる`,
      /大きすぎる/.test(ub.error || '') && ua.content && ua.content.length === Modem.MAX_CONTENT, `爆弾 ${bomb.length} バイト・${ms}ms`);
  }
  {
    const m = await Modem.packMessage(jp);
    const bad = [
      ['壊れたデータ', Uint8Array.of(0xfe, 1, 2, 3, 4)],
      ['途中で切れたデータ', m.subarray(0, m.length - 3)],
      ['空の中身', zipped(await deflate(new Uint8Array(0)))],
      ['二重の圧縮', zipped(await deflate(m))],
    ];
    const res = await Promise.all(bad.map(([, b]) => Modem.unpackMessage(b)));
    check('壊れた・途中で切れた圧縮データ、空の中身、二重の圧縮は誤りにする', res.every(u => /圧縮データが不正/.test(u.error || '')),
      bad.map(([n], i) => `${n}: ${res[i].error || 'OK'}`).join(' / '));
  }
  // 通信路を通す: 片方向と双方向で、圧縮したメッセージを届けて展開する
  {
    const m = await Modem.packMessage(jp);
    const r = runOnce({ bytes: m, mode: 1, prof: 0, snr: 15 }), u = r.msg && await Modem.unpackMessage(r.msg.bytes);
    check(`片方向: 圧縮した文(${jp.length} → ${m.length} バイト)を届けて展開`, r.ok && u && same(u.content, jp), `${r.pkts}/${r.nFrames} パケット`);
  }
  {
    const f = Modem.encodeFile('温度.csv', csv), m = await Modem.packMessage(f);
    const r = duplexRun({ msgs: [{ from: 'A', at: 0.5, bytes: m }], ab: { snr: 15, drop: i => i.kind === 'data' && i.seq === 1 && i.n === 1 }, ba: { snr: 15 }, maxT: 60 });
    const x = r.res[0], ev = r.ev.B.find(e => e.type === 'message'), u = ev && await Modem.unpackMessage(ev.bytes), c = u && u.content && Modem.decodeContent(u.content);
    check(`双方向: 圧縮したファイル(${f.length} → ${m.length} バイト)を、欠けたパケットを再送して届けて展開`,
      x.delivered && x.received && c && c.kind === 'file' && same(c.data, csv) && x.retrans >= 1, `${x.elapsed !== null ? x.elapsed.toFixed(1) + '秒' : '-'}・再送 ${x.retrans}`);
  }
  console.log(`compress: ${pass} 合格 / ${fail} 不合格`);
  if (fail) process.exitCode = 1;
})();
