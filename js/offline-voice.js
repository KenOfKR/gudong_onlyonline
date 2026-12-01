/* ============================================================================
 * offline-voice.js — Offline-first browser speech recognition adapter
 *
 * Adapted for the static Gudong game from the local-VAD / local-Whisper pattern
 * used by Handy. This is NOT the Handy desktop binary. It uses browser-whisper
 * (WebGPU with WASM fallback) and Silero VAD in the browser.
 *
 * Audio is processed in the browser and is never uploaded by this module.
 * The first setup downloads the JS runtime + model. browser-whisper stores
 * model weights in OPFS; repeat transcription can then work offline, provided
 * the browser has retained the site storage and runtime cache.
 * ========================================================================== */
(function (root) {
  'use strict';
  const GD = root.GD || (root.GD = {});
  const Voice = GD.Voice;
  if (!Voice) throw new Error('offline-voice.js must load after js/voice.js');

  const CDN = {
    whisper: 'https://cdn.jsdelivr.net/npm/browser-whisper@2.0.0/+esm',
    ort: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/ort.wasm.min.js',
    vad: 'https://cdn.jsdelivr.net/npm/@ricky0123/vad-web@0.0.30/dist/bundle.min.js',
    ortBase: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/',
    vadBase: 'https://cdn.jsdelivr.net/npm/@ricky0123/vad-web@0.0.30/dist/'
  };
  const MODEL_INFO = {
    'whisper-base': { label: 'Whisper Base（約 206 MB，較快）', approximateBytes: 206 * 1024 * 1024 },
    'whisper-small': { label: 'Whisper Small（約 586 MB，較準，建議）', approximateBytes: 586 * 1024 * 1024 }
  };
  const DEFAULT_MODEL = 'whisper-small';
  const isSecure = !!(root.isSecureContext || (root.location && root.location.hostname === 'localhost'));
  const hasMic = !!(root.navigator && root.navigator.mediaDevices && root.navigator.mediaDevices.getUserMedia && isSecure);

  let modelId = DEFAULT_MODEL;
  let whisper = null;
  let MicVAD = null;
  let vad = null;
  let loadingPromise = null;
  let vadPromise = null;
  let isListening = false;
  let wantStop = false;
  let callback = null;
  let transcriptParts = [];
  let queue = [];
  let processing = false;
  let currentInterim = '';
  let currentTaskId = 0;
  let captureSession = 0;
  let stopBarrier = false;
  let stopBarrierTimer = null;

  const emit = () => GD.bus && GD.bus.emit('voice', {
    listening: isListening,
    interim: (transcriptParts.join(' ') + ' ' + currentInterim).trim(),
    supported: hasMic
  });

  function emitStatus(state, detail = {}) {
    if (GD.bus) GD.bus.emit('offlinevoice', { state, model: modelId, ...detail });
  }

  function loadScript(id, src) {
    const existing = root.document && root.document.getElementById(id);
    if (existing && existing.dataset && existing.dataset.loaded === 'true') return Promise.resolve();
    if (existing && existing.dataset && existing.dataset.loading === 'true') {
      return new Promise((resolve, reject) => {
        existing.addEventListener('load', resolve, { once: true });
        existing.addEventListener('error', () => reject(new Error('載入離線語音元件失敗：' + src)), { once: true });
      });
    }
    return new Promise((resolve, reject) => {
      const script = existing || root.document.createElement('script');
      script.id = id;
      script.src = src;
      script.async = true;
      script.dataset.loading = 'true';
      script.onload = () => { script.dataset.loaded = 'true'; script.dataset.loading = 'false'; resolve(); };
      script.onerror = () => { script.dataset.loading = 'false'; reject(new Error('無法載入離線語音元件。首次設定需要網路連線。')); };
      if (!existing) (root.document.head || root.document.body).appendChild(script);
    });
  }

  async function loadRuntime() {
    if (!hasMic) throw new Error('離線語音需要 HTTPS 網頁及麥克風權限；請使用 GitHub Pages 的 https 網址。');
    if ((!root.vad || !root.vad.MicVAD) && typeof root.__GD_OFFLINE_VAD_FACTORY__ !== 'function') {
      await loadScript('gd-ort-web', CDN.ort);
      await loadScript('gd-silero-vad', CDN.vad);
    }
    if ((!root.vad || !root.vad.MicVAD) && typeof root.__GD_OFFLINE_VAD_FACTORY__ !== 'function') {
      throw new Error('Silero VAD 初始化失敗，請重新載入頁面。');
    }
    MicVAD = root.vad && root.vad.MicVAD || null;
    if (!whisper) {
      emitStatus('runtime-loading');
      if (typeof root.__GD_OFFLINE_WHISPER_FACTORY__ === 'function') {
        whisper = await root.__GD_OFFLINE_WHISPER_FACTORY__(modelId);
      } else {
        const mod = await import(/* webpackIgnore: true */ CDN.whisper);
        if (!mod || typeof mod.BrowserWhisper !== 'function') throw new Error('browser-whisper 載入後找不到 BrowserWhisper。');
        whisper = new mod.BrowserWhisper({ model: modelId, quantization: 'hybrid', language: 'zh' });
      }
      if (!whisper || typeof whisper.downloadModel !== 'function' || typeof whisper.transcribePCM !== 'function') {
        throw new Error('離線語音引擎未提供預期的 BrowserWhisper API。');
      }
    }
  }

  function setModel(next) {
    if (!Object.prototype.hasOwnProperty.call(MODEL_INFO, next)) return false;
    if (next === modelId) return true;
    if (isListening || processing || loadingPromise) return false;
    try { whisper && whisper.dispose(); } catch (_) { /* no-op */ }
    whisper = null;
    modelId = next;
    emitStatus('model-changed');
    return true;
  }

  async function ensureServiceWorkerControl() {
    if (!root.navigator || !root.navigator.serviceWorker) return false;
    try {
      await root.navigator.serviceWorker.ready;
      if (root.navigator.serviceWorker.controller) return true;
      await Promise.race([
        new Promise(resolve => root.navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true })),
        new Promise(resolve => setTimeout(resolve, 5000))
      ]);
      return !!root.navigator.serviceWorker.controller;
    } catch (_) {
      return false;
    }
  }

  async function downloadModel(onProgress) {
    if (loadingPromise) return loadingPromise;
    if (!hasMic) throw new Error('此瀏覽器環境不支援安全的本機麥克風存取。');
    loadingPromise = (async () => {
      emitStatus('preparing', { progress: 0 });
      try {
        if (root.navigator.storage && typeof root.navigator.storage.persist === 'function') {
          try { await root.navigator.storage.persist(); } catch (_) { /* browser may decline persistent storage */ }
        }
        await ensureServiceWorkerControl(); // Ensure runtime/WASM downloads can be cached for later offline use.
        await loadRuntime();
        await whisper.downloadModel({
          model: modelId,
          quantization: 'hybrid',
          onProgress: event => {
            const progress = Math.max(0, Math.min(1, Number(event && event.progress) || 0));
            emitStatus('downloading', { progress, stage: event && event.stage || 'loading' });
            if (typeof onProgress === 'function') onProgress(event || { progress, stage: 'loading' });
          }
        });
        emitStatus('ready', { progress: 1 });
        return true;
      } catch (error) {
        emitStatus('error', { message: error && error.message || String(error) });
        throw error;
      } finally {
        loadingPromise = null;
      }
    })();
    return loadingPromise;
  }

  async function ensureVAD() {
    if (vad) return vad;
    if (vadPromise) return vadPromise;
    vadPromise = (async () => {
      await loadRuntime();
      const vadOptions = {
        onSpeechStart: () => {
          currentInterim = '（聽取中…）';
          emit();
        },
        onSpeechEnd: audio => {
          currentInterim = '（辨識中…）';
          const audioSamples = audio instanceof Float32Array ? audio : new Float32Array(audio || []);
          if (isListening && audioSamples.length) queue.push({ id: ++currentTaskId, session: captureSession, audio: audioSamples });
          emit();
          void drainQueue();
        },
        onnxWASMBasePath: CDN.ortBase,
        baseAssetPath: CDN.vadBase,
        model: 'v5',
        positiveSpeechThreshold: 0.35,
        negativeSpeechThreshold: 0.2,
        redemptionMs: 350,
        preSpeechPadMs: 180,
        minSpeechMs: 160
      };
      vad = typeof root.__GD_OFFLINE_VAD_FACTORY__ === 'function'
        ? await root.__GD_OFFLINE_VAD_FACTORY__(vadOptions)
        : await MicVAD.new(vadOptions);
      if (!vad || typeof vad.start !== 'function' || typeof vad.pause !== 'function') {
        throw new Error('Silero VAD adapter 沒有提供 start/pause。');
      }
      return vad;
    })();
    try { return await vadPromise; } finally { vadPromise = null; }
  }

  async function drainQueue() {
    if (processing) return;
    processing = true;
    try {
      while (queue.length && whisper) {
        const item = queue.shift();
        try {
          const segments = await whisper.transcribePCM(item.audio, { language: 'zh' }).collect();
          if (item.session !== captureSession) continue; // Ignore a segment that finished after an explicit abort.
          const text = (segments || []).map(s => String(s.text || '').trim()).filter(Boolean).join(' ').trim();
          if (text) transcriptParts.push(text);
          currentInterim = '';
          emit();
          emitStatus('transcribed-segment', { taskId: item.id, characters: text.length });
        } catch (error) {
          if (item.session !== captureSession) continue;
          emitStatus('segment-error', { taskId: item.id, message: error && error.message || String(error) });
          if (GD.bus) GD.bus.emit('voiceerror', '離線語音辨識失敗：' + (error && error.message || '未知錯誤'));
        }
      }
    } finally {
      processing = false;
      if (wantStop && queue.length === 0) finishRequestedStop();
    }
  }

  function finishRequestedStop() {
    if (!wantStop || processing || queue.length || stopBarrier) return;
    const text = transcriptParts.join(' ').replace(/\s+/g, ' ').trim();
    const cb = callback;
    callback = null;
    wantStop = false;
    isListening = false;
    currentInterim = '';
    transcriptParts = [];
    emit();
    try { if (cb) cb(text, text); }
    finally { if (GD.bus) GD.bus.emit('voiceend', { requestedStop: true, provider: 'offline-whisper' }); }
  }

  function failStart(error) {
    isListening = false;
    wantStop = false;
    callback = null;
    currentInterim = '';
    emit();
    emitStatus('error', { message: error && error.message || String(error) });
    if (GD.bus) GD.bus.emit('voiceerror', error && error.message || '離線語音引擎啟動失敗。');
    if (GD.bus) GD.bus.emit('voiceend', { requestedStop: false, provider: 'offline-whisper' });
  }

  function start(done) {
    if (!hasMic) {
      if (GD.bus) GD.bus.emit('voiceerror', '離線語音需要 HTTPS 與麥克風權限。');
      return false;
    }
    if (!whisper) {
      if (GD.bus) GD.bus.emit('voiceerror', '請先在發言面板下載離線語音模型並完成初始化。');
      return false;
    }
    if (isListening) return true;
    captureSession++;
    transcriptParts = [];
    queue = [];
    currentInterim = '';
    callback = typeof done === 'function' ? done : null;
    wantStop = false;
    isListening = true;
    emit();
    void ensureVAD().then(instance => {
      if (isListening) instance.start();
    }).catch(failStart);
    return true;
  }

  function stop() {
    if (!isListening) return;
    wantStop = true;
    stopBarrier = true;
    if (stopBarrierTimer) clearTimeout(stopBarrierTimer);
    currentInterim = queue.length || processing ? '（完成最後一段辨識…）' : '（收尾中…）';
    try { vad && vad.pause(); } catch (_) { /* no-op */ }
    emit();
    // Give Silero VAD a brief drain window so a speech segment ending at the
    // exact moment the user releases the mic is not discarded.
    stopBarrierTimer = setTimeout(() => {
      stopBarrierTimer = null;
      stopBarrier = false;
      if (!processing && queue.length === 0) finishRequestedStop();
    }, 450);
  }

  function abort() {
    captureSession++;
    wantStop = false;
    stopBarrier = false;
    if (stopBarrierTimer) clearTimeout(stopBarrierTimer);
    stopBarrierTimer = null;
    callback = null;
    queue = [];
    transcriptParts = [];
    currentInterim = '';
    isListening = false;
    try { vad && vad.pause(); } catch (_) { /* no-op */ }
    emit();
    if (GD.bus) GD.bus.emit('voiceend', { requestedStop: false, provider: 'offline-whisper' });
  }

  // Replace only the capture provider. Keep the game's correction, Claims parser,
  // command confirmation, subtitle scope and draft workflow intact.
  Voice.supported = hasMic;
  Voice.start = start;
  Voice.stop = stop;
  Voice.abort = abort;
  Voice.isListening = () => isListening;
  Voice.getProvider = () => 'offline-whisper';
  Voice.setProvider = p => p === 'offline-whisper';
  Voice.downloadOfflineModel = downloadModel;
  Voice.setOfflineModel = setModel;
  Voice.getOfflineModel = () => modelId;
  Voice.offlineReady = () => !!whisper && (!!vad || !!MicVAD || typeof root.__GD_OFFLINE_VAD_FACTORY__ === 'function');
  Voice.offlineDispose = () => {
    abort();
    try { vad && vad.destroy && vad.destroy(); } catch (_) { /* no-op */ }
    try { whisper && whisper.dispose(); } catch (_) { /* no-op */ }
    vad = null; whisper = null;
  };

  function mountControls() {
    const panel = root.document && root.document.getElementById('speechPanel');
    if (!panel || root.document.getElementById('offlineVoiceTools')) return;
    const host = root.document.createElement('section');
    host.id = 'offlineVoiceTools';
    host.className = 'note';
    host.style.margin = '8px 0';
    host.innerHTML = `
      <div style="font-weight:700;margin-bottom:6px">🎙️ 離線語音辨識（Whisper）</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
        <select id="offlineVoiceModel" aria-label="離線語音模型" style="max-width:100%">
          <option value="whisper-small">Whisper Small（約 586 MB，較準，建議）</option>
          <option value="whisper-base">Whisper Base（約 206 MB，較快）</option>
        </select>
        <button type="button" class="btn gold" id="offlineVoiceDownload">下載／準備模型</button>
      </div>
      <div id="offlineVoiceStatus" class="xs mute" style="margin-top:6px">首次使用需下載模型；完成後會保存在此網站的本機儲存空間。</div>
      <progress id="offlineVoiceProgress" max="100" value="0" style="width:100%;height:6px;margin-top:5px"></progress>`;
    const panelHeader = panel.querySelector('.panel-h');
    if (panelHeader && panelHeader.nextSibling) panel.insertBefore(host, panelHeader.nextSibling);
    else panel.insertBefore(host, panel.firstChild);
    const select = host.querySelector('#offlineVoiceModel');
    const button = host.querySelector('#offlineVoiceDownload');
    const status = host.querySelector('#offlineVoiceStatus');
    const progress = host.querySelector('#offlineVoiceProgress');
    if (select) select.value = modelId;
    if (select) select.addEventListener('change', () => {
      const ok = setModel(select.value);
      if (!ok) { select.value = modelId; if (status) status.textContent = '辨識或下載中不能切換模型。'; }
      else if (status) status.textContent = '模型已切換；請按「下載／準備模型」。';
    });
    if (button) button.addEventListener('click', async () => {
      button.disabled = true;
      if (select) select.disabled = true;
      if (status) status.textContent = '正在載入本機辨識引擎與模型…';
      if (progress) progress.value = 0;
      try {
        await downloadModel(event => { if (progress) progress.value = Math.round((Number(event.progress) || 0) * 100); });
        await ensureVAD();
        if (status) status.textContent = '離線語音已就緒。音訊只在此裝置處理。';
        if (progress) progress.value = 100;
      } catch (error) {
        if (status) status.textContent = error && error.message || String(error);
      } finally {
        button.disabled = false;
        if (select) select.disabled = false;
      }
    });
  }

  if (root.document) {
    if (root.document.readyState === 'loading') root.document.addEventListener('DOMContentLoaded', mountControls, { once: true });
    else mountControls();
  }
  if (root.navigator && root.navigator.serviceWorker && isSecure) {
    root.addEventListener('load', () => {
      const swUrl = new URL('sw.js', root.document.baseURI);
      root.navigator.serviceWorker.register(swUrl.href, { scope: new URL('./', root.document.baseURI).pathname })
        .catch(error => emitStatus('service-worker-unavailable', { message: error && error.message || String(error) }));
    }, { once: true });
  }
  emitStatus(hasMic ? 'model-not-downloaded' : 'unsupported');
  GD.OfflineVoice = Object.freeze({
    modelInfo: MODEL_INFO,
    get model() { return modelId; },
    get ready() { return !!whisper && (!!vad || !!MicVAD || typeof root.__GD_OFFLINE_VAD_FACTORY__ === 'function'); },
    downloadModel, ensureVAD,
    get isListening() { return isListening; }
  });
})(typeof window !== 'undefined' ? window : globalThis);
