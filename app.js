/*
 * 議事録アプリ（試作） 画面側の JavaScript
 *
 * 大きく5つの部分に分かれています。
 *   1. 設定（GASのURLと合言葉）と GAS の呼び出し
 *   2. 録音タブ: リアルタイム音声認識（Web Speech API）＋ 画面スリープ防止（Wake Lock）
 *   3. ファイルタブ: 録音ファイルを 16kHz・モノラル・16kbps の MP3 に変換し、10分ごとに GAS へ送る
 *   4. 結果の表示・コピー・.txt 保存
 *   5. 履歴タブ
 */
'use strict';

const CONFIG = {
  SAMPLE_RATE: 16000,              // 変換後のサンプリングレート（16kHz）
  KBPS: 16,                        // 変換後のビットレート（16kbps → 1時間で約7.2MB）
  SEGMENT_SEC: 600,                // 10分ごとに分けて送る
  MIN_LAST_SEC: 60,                // 最後の切れ端が1分未満なら、1つ前にくっつける
  RAW_MAX_BYTES: 14 * 1024 * 1024, // 変換できなかったとき、そのまま送ってよい大きさ
  LONG_WARN_SEC: 35 * 60           // これより長い音声は、メモリ不足の注意を出す
};

const $ = (id) => document.getElementById(id);

/* =========================================================
 * 1. 設定と GAS の呼び出し
 * ========================================================= */

function getSettings() {
  return {
    gasUrl: localStorage.getItem('gasUrl') || '',
    token: localStorage.getItem('appToken') || ''
  };
}

function isConfigured() {
  const s = getSettings();
  return !!(s.gasUrl && s.token);
}

function refreshSetupNotice() {
  $('setupNotice').classList.toggle('hidden', isConfigured());
  updateFileStartButton();
}

// GAS を呼ぶ。text/plain で送るのがポイント（application/json だと GAS が答えられない）
async function callApi(action, data) {
  const s = getSettings();
  if (!s.gasUrl || !s.token) {
    throw new Error('「設定」タブで GAS の URL と合言葉を入れてください。');
  }
  const body = JSON.stringify(Object.assign({ action: action, token: s.token }, data || {}));
  let res;
  try {
    res = await fetch(s.gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: body
    });
  } catch (e) {
    throw new Error('GAS に接続できませんでした。電波の状態と、設定の URL を確認してください。');
  }
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new Error('GAS の返事を読めませんでした（' + res.status + '）。URL が「/exec」で終わっているか、デプロイで「アクセスできるユーザー: 全員」を選んだか確認してください。');
  }
  if (!json.ok) {
    throw new Error(json.error || 'GAS でエラーが起きました。');
  }
  return json;
}

function loadSettingsForm() {
  const s = getSettings();
  $('gasUrl').value = s.gasUrl;
  $('appToken').value = s.token;
}

$('settingsSave').addEventListener('click', () => {
  const url = $('gasUrl').value.trim();
  const token = $('appToken').value.trim();
  if (url && !/^https:\/\/script\.google\.com\/macros\/s\/.+\/exec$/.test(url)) {
    $('settingsStatus').textContent = '注意: URL は https://script.google.com/macros/s/…/exec の形のはずです。このまま保存しました。';
  } else {
    $('settingsStatus').textContent = '保存しました。';
  }
  localStorage.setItem('gasUrl', url);
  localStorage.setItem('appToken', token);
  refreshSetupNotice();
});

$('settingsTest').addEventListener('click', async () => {
  $('settingsStatus').textContent = '確認中…';
  try {
    const r = await callApi('ping');
    $('settingsStatus').textContent = '接続できました。使うモデル: ' + (r.model || '不明');
  } catch (e) {
    $('settingsStatus').textContent = e.message;
  }
});

/* =========================================================
 * 共通の小物
 * ========================================================= */

let toastTimer = null;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2500);
}

// タブの切り替え
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + btn.dataset.tab));
    $('result').classList.add('hidden');
    if (btn.dataset.tab === 'history' && !historyLoaded) loadHistory();
  });
});

// 画面スリープ防止（Wake Lock）。アプリを切り替えると自動で外れるので、戻ったらかけ直す
const wake = { lock: null, wanted: 0 };

async function acquireWakeLock() {
  wake.wanted++;
  await requestWakeLock();
}

async function requestWakeLock() {
  if (!('wakeLock' in navigator) || wake.wanted <= 0 || wake.lock) return;
  try {
    wake.lock = await navigator.wakeLock.request('screen');
    wake.lock.addEventListener('release', () => { wake.lock = null; });
  } catch (e) {
    console.warn('Wake Lock をかけられませんでした', e);
  }
}

function releaseWakeLock() {
  wake.wanted = Math.max(0, wake.wanted - 1);
  if (wake.wanted === 0 && wake.lock) {
    wake.lock.release().catch(() => {});
    wake.lock = null;
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    requestWakeLock();
    if (live.recording) ensureRecognitionRunning();
  }
});

// 録音中・処理中にページを閉じそうになったら確認する
window.addEventListener('beforeunload', (e) => {
  if (live.recording || fileJob.busy) {
    e.preventDefault();
    e.returnValue = '';
  }
});

function formatTime(sec) {
  sec = Math.floor(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? h + ':' + mm + ':' + ss : mm + ':' + ss;
}

/* =========================================================
 * 2. 録音タブ（リアルタイム音声認識）
 * ========================================================= */

const SpeechRecognitionClass = window.SpeechRecognition || window.webkitSpeechRecognition;

const live = {
  recognition: null,
  recording: false,   // 利用者が「録音中」にしているか
  running: false,     // 認識エンジンが実際に動いているか
  base: '',           // 確定済みの文字（前回までの分）
  finals: [],         // 今回の認識で確定した文（番号ごと）
  startedAt: 0,
  timer: null,
  restartTimer: null,
  quickEnds: 0,
  lastStart: 0
};

function sessionText() {
  return live.finals.filter((t) => t && t.trim()).map((t) => t.trim()).join('\n');
}

function joinText(a, b) {
  if (!a) return b;
  if (!b) return a;
  return a.replace(/\s+$/, '') + '\n' + b;
}

function renderLiveText() {
  $('liveText').value = joinText(live.base, sessionText());
  $('liveText').scrollTop = $('liveText').scrollHeight;
  saveLiveDraft();
}

// 今回の認識で確定した分を「確定済み」に移す
function commitSession() {
  live.base = joinText(live.base, sessionText());
  live.finals = [];
  $('interim').textContent = '';
}

let draftTimer = null;
function saveLiveDraft() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    localStorage.setItem('liveDraft', $('liveText').value);
  }, 500);
}

function createRecognition() {
  const r = new SpeechRecognitionClass();
  r.lang = 'ja-JP';
  r.continuous = true;
  r.interimResults = true;

  r.onstart = () => {
    live.running = true;
  };

  r.onresult = (e) => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const res = e.results[i];
      const t = res[0].transcript;
      if (res.isFinal) {
        // Android の Chrome では、前の文を含んだ文がもう一度届くことがある。その場合は前の文を消して重複を防ぐ
        const prev = i > 0 ? live.finals[i - 1] : '';
        if (prev && prev.trim() && t.trim().startsWith(prev.trim())) {
          live.finals[i - 1] = '';
        }
        live.finals[i] = t; // 同じ番号が何度届いても上書きなので重複しない
      } else {
        interim += t;
      }
    }
    $('interim').textContent = interim;
    renderLiveText();
  };

  r.onerror = (e) => {
    console.warn('音声認識エラー', e.error);
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
      stopRecording();
      alert('マイクが使えません。Chrome のアドレスバー左の鍵マーク → 権限 → マイクを「許可」にしてください。');
    } else if (e.error === 'audio-capture') {
      stopRecording();
      alert('マイクが見つかりません。他のアプリがマイクを使っていないか確認してください。');
    } else if (e.error === 'language-not-supported') {
      stopRecording();
      alert('この端末では日本語の音声認識が使えません。');
    }
    // no-speech（無音）、network、aborted は onend で自動的に再開する
  };

  r.onend = () => {
    live.running = false;
    commitSession();
    renderLiveText();
    if (live.recording) scheduleRestart();
  };

  return r;
}

// 認識が止まったら再開する。すぐ止まるのが続くときは少し間をあける
function scheduleRestart() {
  clearTimeout(live.restartTimer);
  const ranFor = Date.now() - live.lastStart;
  live.quickEnds = ranFor < 2000 ? live.quickEnds + 1 : 0;
  const delay = live.quickEnds >= 3 ? 2000 : 250;
  live.restartTimer = setTimeout(ensureRecognitionRunning, delay);
}

function ensureRecognitionRunning() {
  if (!live.recording || live.running) return;
  if (document.visibilityState !== 'visible') return; // 画面に戻ったときに再開する
  try {
    live.lastStart = Date.now();
    live.recognition.start();
  } catch (e) {
    // すでに動いている等。少し待ってもう一度
    live.restartTimer = setTimeout(ensureRecognitionRunning, 1000);
  }
}

async function startRecording() {
  if (!SpeechRecognitionClass) {
    alert('このブラウザは音声認識に対応していません。Android の Chrome で開いてください。');
    return;
  }
  live.base = $('liveText').value;
  live.finals = [];
  live.recognition = live.recognition || createRecognition();
  live.recording = true;
  live.quickEnds = 0;
  live.startedAt = Date.now();
  $('liveText').readOnly = true;
  $('recBtn').textContent = '■ 停止';
  $('recBtn').classList.add('recording');
  $('recState').textContent = '録音中';
  $('recState').classList.add('on');
  $('recTime').textContent = '00:00';
  live.timer = setInterval(() => {
    $('recTime').textContent = formatTime((Date.now() - live.startedAt) / 1000);
  }, 1000);
  await acquireWakeLock();
  ensureRecognitionRunning();
}

function stopRecording() {
  if (!live.recording) return;
  live.recording = false;
  clearTimeout(live.restartTimer);
  clearInterval(live.timer);
  if (live.recognition && live.running) {
    try { live.recognition.stop(); } catch (e) { /* 何もしない */ }
  }
  commitSession();
  renderLiveText();
  releaseWakeLock();
  $('liveText').readOnly = false;
  $('recBtn').textContent = '● 録音開始';
  $('recBtn').classList.remove('recording');
  $('recState').textContent = '停止中';
  $('recState').classList.remove('on');
}

$('recBtn').addEventListener('click', () => {
  if (live.recording) stopRecording();
  else startRecording();
});

$('liveText').addEventListener('input', saveLiveDraft);

$('liveClear').addEventListener('click', () => {
  if (live.recording) {
    toast('停止してから消してください');
    return;
  }
  if ($('liveText').value && !confirm('文字起こしを消します。よろしいですか？')) return;
  $('liveText').value = '';
  live.base = '';
  localStorage.removeItem('liveDraft');
});

$('liveSummarize').addEventListener('click', async () => {
  if (live.recording) stopRecording();
  const text = $('liveText').value.trim();
  if (!text) {
    toast('文字起こしが空です');
    return;
  }
  const btn = $('liveSummarize');
  btn.disabled = true;
  btn.textContent = '要約中…（1分ほどかかります）';
  try {
    const r = await callApi('summarize', { text: text, title: $('liveTitle').value.trim() });
    showResult(r.record);
    historyLoaded = false;
    toast('シートに保存しました');
  } catch (e) {
    alert(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '要約して保存';
  }
});

/* =========================================================
 * 3. ファイルタブ（録音ファイル → MP3 に軽量化 → 10分ずつ文字起こし）
 * ========================================================= */

const fileJob = {
  file: null,
  segments: null,   // [{ blob, sec, mimeType }]
  transcripts: [],
  next: 0,          // 次に送る番号
  busy: false
};

function updateFileStartButton() {
  $('fileStart').disabled = !fileJob.file || fileJob.busy || !isConfigured();
}

$('fileInput').addEventListener('change', () => {
  const f = $('fileInput').files[0] || null;
  fileJob.file = f;
  fileJob.segments = null;
  fileJob.transcripts = [];
  fileJob.next = 0;
  $('fileRetry').classList.add('hidden');
  $('fileProgressCard').classList.add('hidden');
  const info = f ? (f.name + '（' + (f.size / 1024 / 1024).toFixed(1) + 'MB）') : '';
  $('fileInfo').textContent = info;
  updateFileStartButton();
  if (f) {
    // 長さだけ先に調べる（中身の変換はしないのですぐ終わる）
    readDuration(f).then((sec) => {
      if (fileJob.file !== f || !sec) return;
      let msg = info + '　長さ: ' + formatTime(sec);
      if (sec > CONFIG.LONG_WARN_SEC) {
        msg += '\n※長い音声は、スマホのメモリが足りず途中で止まることがあります。止まったら30分ずつに分けて録音してください。';
      }
      $('fileInfo').textContent = msg;
    });
  }
});

function readDuration(file) {
  return new Promise((resolve) => {
    const a = document.createElement('audio');
    const url = URL.createObjectURL(file);
    const done = (v) => { URL.revokeObjectURL(url); resolve(v); };
    a.preload = 'metadata';
    a.onloadedmetadata = () => done(isFinite(a.duration) ? a.duration : 0);
    a.onerror = () => done(0);
    setTimeout(() => done(0), 10000);
    a.src = url;
  });
}

function setStep(text, percent, detail) {
  $('fileProgressCard').classList.remove('hidden');
  $('fileStep').textContent = text;
  const bar = $('fileProgress');
  if (percent === null || percent === undefined) bar.removeAttribute('value'); // 動き続ける表示
  else bar.value = percent;
  $('fileDetail').textContent = detail || '';
}

// 処理の合間に画面を動かすための「ひと休み」
function yieldToBrowser() {
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => {
      ch.port1.close();
      ch.port2.close();
      resolve();
    };
    ch.port2.postMessage(null);
  });
}

// 音声ファイルを読み込み、16kHz・モノラルの波形にする
async function decodeTo16kMono(file) {
  const arrayBuffer = await file.arrayBuffer();
  const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const ctx = new Ctx(1, 1, CONFIG.SAMPLE_RATE);
  const audio = await ctx.decodeAudioData(arrayBuffer); // ここで 16kHz に変換される
  const channels = audio.numberOfChannels;
  let samples;
  if (channels === 1) {
    samples = audio.getChannelData(0);
  } else {
    samples = new Float32Array(audio.length);
    for (let c = 0; c < channels; c++) {
      const d = audio.getChannelData(c);
      for (let i = 0; i < d.length; i++) samples[i] += d[i] / channels;
    }
  }
  return { samples: samples, sampleRate: audio.sampleRate, duration: audio.duration };
}

// 波形を10分ごとの MP3 にする
async function encodeMp3Segments(samples, sampleRate, onProgress) {
  if (typeof lamejs === 'undefined') {
    throw new Error('MP3 変換の部品（lamejs）を読み込めませんでした。電波のよい所でページを開き直してください。');
  }
  const segLen = CONFIG.SEGMENT_SEC * sampleRate;
  const minLast = CONFIG.MIN_LAST_SEC * sampleRate;
  const bounds = [];
  for (let s = 0; s < samples.length; s += segLen) {
    let e = Math.min(s + segLen, samples.length);
    if (samples.length - e < minLast) e = samples.length;
    bounds.push([s, e]);
    if (e === samples.length) break;
  }

  const BLOCK = 1152 * 16;
  const pcm = new Int16Array(BLOCK);
  const segments = [];
  let done = 0;
  let blocks = 0;
  for (const [start, end] of bounds) {
    const encoder = new lamejs.Mp3Encoder(1, sampleRate, CONFIG.KBPS);
    const chunks = [];
    for (let i = start; i < end; i += BLOCK) {
      const n = Math.min(BLOCK, end - i);
      for (let j = 0; j < n; j++) {
        let v = samples[i + j];
        if (v > 1) v = 1; else if (v < -1) v = -1;
        pcm[j] = v < 0 ? v * 0x8000 : v * 0x7fff;
      }
      const mp3 = encoder.encodeBuffer(n === BLOCK ? pcm : pcm.subarray(0, n));
      if (mp3.length) chunks.push(mp3);
      done += n;
      if (++blocks % 20 === 0) {
        onProgress(done / samples.length);
        await yieldToBrowser();
      }
    }
    const last = encoder.flush();
    if (last.length) chunks.push(last);
    segments.push({ blob: new Blob(chunks, { type: 'audio/mp3' }), sec: (end - start) / sampleRate, mimeType: 'audio/mp3' });
  }
  onProgress(1);
  return segments;
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// 変換できなかったときに、そのまま送るための形式名
function guessMimeType(file) {
  const name = (file.name || '').toLowerCase();
  if (/\.m4a$|\.mp4$/.test(name) || /mp4|m4a/.test(file.type)) return 'audio/m4a';
  if (/\.mp3$/.test(name) || /mpeg|mp3/.test(file.type)) return 'audio/mp3';
  if (/\.wav$/.test(name) || /wav/.test(file.type)) return 'audio/wav';
  if (/\.ogg$/.test(name) || /ogg/.test(file.type)) return 'audio/ogg';
  if (/\.aac$/.test(name) || /aac/.test(file.type)) return 'audio/aac';
  if (/\.webm$/.test(name) || /webm/.test(file.type)) return 'audio/webm';
  return file.type || 'audio/mp3';
}

async function prepareSegments(file) {
  setStep('1/3 音声を読み込み中…', null, '1時間の音声で1〜2分かかることがあります。');
  let decoded;
  try {
    decoded = await decodeTo16kMono(file);
  } catch (e) {
    console.warn('読み込み失敗', e);
    if (file.size <= CONFIG.RAW_MAX_BYTES) {
      // 読めない形式でも、小さければそのまま Gemini に送ってみる
      return [{ blob: file, sec: null, mimeType: guessMimeType(file) }];
    }
    throw new Error('この音声ファイルを読み込めませんでした（スマホのメモリ不足か、対応していない形式です）。レコーダーの保存形式を m4a にするか、30分ずつに分けて録音してください。');
  }
  const minutes = Math.round(decoded.duration / 60);
  setStep('2/3 音声を軽量化中…', 0, '長さ: 約' + minutes + '分');
  const segments = await encodeMp3Segments(decoded.samples, decoded.sampleRate, (p) => {
    setStep('2/3 音声を軽量化中…', Math.round(p * 100), '長さ: 約' + minutes + '分');
  });
  decoded = null; // メモリを空ける
  return segments;
}

async function runFileJob() {
  if (fileJob.busy) return;
  fileJob.busy = true;
  updateFileStartButton();
  $('fileRetry').classList.add('hidden');
  await acquireWakeLock();
  try {
    if (!fileJob.segments) {
      fileJob.segments = await prepareSegments(fileJob.file);
      fileJob.transcripts = [];
      fileJob.next = 0;
    }
    const segs = fileJob.segments;
    const total = segs.length;
    const sizeMB = segs.reduce((a, s) => a + s.blob.size, 0) / 1024 / 1024;

    while (fileJob.next < total) {
      const i = fileJob.next;
      setStep('3/3 文字起こし中（' + (i + 1) + '/' + total + '）…', Math.round((i / total) * 100),
        '送るデータ: 合計 ' + sizeMB.toFixed(1) + 'MB を ' + total + '回に分けて送ります。1回に1〜3分ほどかかります。');
      const audio = await blobToBase64(segs[i].blob);
      const r = await callApi('transcribe', { audio: audio, mimeType: segs[i].mimeType, part: i + 1, total: total });
      fileJob.transcripts[i] = r.text || '';
      fileJob.next = i + 1;
    }

    const fullText = fileJob.transcripts.filter((t) => t && t.trim()).join('\n');
    if (!fullText.trim()) {
      throw new Error('話し声を文字にできませんでした。録音に声が入っているか確認してください。');
    }
    setStep('要約してシートに保存中…', 100, '');
    const r = await callApi('summarize', { text: fullText, title: $('fileTitle').value.trim() });
    setStep('完了しました', 100, '');
    showResult(r.record);
    historyLoaded = false;
    toast('シートに保存しました');
  } catch (e) {
    console.error(e);
    $('fileStep').textContent = 'エラー: ' + e.message;
    if (fileJob.segments) {
      $('fileRetry').classList.remove('hidden'); // 済んだところは飛ばして続きから
    }
  } finally {
    fileJob.busy = false;
    releaseWakeLock();
    updateFileStartButton();
  }
}

$('fileStart').addEventListener('click', () => {
  fileJob.segments = null; // 最初からやり直す
  runFileJob();
});
$('fileRetry').addEventListener('click', runFileJob);

/* =========================================================
 * 4. 結果の表示・コピー・.txt 保存
 * ========================================================= */

let currentRecord = null;

function fillList(ul, items) {
  ul.innerHTML = '';
  const list = items && items.length ? items : ['（なし）'];
  list.forEach((t) => {
    const li = document.createElement('li');
    li.textContent = t;
    ul.appendChild(li);
  });
}

function showResult(rec) {
  currentRecord = rec;
  $('resTitle').textContent = rec.title || '（タイトルなし）';
  $('resMeta').textContent = (rec.createdAt || '') + (rec.id ? '　ID: ' + rec.id : '');
  $('resSummary').textContent = rec.summary || '';
  fillList($('resDecisions'), rec.decisions);
  fillList($('resActions'), rec.nextActions);
  $('resFull').textContent = rec.fullText || '';
  $('result').classList.remove('hidden');
  $('result').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function bullets(items) {
  return items && items.length ? items.map((t) => '・' + t).join('\n') : '（なし）';
}

// LINE WORKS やメールに貼る用（全文は長いので入れない）
function recordToShortText(rec) {
  return [
    '【会議】' + (rec.title || ''),
    '【日時】' + (rec.createdAt || ''),
    '',
    '■要点サマリー',
    rec.summary || '',
    '',
    '■決定事項',
    bullets(rec.decisions),
    '',
    '■ネクストアクション',
    bullets(rec.nextActions)
  ].join('\n');
}

function recordToFullText(rec) {
  return recordToShortText(rec) + '\n\n■文字起こし全文\n' + (rec.fullText || '');
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    // 古いやり方で再挑戦
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

$('resCopy').addEventListener('click', async () => {
  if (!currentRecord) return;
  const ok = await copyText(recordToShortText(currentRecord));
  toast(ok ? '要約をコピーしました（全文は .txt に入ります）' : 'コピーできませんでした');
});

$('resDownload').addEventListener('click', () => {
  if (!currentRecord) return;
  const datePart = (currentRecord.createdAt || '').replace(/[\/: ]/g, '').slice(0, 12);
  const titlePart = (currentRecord.title || '議事録').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 30);
  const blob = new Blob(['﻿' + recordToFullText(currentRecord)], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = '議事録_' + datePart + '_' + titlePart + '.txt';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
});

$('resultClose').addEventListener('click', () => $('result').classList.add('hidden'));

/* =========================================================
 * 5. 履歴タブ
 * ========================================================= */

let historyLoaded = false;

async function loadHistory() {
  $('historyStatus').textContent = '読み込み中…';
  $('historyList').innerHTML = '';
  try {
    const r = await callApi('history');
    historyLoaded = true;
    $('historyStatus').textContent = r.items.length ? '' : 'まだ議事録がありません。';
    r.items.forEach((item) => {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      const title = document.createElement('div');
      title.className = 'history-title';
      title.textContent = item.title || '（タイトルなし）';
      const date = document.createElement('div');
      date.className = 'history-date';
      date.textContent = item.createdAt;
      const sum = document.createElement('div');
      sum.className = 'history-summary';
      sum.textContent = item.summary;
      btn.append(title, date, sum);
      btn.addEventListener('click', () => openHistoryItem(item));
      li.appendChild(btn);
      $('historyList').appendChild(li);
    });
  } catch (e) {
    $('historyStatus').textContent = e.message;
  }
}

async function openHistoryItem(item) {
  showResult(item); // まず要約だけ表示し、全文はあとから読み込む
  $('resFull').textContent = '全文を読み込み中…';
  try {
    const r = await callApi('get', { id: item.id });
    if (currentRecord && currentRecord.id === item.id) showResult(r.record);
  } catch (e) {
    $('resFull').textContent = e.message;
  }
}

$('historyReload').addEventListener('click', loadHistory);

/* =========================================================
 * 起動時
 * ========================================================= */

loadSettingsForm();
refreshSetupNotice();
const draft = localStorage.getItem('liveDraft');
if (draft) $('liveText').value = draft; // 前回の書きかけを戻す
