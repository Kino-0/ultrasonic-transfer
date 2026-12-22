// ヘッドレスChromiumで、シンボル長×モードの全組み合わせを送受信して検証する
//   node tools/e2e.js digital                  デジタルループバック
//   node tools/e2e.js acoustic [atten] [noise]   擬似音響チャネル(遅延+高域減衰+残響+雑音)
//   node tools/e2e.js long                     デジタルループバックで長文(約1.8KB = 8パケット)
//   node tools/e2e.js long-acoustic [atten] [noise]   擬似音響チャネルで長文
//   node tools/e2e.js guard                    自己受信OFFで自分の送信を無視するか
//   node tools/e2e.js abort                    送信中止(残りのパケットが再生されないこと)
//   node tools/e2e.js file                     ファイルの送受信(デジタルループバック): 選択・送信・ダウンロードリンク・保存した中身
//   node tools/e2e.js compress                 圧縮(デジタルループバック): 縮む文・縮まない文・ファイルの圧縮と展開、圧縮爆弾・壊れた圧縮データの拒否
//   node tools/e2e.js duplex [atten] [noise]    双方向: ページ内に仮想の相手局を作り、再送・送達確認・相手からの受信・中止・ファイルを確かめる
//                                              atten / noise を付けると擬似音響経路(両方向)を通す
//   上の duplex 以外は、通信方式を「片方向」にして試す
//   最後の引数を *.png にすると、終了時の画面を保存する
// 事前にリポジトリ直下で HTTP サーバを起動しておく(例: python3 -m http.server 8765)。
// URL は環境変数 E2E_URL で変更できる。
const { chromium } = require('playwright');
const fs = require('fs');
const crypto = require('crypto');
const URL = process.env.E2E_URL || 'http://localhost:8765/ultrasonic-transfer.html';
const scenario = process.argv[2] || 'digital';
// 音の経路: digital(デジタルループバック)か acoustic(擬似音響経路)。long / long-acoustic は長文を送る
const channel = scenario === 'long' ? 'digital' : scenario === 'long-acoustic' ? 'acoustic' : scenario;
const num = i => (process.argv[i] && !process.argv[i].endsWith('.png') ? +process.argv[i] : null);

/** 圧縮で縮みにくい文(乱数で選んだ漢字。行番号入り)。送る前に圧縮するので、同じ言い回しを繰り返した文は1パケットに縮んでしまう。
    複数パケット・再送・中止を試す長文はこれで作る(圧縮しても元の約7割) */
function noisyText(lines, perLine, seed) {
  let x = seed;
  const rnd = () => (x = (Math.imul(x, 1103515245) + 12345) >>> 0) / 4294967296;
  return Array.from({ length: lines }, (_, i) => `${i + 1}行目: ` +
    Array.from({ length: perLine }, () => String.fromCodePoint(0x4e00 + Math.floor(rnd() * 0x5000))).join('')).join('\n');
}
const TEXTS = scenario.startsWith('long')
  // 行番号入りにして、パケットの順番の取り違えも本文の不一致で分かるようにする。2480 バイト → 圧縮して 1737 バイト = 8パケット
  ? [noisyText(30, 24, 1)]
  : [
    'こんにちは、超音波通信のテストです。Hello!',
    'A',
    '日本語テキスト🎵 123 — 句読点、「かぎ括弧」も。',
  ];

(async () => {
  const browser = await chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
    // Linux の Chromium は保存するファイル名をロケールの文字コードに変換する。C ロケール(ASCII)だと日本語の名前が
    // 「download」に置き換わるので、ファイルの試験のために UTF-8 のロケールで起動する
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
  // Chromium のダミーマイクは周期的にビープ(矩形波)を出し、その倍音が18〜20kHz帯に入るため切り離す
  if (channel === 'acoustic' && !process.env.KEEP_MIC) await page.evaluate(() => { if (S.micSrc) S.micSrc.disconnect(); });
  // 受信器のイベントを記録する(abort で、中止後に同期が増えないことを確かめる)
  await page.evaluate(() => {
    const orig = receiver.onEvent;
    window.__ev = [];
    receiver.onEvent = ev => { if (ev.type !== 'rho' && ev.type !== 'progress') window.__ev.push(ev.type); orig(ev); };
  });

  if (scenario === 'guard') {
    // 自己受信OFF + デジタルループバックON → 何も受信しないこと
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
    // 堅牢・長シンボルで 984 バイト(圧縮して 711 バイト)= 4 パケット(約10秒)。1パケット目の途中で中止する
    await pick('prof', 0); await pick('mode', 0);
    await page.fill('#txText', noisyText(14, 20, 5));
    await clickSend(page);
    await page.waitForTimeout(1500);
    await page.click('#sendBtn');                // 送信中止
    await page.waitForTimeout(11000);            // 残りの3パケットが鳴っていれば同期が増え、最後に「パケット欠落」が出る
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
          await page.waitForFunction(() => !/計算中/.test(els.txInfo.textContent), null, { timeout: 10000, polling: 20 });
          const info = await page.textContent('#txInfo');
          await clickSend(page);
          const t0 = Date.now();
          await page.waitForFunction(() => !S.sending, null, { timeout: 120000, polling: 50 });
          const tEnd = Date.now();
          // 受信ログが出るまでの遅延(送信終了から)
          await page.waitForFunction(() => { const li = document.querySelector('#log li'); return li && !li.className.includes('tx'); }, null, { timeout: 3000, polling: 20 }).catch(() => {});
          const lat = Date.now() - tEnd;
          // 複数パケットでは途中のパケットのエラーが先にログに出るので、組み立ての結果(受信 / パケット欠落)が出るまで待つ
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

/** 送信ボタンを押し、送信が始まるまで待つ。送る前に圧縮するので、押してから送り始めるまでに少し間がある
    (押した直後に「送信中でない」ことを待つと、送り始める前に通ってしまう) */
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
 *  双方向の試験。ページ(局 A)の中に、受信器 + Link だけの仮想の相手局 B を作る。
 *    A の送信音(S.txOut)→ 通信路 A→B → B の取り込み(AudioWorklet)→ B の受信器
 *    B の送信(AudioBufferSource)→ 通信路 B→A → A の受信入力(S.rxIn)
 *  どちらも同じ AudioContext の時計で動く。B は A の送信音だけを、A は B の送信音だけを聞く。
 * ========================================================================== */
async function duplexTest(page, pick, { atten, noise }) {
  const acoustic = atten !== null;
  await pick('link', 1); await pick('mode', 'auto');
  await page.click('#rxBtn');
  await page.waitForFunction(() => S.listening, null, { timeout: 5000 });
  await page.evaluate(() => { if (S.micSrc) S.micSrc.disconnect(); });   // ダミーマイクのビープを入れない
  await page.evaluate(({ acoustic, atten, noise }) => {
    const ctx = S.ctx, sr = ctx.sampleRate;
    // 通信路: 擬似音響なら 遅延37ms → 19.1kHz 以上 −8dB → 反射と拡散残響 → 減衰 → 雑音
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
      // 受け取ったメッセージは、ページと同じく圧縮を展開してから記録する(packed: 圧縮されていたときのメッセージの長さ)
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
    // A(ページ)のリンクのイベントも記録する
    window.__A = [];
    const hostA = link.host, origA = hostA.onEvent;
    hostA.onEvent = ev => { window.__A.push({ type: ev.type, data: ev.data, poll: ev.poll, modes: ev.modes, missing: ev.missing, reason: ev.reason, retrans: ev.retrans, dur: ev.dur }); origA(ev); };
  }, { acoustic, atten, noise });

  const LONG = noisyText(30, 24, 1);                 // 2480 バイト → 圧縮して 1737 バイト = 8パケット
  let ok = 0, n = 0;
  const result = (pass, name, info) => { n++; if (pass) ok++; console.log(pass ? 'PASS' : 'FAIL', name, info); };
  const logs = () => page.evaluate(() => [...document.querySelectorAll('#log li')].map(li => ({ cls: li.className.replace('log-item ', ''), msg: li.querySelector('.msg').textContent, meta: li.querySelector('.meta')?.textContent || '' })));

  // 1) A → B: 長文(8パケット)を自動モードで。B は2つ目のフレームを失う(digital のときだけ。音響経路では自然に任せる)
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
    const got = st.msgs.length === 1 && st.msgs[0].ok && st.msgs[0].text === LONG && st.msgs[0].packed > 0;   // 圧縮して送られた
    const re = st.A.filter(e => e.type === 'turn').map(e => e.poll ? 'P' : e.data.map(s => s + 1).join('.')).join(' | ');
    const nack = L.some(l => l.msg.startsWith('再送要求を受信'));
    result(!!ack && got && (acoustic || nack), `A→B 長文・${prof ? '短' : '長'}シンボル・自動`, `${sec.toFixed(1)}秒 / 送った番: ${re} / ` +
      `${ack ? ack.meta : fail ? 'FAIL: ' + fail.meta : '結果なし'}`);
  }
  // 2) B → A: 相手から届いたメッセージを A が表示し、B に送達確認が返る
  {
    const text = '相手局からの返信です。日本語🎵と English。';
    await page.evaluate(t => { __B.ev = []; __B.link.send(new TextEncoder().encode(t), { mode: 'auto', prof: 1 }); }, text);
    await page.waitForFunction(() => __B.ev.some(e => e.type === 'delivered' || e.type === 'txfail'), null, { timeout: 60000, polling: 200 }).catch(() => {});
    await page.waitForTimeout(500);
    const d = await page.evaluate(() => __B.ev.find(e => e.type === 'delivered' || e.type === 'txfail'));
    const rx = (await logs()).find(l => l.cls === 'rx');
    result(d && d.type === 'delivered' && rx && rx.msg === text, 'B→A 返信を受信し、送達確認を返す', `${d ? d.type + ' ' + (d.dur || 0).toFixed(1) + '秒' : '結果なし'} | ${rx ? rx.meta : ''}`);
  }
  // 3) 送信中止: 鳴っている番を止め、それ以降は送らない
  {
    await page.evaluate(() => { __A.length = 0; __B.dropSync = 0; });
    await page.fill('#txText', noisyText(60, 24, 9));   // 圧縮して 3434 バイト = 16パケット
    await page.click('#sendBtn');
    await page.waitForFunction(() => S.linkPlayer, null, { timeout: 10000, polling: 50 });
    await page.waitForTimeout(1500);
    await page.click('#sendBtn');
    const turns0 = await page.evaluate(() => __A.filter(e => e.type === 'turn').length);
    await page.waitForTimeout(8000);
    const st = await page.evaluate(() => ({ dtx: !!S.dtx, playing: !!S.linkPlayer, btn: els.sendBtn.textContent, turns: __A.filter(e => e.type === 'turn').length, fail: __A.find(e => e.type === 'txfail') }));
    result(!st.dtx && !st.playing && st.btn === '送信' && st.turns === turns0 && st.fail, '送信中止(以後は送らない)', JSON.stringify(st));
  }
  // 4) A → B: ファイルを選んで送る。B が組み立てたメッセージからファイルを取り出して比べる
  {
    const name = '双方向の試験データ.bin', data = crypto.randomBytes(1000);
    await page.evaluate(() => { __B.ev = []; __B.dropSync = 0; __A.length = 0; });
    await page.setInputFiles('#fileInput', { name, mimeType: 'application/octet-stream', buffer: data });
    const n0 = (await logs()).length;
    await page.click('#sendBtn');
    await page.waitForFunction(() => S.dtx, null, { timeout: 10000, polling: 50 });   // ファイルを読んでから送信を始める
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
  // 5) B → A: 相手から届いたファイルを、A のログのダウンロードリンクから保存して比べる
  {
    const name = '相手局からのファイル.dat', data = crypto.randomBytes(800);
    await page.evaluate(([name, d]) => { __B.ev = []; __B.link.send(Modem.encodeFile(name, Uint8Array.from(d)), { mode: 'auto', prof: 0 }); }, [name, [...data]]);
    await page.waitForFunction(() => __B.ev.some(e => e.type === 'delivered' || e.type === 'txfail'), null, { timeout: 60000, polling: 200 }).catch(() => {});
    await page.waitForTimeout(500);
    const d = await page.evaluate(() => __B.ev.find(e => e.type === 'delivered' || e.type === 'txfail'));
    const rx = (await logs()).find(l => l.cls === 'rx');
    const dl = rx && rx.msg.includes(name) ? await download(page, '#log li.rx a.dl') : null;
    result(d && d.type === 'delivered' && dl && dl.name === name && dl.bytes.equals(data), 'B→A ファイルを受信し、ダウンロードリンクから保存',
      `${d ? d.type + ' ' + (d.dur || 0).toFixed(1) + '秒' : '結果なし'} | ${rx ? rx.msg + ' | ' + rx.meta : ''} | 保存 ${dl ? `${dl.name} ${dl.bytes.length}B` : 'なし'}`);
  }
  console.log(`duplex${acoustic ? `(擬似音響 ${atten} / ${noise})` : ''}: ${ok}/${n}`);
}

/** ログのダウンロードリンクを押し、保存されたファイルの名前と中身を返す */
async function download(page, sel) {
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 5000 }), page.click(sel)]);
  return { name: dl.suggestedFilename(), bytes: fs.readFileSync(await dl.path()) };
}

/* ==========================================================================
 *  ファイルの送受信(片方向・デジタルループバック)
 *    選んだファイルを送り、受信ログのファイル名・大きさ・ダウンロードリンクと、保存した中身を確かめる。
 *    名前の無害化、0 バイトのファイル、ファイル選択中の Ctrl+Enter、選択の解除、ログのクリアでの URL の解放も見る
 * ========================================================================== */
async function fileTest(page, pick, lastLog, errors) {
  await pick('link', 0);
  await page.check('#digiLoop');
  await page.click('#rxBtn');
  await page.waitForFunction(() => S.listening, null, { timeout: 5000 });
  let ok = 0, n = 0;
  const result = (pass, name, info) => { n++; if (pass) ok++; console.log(pass ? 'PASS' : 'FAIL', name, info); };
  const txCount = () => page.evaluate(() => document.querySelectorAll('#log li.tx').length);
  /** 送信の操作をして、送り終わって受信の結果がログに出るまで待つ */
  const sendAndWait = async act => {
    const n0 = await txCount();
    await act();
    await page.waitForFunction(n0 => document.querySelectorAll('#log li.tx').length > n0, n0, { timeout: 10000, polling: 50 });
    await page.waitForFunction(() => !S.sending, null, { timeout: 120000, polling: 50 });
    await page.waitForFunction(() => { const li = document.querySelector('#log li'); return li && !li.className.includes('tx'); }, null, { timeout: 3000, polling: 20 }).catch(() => {});
    await page.waitForFunction(() => !S.rxMsg && receiver.state === 'search', null, { timeout: 8000, polling: 50 }).catch(() => {});
  };
  const CASES = [
    { name: '測定データ 2026-12.bin', size: 1500, prof: 0, mode: 2 },                     // 7パケット
    { name: 'empty.txt', size: 0, prof: 1, mode: 1, ctrlEnter: true },                      // 0 バイト。× ボタンにフォーカスして Ctrl+Enter
    { name: '請求書\u202efdp.exe', size: 300, prof: 0, mode: 0, expect: '請求書_fdp.exe' }, // 向きを変える文字で拡張子を偽装した名前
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
    const pass = ui.disabled && ui.chip && ui.name === c.name && /ファイル名を含む/.test(ui.info) && l.cls.includes('rx') && link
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
  // ログをクリアすると、受信したファイルの Blob の URL を解放する(クリアの前は読め、後は読めない)
  //   file:// で開いたページ(オリジンが null)では、fetch で blob: の URL をそもそも読めないので確かめられない(SKIP)
  {
    const hrefs = await page.evaluate(() => [...document.querySelectorAll('#log a.dl')].map(a => a.href));
    const readable = () => page.evaluate(hrefs => Promise.all(hrefs.map(h => fetch(h).then(() => true, () => false))), hrefs);
    const e0 = errors.length;
    const before = await readable();
    await page.click('#clearLog');
    const after = await readable();
    await page.waitForTimeout(200);
    // 読めない URL を読んだときの想定どおりのエラーは除く
    errors.splice(e0, errors.length - e0, ...errors.slice(e0).filter(e => !/ERR_FILE_NOT_FOUND|URL scheme "blob" is not supported/.test(e)));
    const info = `${hrefs.length} 個: クリア前に読めたもの ${before.filter(Boolean).length} 個 → クリア後 ${after.filter(Boolean).length} 個`;
    if (hrefs.length && before.every(x => !x)) console.log('SKIP ログのクリアで Blob の URL を解放(このページからは blob: の URL を fetch で読めない)', info);
    else result(hrefs.length === CASES.length && before.every(Boolean) && after.every(x => !x), 'ログのクリアで Blob の URL を解放', info);
  }
  console.log(`file: ${ok}/${n}`);
}

/* ==========================================================================
 *  圧縮(片方向・デジタルループバック)
 *    縮む文・縮まない文・縮むファイル・縮まないファイルを送り、送信欄の表示(圧縮後のバイト数とパケット数)、
 *    ログの圧縮の表示、受信した中身を確かめる。圧縮爆弾と壊れた圧縮データは、音を通さずに受信の処理へ直接渡す
 * ========================================================================== */
async function compressTest(page, pick, lastLog) {
  await pick('link', 0); await pick('prof', 0); await pick('mode', 2);
  await page.check('#digiLoop');
  await page.click('#rxBtn');
  await page.waitForFunction(() => S.listening, null, { timeout: 5000 });
  let ok = 0, n = 0;
  const result = (pass, name, info) => { n++; if (pass) ok++; console.log(pass ? 'PASS' : 'FAIL', name, info); };
  const topTx = () => page.evaluate(() => { const li = document.querySelector('#log li.tx'); return li ? li.querySelector('.meta').textContent : ''; });
  /** 送る準備(圧縮)ができるまで待って送信欄の表示を返し、送って受信の結果が出るまで待つ */
  const send = async () => {
    await page.waitForFunction(() => !/計算中/.test(els.txInfo.textContent), null, { timeout: 10000, polling: 50 });
    const info = await page.textContent('#txInfo');
    const n0 = await page.evaluate(() => document.querySelectorAll('#log li.tx').length);
    await page.click('#sendBtn');
    await page.waitForFunction(n0 => document.querySelectorAll('#log li.tx').length > n0, n0, { timeout: 10000, polling: 50 });
    await page.waitForFunction(() => !S.sending, null, { timeout: 120000, polling: 50 });
    await page.waitForFunction(() => { const li = document.querySelector('#log li'); return li && !li.className.includes('tx'); }, null, { timeout: 3000, polling: 20 }).catch(() => {});
    await page.waitForFunction(() => !S.rxMsg && receiver.state === 'search', null, { timeout: 8000, polling: 50 }).catch(() => {});
    return { info, tx: await topTx(), rx: await lastLog() };
  };
  // 1) 同じ言い回しを繰り返す文: 1760 バイト(8パケット)→ 圧縮して1パケット
  {
    const t = Array.from({ length: 30 }, (_, i) => `${i + 1}行目: 超音波パケット通信の試験です。ABC`).join('\n');
    await page.fill('#txText', t);
    const r = await send();
    const pass = /1760 バイト → 圧縮 \d+ バイト/.test(r.info) && /・1 パケット/.test(r.info) && /圧縮 1760 →/.test(r.tx)
      && r.rx.cls.includes('rx') && r.rx.msg === t && /圧縮を展開 \d+ → 1760 バイト/.test(r.rx.meta);
    result(pass, '縮む文(1760 バイト)を圧縮して1パケットで送り、受信側で展開', `[${r.info}] | ${r.rx.meta.slice(0, 80)}`);
  }
  // 2) 短文は縮まないので、圧縮せずに送る
  {
    const t = 'こんにちは';
    await page.fill('#txText', t);
    const r = await send();
    const pass = /圧縮しても縮まない/.test(r.info) && !/圧縮/.test(r.tx) && r.rx.msg === t && !/圧縮を展開/.test(r.rx.meta);
    result(pass, '短文は圧縮しない', `[${r.info}] | ${r.rx.meta.slice(0, 60)}`);
  }
  // 3) 縮むファイル(CSV)と 4) 縮まないファイル(乱数): 保存した中身が送ったものと一致する
  const csv = Buffer.from(Array.from({ length: 150 }, (_, i) => `2026-12-09T10:${String(i % 60).padStart(2, '0')}:00,${(20 + Math.sin(i) * 3).toFixed(2)},${(55 + Math.cos(i) * 10).toFixed(1)}`).join('\n'));
  for (const [name, data, zipped] of [['温湿度ログ.csv', csv, true], ['乱数.bin', crypto.randomBytes(1500), false]]) {
    await page.setInputFiles('#fileInput', { name, mimeType: 'application/octet-stream', buffer: data });
    const r = await send();
    const dl = r.rx.cls.includes('rx') ? await download(page, '#log li:first-child a.dl') : null;
    const pass = dl && dl.name === name && dl.bytes.equals(data) && (zipped
      ? /→ 圧縮/.test(r.info) && /圧縮を展開/.test(r.rx.meta) : /圧縮しても縮まない/.test(r.info) && !/圧縮を展開/.test(r.rx.meta));
    result(pass, `${zipped ? '縮む' : '縮まない'}ファイル ${name} ${data.length}B`, `[${r.info}] | 保存 ${dl ? `${dl.name} ${dl.bytes.length}B` : 'なし'}`);
  }
  await page.click('#fileClear');
  // 5) 受信の処理に直接渡す(音を通さない): 展開すると上限を超える圧縮爆弾と、壊れた圧縮データは受信エラーにする
  {
    const res = await page.evaluate(async () => {
      const ev = bytes => ({ type: 'message', ok: true, ver: 1, id: 0x1234, total: 1, bytes, len: bytes.length,
        mode: 1, prof: 0, rho: 1, snr: 30, mer: 30, ppm: 0, dur: 1 });
      const out = [];
      const bomb = await Modem.packMessage(new Uint8Array(Modem.MAX_CONTENT + 1));   // ゼロだけ。約 15KB に縮む
      for (const b of [bomb, Uint8Array.of(0xfe, 1, 2, 3, 4)]) {
        const n0 = document.querySelectorAll('#log li').length;
        onMessageEvent(ev(b));
        const t0 = performance.now();
        while (document.querySelectorAll('#log li').length === n0 && performance.now() - t0 < 5000) await new Promise(r => setTimeout(r, 20));
        const li = document.querySelector('#log li');
        out.push({ len: b.length, cls: li.className, meta: li.querySelector('.meta').textContent, ms: Math.round(performance.now() - t0) });
      }
      return out;
    });
    const [b, c] = res;
    result(b.cls.includes('err') && /大きすぎる/.test(b.meta), `圧縮爆弾(${b.len} バイト → 展開すると上限超え)を打ち切って受信エラー`, `${b.ms}ms | ${b.meta.slice(0, 50)}`);
    result(c.cls.includes('err') && /圧縮データが不正/.test(c.meta), '壊れた圧縮データを受信エラー', c.meta.slice(0, 50));
  }
  console.log(`compress: ${ok}/${n}`);
}
