// ヘッドレス Chromium でページを操作し、送受信を確かめる。使い方は tools/README.md
//   node tools/e2e.js <digital|acoustic|long|long-acoustic|guard|abort|file|compress|duplex|ui> [減衰] [雑音] [画面.png]
const { chromium } = require('playwright');
const fs = require('fs');
const crypto = require('crypto');
const URL = process.env.E2E_URL || 'http://localhost:8765/ultrasonic-transfer.html';
const scenario = process.argv[2] || 'digital';
// 音の経路: digital(デジタルループバック)か acoustic(擬似音響)
const channel = scenario === 'long' ? 'digital' : scenario === 'long-acoustic' ? 'acoustic' : scenario;
const num = i => (process.argv[i] && !process.argv[i].endsWith('.png') ? +process.argv[i] : null);

/** 複数パケットを試すための、圧縮で縮みにくい長文(乱数で選んだ漢字) */
function noisyText(lines, perLine, seed) {
  let x = seed;
  const rnd = () => (x = (Math.imul(x, 1103515245) + 12345) >>> 0) / 4294967296;
  return Array.from({ length: lines }, (_, i) => `${i + 1}行目: ` +
    Array.from({ length: perLine }, () => String.fromCodePoint(0x4e00 + Math.floor(rnd() * 0x5000))).join('')).join('\n');
}
const TEXTS = scenario.startsWith('long')
  ? [noisyText(30, 24, 1)]      // 2480 バイト → 圧縮して 1737 バイト = 8 パケット
  : [
    'こんにちは、超音波通信のテストです。Hello!',
    'A',
    '日本語テキスト🎵 123 — 句読点、「かぎ括弧」も。',
  ];

(async () => {
  const browser = await chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
    // C ロケールでは、日本語のファイル名が「download」に置き換わる
    env: { ...process.env, LANG: process.env.LANG || 'C.UTF-8' },
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(URL);

  const pick = (name, v) => page.evaluate(([name, v]) => {
    const r = document.querySelector(`input[name=${name}][value="${v}"]`);
    r.checked = true; r.dispatchEvent(new Event('input', { bubbles: true }));
  }, [name, v]);
  const lastLog = () => page.evaluate(() => {
    const li = document.querySelector('#log li');
    return { cls: li.className, msg: li.querySelector('.msg').textContent, meta: li.querySelector('.meta')?.textContent || '' };
  });
  const logCount = () => page.evaluate(() => document.querySelectorAll('#log li').length);

  if (scenario === 'duplex') {
    await duplexTest(page, pick, { atten: num(3), noise: num(4) });
    return finish(browser, page, errors);
  }
  if (scenario === 'file') {
    await fileTest(page, pick, lastLog, errors);
    return finish(browser, page, errors);
  }
  if (scenario === 'compress') {
    await compressTest(page, pick, lastLog);
    return finish(browser, page, errors);
  }
  if (scenario === 'ui') {
    await uiTest(page, pick);
    return finish(browser, page, errors);
  }
  await pick('link', 0);                          // 以下は片方向で試す
  if (channel === 'digital' || channel === 'guard' || channel === 'abort') {
    if (scenario !== 'guard') await page.check('#digiLoop');
  } else {
    await page.click('#rxBtn'); await page.waitForTimeout(300); await page.click('#rxBtn');
    await page.evaluate(opts => {
      const ctx = S.ctx;
      const delay = ctx.createDelay(1); delay.delayTime.value = 0.037;
      const shelf = ctx.createBiquadFilter(); shelf.type = 'highshelf'; shelf.frequency.value = 19100; shelf.gain.value = -8;
      const atten = ctx.createGain(); atten.gain.value = opts.atten;
      // 残響: 直接波 + 反射(4ms, 9ms) + 指数減衰拡散音(時定数40ms)
      const len = Math.round(0.4 * ctx.sampleRate);
      const ir = ctx.createBuffer(1, len, ctx.sampleRate), d = ir.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.exp(-i / (0.04 * ctx.sampleRate)) * 0.03;
      d[0] = 1; d[192] += 0.5; d[432] -= 0.35;
      const conv = ctx.createConvolver(); conv.normalize = false; conv.buffer = ir;
      S.txOut.connect(delay).connect(shelf).connect(conv).connect(atten).connect(S.rxIn);
      const nb = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate), nd = nb.getChannelData(0);
      for (let i = 0; i < nd.length; i++) nd[i] = (Math.random() * 2 - 1) * opts.noise;
      const ns = ctx.createBufferSource(); ns.buffer = nb; ns.loop = true; ns.connect(S.rxIn); ns.start();
    }, { atten: +(process.argv[3] || 0.05), noise: +(process.argv[4] || 0.02) });
  }

  await page.click('#rxBtn');
  await page.waitForTimeout(500);
  // ダミーマイクのビープ音は、倍音が 18〜20kHz に入るので切り離す
  if (channel === 'acoustic' && !process.env.KEEP_MIC) await page.evaluate(() => { if (S.micSrc) S.micSrc.disconnect(); });
  // 受信器のイベントを記録する(abort の判定用)
  await page.evaluate(() => {
    const orig = receiver.onEvent;
    window.__ev = [];
    receiver.onEvent = ev => { if (ev.type !== 'rho' && ev.type !== 'progress') window.__ev.push(ev.type); orig(ev); };
  });

  if (scenario === 'guard') {
    // 自己受信 OFF なら、デジタルループバックでも受信しない
    await page.check('#digiLoop');
    await page.uncheck('#selfRx');
    const n0 = await logCount();
    await page.fill('#txText', 'guard test');
    await clickSend(page);
    await page.waitForFunction(() => !S.sending, null, { timeout: 60000, polling: 100 });
    await page.waitForTimeout(800);
    const n1 = await logCount();
    const l = await lastLog();
    console.log(n1 === n0 + 1 && l.cls.includes('tx') ? 'PASS guard (自己受信を無視)' : `FAIL guard ${JSON.stringify(l)}`);
  } else if (scenario === 'abort') {
    // 4 パケット(約 10 秒)のうち、1 パケット目の途中で中止する
    await pick('prof', 0); await pick('mode', 0);
    await page.fill('#txText', noisyText(14, 20, 5));
    await clickSend(page);
    await page.waitForTimeout(1500);
    await page.click('#sendBtn');                // 送信中止
    await page.waitForTimeout(11000);            // 残りのパケットが鳴れば、同期が増える
    const st = await page.evaluate(() => ({ sending: !!S.sending, rx: receiver.state, btn: els.sendBtn.textContent,
      syncs: window.__ev.filter(t => t === 'sync').length, events: window.__ev.join(',') }));
    const items = await page.evaluate(() => [...document.querySelectorAll('#log li')].slice(0, 3).map(li => li.className + ':' + li.querySelector('.msg').textContent.slice(0, 20) + ' ' + (li.querySelector('.meta')?.textContent || '').slice(0, 40)));
    console.log(!st.sending && st.btn === '送信' && st.syncs === 1 ? 'PASS abort' : 'FAIL abort', JSON.stringify(st), JSON.stringify(items));
  } else {
    let ok = 0, n = 0;
    for (let prof = 0; prof < 2; prof++) {
      for (let mode = 0; mode < 3; mode++) {
        await pick('prof', prof); await pick('mode', mode);
        for (const t of TEXTS) {
          n++;
          await page.fill('#txText', t);
          await page.waitForFunction(() => !/圧縮中/.test(els.txInfo.textContent), null, { timeout: 10000, polling: 20 });
          const info = await page.textContent('#txInfo');
          await clickSend(page);
          const t0 = Date.now();
          await page.waitForFunction(() => !S.sending, null, { timeout: 120000, polling: 50 });
          const tEnd = Date.now();
          // 送信の終わりから、ログに結果が出るまでの遅延
          await page.waitForFunction(() => { const li = document.querySelector('#log li'); return li && !li.className.includes('tx'); }, null, { timeout: 3000, polling: 20 }).catch(() => {});
          const lat = Date.now() - tEnd;
          // 途中のパケットのエラーが先にログに出るので、メッセージの結果が出るまで待つ
          await page.waitForFunction(() => !S.rxMsg && receiver.state === 'search', null, { timeout: 8000, polling: 50 }).catch(() => {});
          const l = await lastLog();
          const pass = l.cls.includes('rx') && l.msg === t;
          if (pass) ok++;
          console.log(pass ? 'PASS' : 'FAIL', `prof${prof} mode${mode}`, `[${info}]`, `tx ${(tEnd - t0)}ms 遅延${lat}ms`, pass ? '' : JSON.stringify(l.msg.slice(0, 80)), '|', l.meta);
        }
      }
    }
    console.log(`${scenario}: ${ok}/${n}`);
  }
  await finish(browser, page, errors);
})();

/** 送信ボタンを押し、送信が始まるまで待つ(圧縮の分だけ間がある) */
async function clickSend(page) {
  const n0 = await page.evaluate(() => document.querySelectorAll('#log li.tx').length);
  await page.click('#sendBtn');
  await page.waitForFunction(n0 => S.sending || S.dtx || document.querySelectorAll('#log li.tx').length > n0, n0, { timeout: 10000, polling: 20 });
}

async function finish(browser, page, errors) {
  const shot = process.argv[process.argv.length - 1];
  if (shot.endsWith('.png')) {
    await page.waitForTimeout(300);
    await page.screenshot({ path: shot, fullPage: true });
  }
  if (errors.length) console.log('ERRORS:', errors);
  await browser.close();
}

/* ==========================================================================
 *  双方向: ページ(局 A)の中に、Receiver と Link だけの相手局 B を作る
 *    A(S.txOut)→ 通信路 → B(AudioWorklet)
 *    B(AudioBufferSource)→ 通信路 → A(S.rxIn)
 * ========================================================================== */
async function duplexTest(page, pick, { atten, noise }) {
  const acoustic = atten !== null;
  await pick('link', 1); await pick('mode', 'auto');
  await page.click('#rxBtn');
  await page.waitForFunction(() => S.listening, null, { timeout: 5000 });
  await page.evaluate(() => { if (S.micSrc) S.micSrc.disconnect(); });
  await page.evaluate(({ acoustic, atten, noise }) => {
    const ctx = S.ctx, sr = ctx.sampleRate;
    // 擬似音響: 遅延 37ms → 19.1kHz 以上 −8dB → 反射と拡散残響 → 減衰 → 雑音
    const channel = (dst, seed) => {
      if (!acoustic) { const g = ctx.createGain(); g.connect(dst); return g; }
      const delay = ctx.createDelay(1); delay.delayTime.value = 0.037;
      const shelf = ctx.createBiquadFilter(); shelf.type = 'highshelf'; shelf.frequency.value = 19100; shelf.gain.value = -8;
      const len = Math.round(0.4 * sr), ir = ctx.createBuffer(1, len, sr), d = ir.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.exp(-i / (0.04 * sr)) * 0.03;
      d[0] = 1; d[192] += 0.5; d[432] -= 0.35;
      const conv = ctx.createConvolver(); conv.normalize = false; conv.buffer = ir;
      const g = ctx.createGain(); g.gain.value = atten;
      delay.connect(shelf).connect(conv).connect(g).connect(dst);
      const nb = ctx.createBuffer(1, sr * 2, sr), nd = nb.getChannelData(0);
      for (let i = 0; i < nd.length; i++) nd[i] = (Math.random() * 2 - 1) * noise;
      const ns = ctx.createBufferSource(); ns.buffer = nb; ns.loop = true; ns.connect(dst); ns.start(ctx.currentTime + seed * 0.37);
      return delay;
    };
    const capB = new AudioWorkletNode(ctx, 'modem-capture', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit' });
    capB.connect(S.sink);
    S.txOut.connect(channel(capB, 1));                // A → B
    const outB = ctx.createGain(); outB.gain.value = 0.5;
    outB.connect(channel(S.rxIn, 2));                 // B → A
    const B = window.__B = { ev: [], dropSync: 0, syncs: 0, muteUntil: -1 };
    const rx = new Modem.Receiver(ev => {
      if (ev.type === 'rho' || ev.type === 'progress') return;
      if (ev.type === 'sync' && ++B.syncs === B.dropSync) B.muteUntil = ev.at + 0.6 * sr;   // このフレームを失わせる
      B.ev.push({ type: ev.type, ok: ev.ok, l2: ev.l2 && { type: ev.l2.type, seq: ev.l2.seq }, esnr: ev.esnr });
      lb.onRx(ev);
    });
    const lb = B.link = new Modem.Link({
      newId: () => crypto.getRandomValues(new Uint16Array(1))[0],
      onEvent: ev => {
        if (ev.type !== 'message') { B.ev.push({ ...ev, bytes: undefined }); return; }
        Modem.unpackMessage(ev.bytes).then(u => B.ev.push({ type: 'message', ok: ev.ok && !u.error, id: ev.id, packed: u.packed, bytes: u.content,
          text: u.content ? new TextDecoder().decode(u.content) : null }));
      },
      transmit: (frames, at) => {
        const f0 = Math.max(Math.ceil(at), Math.ceil((ctx.currentTime + 0.05) * sr));
        let t = f0;
        for (const f of frames) {
          const w = Modem.buildFrame(f.bytes, f.mode, f.prof, Modem.LINK_VER), buf = ctx.createBuffer(1, w.length, sr);
          buf.copyToChannel(w, 0);
          const src = ctx.createBufferSource(); src.buffer = buf; src.connect(outB); src.start(t / sr);
          t += w.length + Modem.PKT_GAP;
        }
        return f0;
      },
    });
    rx.isGuarded = fr => lb.isOwn(fr);
    capB.port.onmessage = e => {
      const d = e.data.data;
      if (e.data.frame < B.muteUntil) d.fill(0);
      rx.push(d, e.data.frame);
      lb.tick(rx.frameOf(rx.wpos));
    };
    capB.port.postMessage({ active: true });
    // A のリンクのイベントも記録する
    window.__A = [];
    const hostA = link.host, origA = hostA.onEvent;
    hostA.onEvent = ev => { window.__A.push({ type: ev.type, data: ev.data, poll: ev.poll, modes: ev.modes, missing: ev.missing, reason: ev.reason, retrans: ev.retrans, dur: ev.dur }); origA(ev); };
  }, { acoustic, atten, noise });

  const LONG = noisyText(30, 24, 1);                 // 8 パケット
  let ok = 0, n = 0;
  const result = (pass, name, info) => { n++; if (pass) ok++; console.log(pass ? 'PASS' : 'FAIL', name, info); };
  const logs = () => page.evaluate(() => [...document.querySelectorAll('#log li')].map(li => ({ cls: li.className.replace('log-item ', ''), msg: li.querySelector('.msg').textContent, meta: li.querySelector('.meta')?.textContent || '' })));

  // 1) A → B: 長文。デジタルでは、B に2つ目のフレームを聞き逃させる
  for (const prof of [0, 1]) {
    await pick('prof', prof);
    await page.evaluate(drop => { __B.ev = []; __B.syncs = 0; __B.dropSync = drop; __A.length = 0; }, acoustic ? 0 : 2);
    const n0 = (await logs()).length;
    await page.fill('#txText', LONG);
    const t0 = Date.now();
    await clickSend(page);
    await page.waitForFunction(() => !S.dtx, null, { timeout: 240000, polling: 200 });
    const sec = (Date.now() - t0) / 1000;
    await page.waitForTimeout(1500);
    const st = await page.evaluate(() => ({ msgs: __B.ev.filter(e => e.type === 'message'), A: __A }));
    const L = (await logs()).slice(0, (await logs()).length - n0);
    const ack = L.find(l => l.cls === 'ack'), fail = L.find(l => l.cls === 'txerr');
    const got = st.msgs.length === 1 && st.msgs[0].ok && st.msgs[0].text === LONG && st.msgs[0].packed > 0;
    const re = st.A.filter(e => e.type === 'turn').map(e => e.poll ? 'P' : e.data.map(s => s + 1).join('.')).join(' | ');
    const nack = L.some(l => l.msg.startsWith('再送要求を受信'));
    const shown = /^届きました/.test(await page.textContent('#txState'));
    result(!!ack && got && shown && (acoustic || nack), `A→B 長文・${prof ? '短' : '長'}シンボル・自動`, `${sec.toFixed(1)}秒 / 送った番: ${re} / ` +
      `${ack ? ack.meta : fail ? 'FAIL: ' + fail.meta : '結果なし'}`);
  }
  // 2) B → A: 返信
  {
    const text = '相手局からの返信です。日本語🎵と English。';
    await page.evaluate(t => { __B.ev = []; __B.link.send(new TextEncoder().encode(t), { mode: 'auto', prof: 1 }); }, text);
    await page.waitForFunction(() => __B.ev.some(e => e.type === 'delivered' || e.type === 'txfail'), null, { timeout: 60000, polling: 200 }).catch(() => {});
    await page.waitForTimeout(500);
    const d = await page.evaluate(() => __B.ev.find(e => e.type === 'delivered' || e.type === 'txfail'));
    const rx = (await logs()).find(l => l.cls === 'rx');
    result(d && d.type === 'delivered' && rx && rx.msg === text, 'B→A 返信', `${d ? d.type + ' ' + (d.dur || 0).toFixed(1) + '秒' : '結果なし'} | ${rx ? rx.meta : ''}`);
  }
  // 3) 送信中止: 以後は何も送らない
  {
    await page.evaluate(() => { __A.length = 0; __B.dropSync = 0; });
    await page.fill('#txText', noisyText(60, 24, 9));   // 16 パケット
    await page.click('#sendBtn');
    await page.waitForFunction(() => S.linkPlayer, null, { timeout: 10000, polling: 50 });
    await page.waitForTimeout(1500);
    await page.click('#sendBtn');
    const turns0 = await page.evaluate(() => __A.filter(e => e.type === 'turn').length);
    await page.waitForTimeout(8000);
    const st = await page.evaluate(() => ({ dtx: !!S.dtx, playing: !!S.linkPlayer, btn: els.sendBtn.textContent, turns: __A.filter(e => e.type === 'turn').length, fail: __A.find(e => e.type === 'txfail') }));
    result(!st.dtx && !st.playing && st.btn === '送信' && st.turns === turns0 && st.fail, '送信中止', JSON.stringify(st));
  }
  // 4) A → B: ファイル
  {
    const name = '双方向の試験データ.bin', data = crypto.randomBytes(1000);
    await page.evaluate(() => { __B.ev = []; __B.dropSync = 0; __A.length = 0; });
    await page.setInputFiles('#fileInput', { name, mimeType: 'application/octet-stream', buffer: data });
    const n0 = (await logs()).length;
    await page.click('#sendBtn');
    await page.waitForFunction(() => S.dtx, null, { timeout: 10000, polling: 50 });
    await page.waitForFunction(() => !S.dtx, null, { timeout: 120000, polling: 200 });
    await page.waitForTimeout(500);
    const got = await page.evaluate(() => __B.ev.filter(e => e.type === 'message').map(e => {
      const c = Modem.decodeContent(e.bytes);
      return { ok: e.ok, kind: c.kind, name: c.name, data: c.data ? [...c.data] : null };
    }));
    const L = (await logs()).slice(0, (await logs()).length - n0), ack = L.find(l => l.cls === 'ack');
    const tx = L.find(l => l.cls === 'tx');
    const pass = !!ack && got.length === 1 && got[0].kind === 'file' && got[0].name === name && Buffer.from(got[0].data).equals(data)
      && tx && tx.msg.includes(name);
    result(pass, 'A→B ファイル(1000 バイト)', `${ack ? ack.meta : JSON.stringify(L.slice(0, 2))} / B: ${got.map(g => `${g.kind} ${g.name} ${g.data && g.data.length}B`).join(', ')}`);
    await page.click('#fileClear');
  }
  // 5) B → A: ファイル
  {
    const name = '相手局からのファイル.dat', data = crypto.randomBytes(800);
    await page.evaluate(([name, d]) => { __B.ev = []; __B.link.send(Modem.encodeFile(name, Uint8Array.from(d)), { mode: 'auto', prof: 0 }); }, [name, [...data]]);
    await page.waitForFunction(() => __B.ev.some(e => e.type === 'delivered' || e.type === 'txfail'), null, { timeout: 60000, polling: 200 }).catch(() => {});
    await page.waitForTimeout(500);
    const d = await page.evaluate(() => __B.ev.find(e => e.type === 'delivered' || e.type === 'txfail'));
    const rx = (await logs()).find(l => l.cls === 'rx');
    const dl = rx && rx.msg.includes(name) ? await download(page, '#log li.rx a.dl') : null;
    result(d && d.type === 'delivered' && dl && dl.name === name && dl.bytes.equals(data), 'B→A ファイル(800 バイト)',
      `${d ? d.type + ' ' + (d.dur || 0).toFixed(1) + '秒' : '結果なし'} | ${rx ? rx.msg + ' | ' + rx.meta : ''} | 保存 ${dl ? `${dl.name} ${dl.bytes.length}B` : 'なし'}`);
  }
  console.log(`duplex${acoustic ? `(擬似音響 ${atten} / ${noise})` : ''}: ${ok}/${n}`);
}

/** ログのダウンロードリンクから保存し、名前と中身を返す */
async function download(page, sel) {
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 5000 }), page.click(sel)]);
  return { name: dl.suggestedFilename(), bytes: fs.readFileSync(await dl.path()) };
}

/* ==========================================================================
 *  ファイルの送受信(片方向・デジタルループバック)
 * ========================================================================== */
async function fileTest(page, pick, lastLog, errors) {
  await pick('link', 0);
  await page.check('#digiLoop');
  await page.click('#rxBtn');
  await page.waitForFunction(() => S.listening, null, { timeout: 5000 });
  let ok = 0, n = 0;
  const result = (pass, name, info) => { n++; if (pass) ok++; console.log(pass ? 'PASS' : 'FAIL', name, info); };
  const txCount = () => page.evaluate(() => document.querySelectorAll('#log li.tx').length);
  /** 送信し、受信の結果がログに出るまで待つ */
  const sendAndWait = async act => {
    const n0 = await txCount();
    await act();
    await page.waitForFunction(n0 => document.querySelectorAll('#log li.tx').length > n0, n0, { timeout: 10000, polling: 50 });
    await page.waitForFunction(() => !S.sending, null, { timeout: 120000, polling: 50 });
    await page.waitForFunction(() => { const li = document.querySelector('#log li'); return li && !li.className.includes('tx'); }, null, { timeout: 3000, polling: 20 }).catch(() => {});
    await page.waitForFunction(() => !S.rxMsg && receiver.state === 'search', null, { timeout: 8000, polling: 50 }).catch(() => {});
  };
  const CASES = [
    { name: '測定データ 2026-12.bin', size: 1500, prof: 0, mode: 2 },                       // 7 パケット
    { name: 'empty.txt', size: 0, prof: 1, mode: 1, ctrlEnter: true },                      // 0 バイト
    { name: '請求書\u202efdp.exe', size: 300, prof: 0, mode: 0, expect: '請求書_fdp.exe' }, // 拡張子の偽装
  ];
  for (const c of CASES) {
    await pick('prof', c.prof); await pick('mode', c.mode);
    const data = crypto.randomBytes(c.size), want = c.expect || c.name;
    await page.setInputFiles('#fileInput', { name: c.name, mimeType: 'application/octet-stream', buffer: data });
    const ui = await page.evaluate(() => ({ disabled: els.txText.disabled, chip: !els.fileChip.hidden, name: els.fileName.textContent, info: els.txInfo.textContent }));
    await sendAndWait(async () => {
      if (c.ctrlEnter) { await page.focus('#fileClear'); await page.keyboard.press('Control+Enter'); }
      else await page.click('#sendBtn');
    });
    const l = await lastLog();
    const link = await page.evaluate(() => { const a = document.querySelector('#log li a.dl'); return a && { href: a.href, download: a.download, name: a.closest('li').querySelector('.fname').textContent }; });
    const dl = l.cls.includes('rx') && link ? await download(page, '#log li:first-child a.dl') : null;
    const still = await page.evaluate(() => !els.fileChip.hidden && els.txText.disabled);
    const pass = ui.disabled && ui.chip && ui.name === c.name && l.cls.includes('rx') && link
      && link.href.startsWith('blob:') && link.name === want && link.download === want && dl && dl.name === want && dl.bytes.equals(data) && still;
    result(pass, `prof${c.prof} mode${c.mode} ${JSON.stringify(c.name)} ${c.size}B${c.ctrlEnter ? '(Ctrl+Enter)' : ''}`,
      `[${ui.info}] → ${JSON.stringify(l.msg)} | 保存 ${dl ? `${dl.name} ${dl.bytes.length}B` : 'なし'} | ${l.meta}`);
  }
  // 選択を解除すると、テキストを送る状態に戻る
  {
    await page.click('#fileClear');
    const ui = await page.evaluate(() => ({ disabled: els.txText.disabled, chip: !els.fileChip.hidden, file: !!S.txFile }));
    const text = 'ファイルの後のテキストです。';
    await page.fill('#txText', text);
    await sendAndWait(() => page.click('#sendBtn'));
    const l = await lastLog();
    result(!ui.disabled && !ui.chip && !ui.file && l.cls.includes('rx') && l.msg === text, '選択を解除してテキストを送る', `${JSON.stringify(ui)} → ${JSON.stringify(l.msg)}`);
  }
  // ログをクリアすると、受信したファイルの URL を読めなくなる
  {
    const hrefs = await page.evaluate(() => [...document.querySelectorAll('#log a.dl')].map(a => a.href));
    const readable = () => page.evaluate(hrefs => Promise.all(hrefs.map(h => fetch(h).then(() => true, () => false))), hrefs);
    const e0 = errors.length;
    const before = await readable();
    await page.click('#clearLog');
    const after = await readable();
    await page.waitForTimeout(200);
    // 解放した URL を読んだときのエラーは、想定どおりなので除く
    errors.splice(e0, errors.length - e0, ...errors.slice(e0).filter(e => !/ERR_FILE_NOT_FOUND|URL scheme "blob" is not supported/.test(e)));
    const info = `${hrefs.length} 個中、読めた数 ${before.filter(Boolean).length} → ${after.filter(Boolean).length}`;
    if (hrefs.length && before.every(x => !x)) console.log('SKIP ログのクリアで URL を解放(クリアの前から読めない)', info);
    else result(hrefs.length === CASES.length && before.every(Boolean) && after.every(x => !x), 'ログのクリアで URL を解放', info);
  }
  console.log(`file: ${ok}/${n}`);
}

/* ==========================================================================
 *  圧縮(片方向・デジタルループバック)
 * ========================================================================== */
async function compressTest(page, pick, lastLog) {
  await pick('link', 0); await pick('prof', 0); await pick('mode', 2);
  await page.check('#digiLoop');
  await page.click('#rxBtn');
  await page.waitForFunction(() => S.listening, null, { timeout: 5000 });
  let ok = 0, n = 0;
  const result = (pass, name, info) => { n++; if (pass) ok++; console.log(pass ? 'PASS' : 'FAIL', name, info); };
  const topTx = () => page.evaluate(() => { const li = document.querySelector('#log li.tx'); return li ? li.querySelector('.meta').textContent : ''; });
  /** 送信し、送信欄の表示・送信のログ・受信のログを返す */
  const send = async () => {
    await page.waitForFunction(() => !/圧縮中/.test(els.txInfo.textContent), null, { timeout: 10000, polling: 50 });
    const info = await page.textContent('#txInfo');
    const n0 = await page.evaluate(() => document.querySelectorAll('#log li.tx').length);
    await page.click('#sendBtn');
    await page.waitForFunction(n0 => document.querySelectorAll('#log li.tx').length > n0, n0, { timeout: 10000, polling: 50 });
    await page.waitForFunction(() => !S.sending, null, { timeout: 120000, polling: 50 });
    await page.waitForFunction(() => { const li = document.querySelector('#log li'); return li && !li.className.includes('tx'); }, null, { timeout: 3000, polling: 20 }).catch(() => {});
    await page.waitForFunction(() => !S.rxMsg && receiver.state === 'search', null, { timeout: 8000, polling: 50 }).catch(() => {});
    return { info, tx: await topTx(), rx: await lastLog() };
  };
  // 1) 縮む文
  {
    const t = Array.from({ length: 30 }, (_, i) => `${i + 1}行目: 超音波パケット通信の試験です。ABC`).join('\n');
    await page.fill('#txText', t);
    const r = await send();
    const pass = /1760 バイト → 圧縮 \d+ バイト/.test(r.info) && /・1 パケット/.test(r.info) && /圧縮 1760 →/.test(r.tx)
      && r.rx.cls.includes('rx') && r.rx.msg === t && /圧縮を展開 \d+ → 1760 バイト/.test(r.rx.meta);
    result(pass, '縮む文を1パケットに圧縮', `[${r.info}] | ${r.rx.meta.slice(0, 80)}`);
  }
  // 2) 縮まない文
  {
    const t = 'こんにちは';
    await page.fill('#txText', t);
    const r = await send();
    const pass = !/圧縮/.test(r.info) && !/圧縮/.test(r.tx) && r.rx.msg === t && !/圧縮/.test(r.rx.meta);
    result(pass, '短文は圧縮しない', `[${r.info}] | ${r.rx.meta.slice(0, 60)}`);
  }
  // 3) 縮むファイルと 4) 縮まないファイル
  const csv = Buffer.from(Array.from({ length: 150 }, (_, i) => `2026-12-09T10:${String(i % 60).padStart(2, '0')}:00,${(20 + Math.sin(i) * 3).toFixed(2)},${(55 + Math.cos(i) * 10).toFixed(1)}`).join('\n'));
  for (const [name, data, zipped] of [['温湿度ログ.csv', csv, true], ['乱数.bin', crypto.randomBytes(1500), false]]) {
    await page.setInputFiles('#fileInput', { name, mimeType: 'application/octet-stream', buffer: data });
    const r = await send();
    const dl = r.rx.cls.includes('rx') ? await download(page, '#log li:first-child a.dl') : null;
    const pass = dl && dl.name === name && dl.bytes.equals(data) && (zipped
      ? /→ 圧縮/.test(r.info) && /圧縮を展開/.test(r.rx.meta) : !/圧縮/.test(r.info) && !/圧縮/.test(r.rx.meta));
    result(pass, `${zipped ? '縮む' : '縮まない'}ファイル ${name} ${data.length}B`, `[${r.info}] | 保存 ${dl ? `${dl.name} ${dl.bytes.length}B` : 'なし'}`);
  }
  await page.click('#fileClear');
  // 5) 圧縮爆弾と壊れた圧縮データを、音を通さずに受信の処理へ渡す
  {
    const res = await page.evaluate(async () => {
      const ev = bytes => ({ type: 'message', ok: true, ver: 1, id: 0x1234, total: 1, bytes, len: bytes.length,
        mode: 1, prof: 0, rho: 1, snr: 30, mer: 30, ppm: 0, dur: 1 });
      const out = [];
      const bomb = await Modem.packMessage(new Uint8Array(Modem.MAX_CONTENT + 1));   // 約 15KB に縮む
      for (const b of [bomb, Uint8Array.of(0xfe, 1, 2, 3, 4)]) {
        const n0 = document.querySelectorAll('#log li').length;
        onMessageEvent(ev(b));
        const t0 = performance.now();
        while (document.querySelectorAll('#log li').length === n0 && performance.now() - t0 < 5000) await new Promise(r => setTimeout(r, 20));
        const li = document.querySelector('#log li');
        out.push({ len: b.length, cls: li.className, msg: li.querySelector('.msg').textContent, ms: Math.round(performance.now() - t0) });
      }
      return out;
    });
    const [b, c] = res;
    result(b.cls.includes('err') && /大きすぎる/.test(b.msg), `圧縮爆弾(${b.len} バイト)を打ち切ってエラー`, `${b.ms}ms | ${b.msg}`);
    result(c.cls.includes('err') && /圧縮データが不正/.test(c.msg), '壊れた圧縮データをエラー', c.msg);
  }
  console.log(`compress: ${ok}/${n}`);
}

/* ==========================================================================
 *  画面の動き: 結果と状態が正しく見えるか(スマホの大きさ)
 * ========================================================================== */
async function uiTest(page, pick) {
  await page.setViewportSize({ width: 390, height: 664 });
  await page.reload();                              // 狭い画面では、設定などをたたんで始まる
  let ok = 0, n = 0;
  const result = (pass, name, info) => { n++; if (pass) ok++; console.log(pass ? 'PASS' : 'FAIL', name, info); };
  const text = sel => page.textContent(sel);
  const until = (fn, timeout = 10000) => page.waitForFunction(fn, null, { timeout, polling: 50 }).catch(() => {});
  /** スクロールせずに、全体が見えるか */
  const inView = sel => page.evaluate(sel => {
    const r = document.querySelector(sel).getBoundingClientRect();
    return r.height > 0 && r.top >= 0 && r.bottom <= innerHeight;
  }, sel);
  const setLoop = on => page.evaluate(on => { els.digiLoop.checked = on; syncSettings(); }, on);

  // 1) 受信した文と送信の結果
  {
    const t = '会議室は3階です。資料は https://example.com/report にあります。';
    await pick('link', 0); await pick('mode', 2); await setLoop(true);
    await page.click('#rxBtn');
    await until(() => S.listening);
    await page.evaluate(() => { if (S.micSrc) S.micSrc.disconnect(); });
    await page.fill('#txText', t);
    await clickSend(page);
    await until(() => !S.sending && document.querySelector('#log li.rx'));
    const rx = await text('#log li.rx .msg'), tx = await text('#txState');
    result(rx === t && tx === '送信しました' && await inView('#log li.rx .msg') && await inView('#txState'), '結果が画面に入る', `「${tx}」、受信「${rx}」`);
  }
  // 2) 相手がいない
  {
    await setLoop(false); await pick('link', 1);
    await page.click('#sendBtn');
    const t0 = Date.now();
    await until(() => /応答がありません/.test(els.txState.textContent));
    const sec = (Date.now() - t0) / 1000, a = await text('#txState');
    await page.click('#sendBtn');                  // 送信中止
    const b = await text('#txState');
    result(/応答がありません/.test(a) && b === '送信を中止しました', '応答がないことを知らせる', `${sec.toFixed(1)}秒で「${a}」→「${b}」`);
  }
  // 3) 音声の停止と、マイクの切断
  {
    await page.evaluate(() => S.ctx.suspend()); await until(() => els.rxStatus.textContent !== '待ち受け中');
    const a = await text('#rxStatus');
    await page.evaluate(() => S.ctx.resume()); await until(() => els.rxStatus.textContent === '待ち受け中');
    const b = await text('#rxStatus');
    await page.evaluate(() => S.mic.getAudioTracks()[0].dispatchEvent(new Event('ended')));
    const c = await text('#rxStatus'), notice = await text('#micNotice');
    result(a === '音声が止まっています' && b === '待ち受け中' && c === '停止中' && /切断/.test(notice), '受信の状態が実際と合う', `${a} → ${b} → ${c}「${notice}」`);
  }
  // 4) マイクの拒否
  {
    await page.evaluate(() => { navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('拒否', 'NotAllowedError'); }; });
    await page.click('#sendBtn');
    await until(() => /送信できません/.test(els.txState.textContent));
    const notice = await text('#micNotice'), tx = await text('#txState');
    result(/許可/.test(notice) && /送信できません/.test(tx) && await inView('#micNotice') && await inView('#txState'), 'マイクの拒否を知らせる', `「${notice}」「${tx}」`);
  }
  // 5) 保存していないファイルを残す。設定は再読み込みの後も残る
  {
    const asked = [];
    const onDialog = d => { asked.push(d.type()); d.type() === 'confirm' ? d.dismiss() : d.accept(); };
    page.on('dialog', onDialog);
    const rows = await page.evaluate(() => {
      receiveFile({ name: '受信.bin', data: new Uint8Array(10) }, '');
      for (let i = 0; i < 300; i++) log('info', '試験');
      return els.log.children.length;
    });
    await page.click('#clearLog');                  // 確認を断る
    const kept = await page.locator('#log a.dl').count();
    await pick('prof', 1);
    await page.evaluate(() => { els.vol.value = 80; syncSettings(); });
    await page.reload();
    page.off('dialog', onDialog);
    const c = await page.evaluate(() => ({ prof: cfg.prof, mode: cfg.mode, volume: cfg.volume, vol: els.vol.value, now: els.cfgNow.textContent }));
    result(rows === 200 && kept === 1 && asked.join() === 'confirm,beforeunload', '受信ファイルを残す', `${rows} 行、確認 ${asked.join('・')}`);
    result(c.prof === 1 && c.mode === 2 && c.volume === 0.8 && c.vol === '80', '設定を覚えておく', `${c.now}・音量 ${c.vol}`);
  }
  // 6) キーボードとドロップ
  {
    await page.click('#cfgCard summary');
    await page.focus('input[name=mode]:checked');
    await page.keyboard.press('ArrowLeft');
    const mode = await page.evaluate(() => cfg.mode);
    await page.evaluate(() => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(['x'.repeat(900)], '落とした.txt'));
      for (const type of ['dragover', 'drop']) document.body.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }));
      document.activeElement.blur();
    });
    const name = await text('#fileName');
    await page.keyboard.press('Control+Enter');
    await until(() => S.dtx);
    const sending = await page.evaluate(() => !!S.dtx);
    if (sending) await page.click('#sendBtn');
    result(mode === 1 && name === '落とした.txt' && sending, 'キーボードとドロップで操作する', `モード ${mode}、${name}、Ctrl+Enter で送信 ${sending}`);
  }
  console.log(`ui: ${ok}/${n}`);
}
