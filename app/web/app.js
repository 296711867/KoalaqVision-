// KoalaqVision Studio Web UI Controller (Hardened)

const STORAGE_SKIN = 'koalaq.skin';
const STORAGE_API = 'koalaq.apiBase';
const MAX_CONSECUTIVE_ERRORS = 5;

const state = {
  apiBase: (localStorage.getItem(STORAGE_API) || '').replace(/\/+$/, ''),
  skin: localStorage.getItem(STORAGE_SKIN) || 'steel',
  mode: 'face',
  online: false,
  modelsLoaded: false,

  // Media lifecycle
  cameraStream: null,
  cameraActive: false,
  cameraOpenSeq: 0,
  staticImageBlob: null,
  staticObjectUrl: null,
  staticImageWidth: 0,
  staticImageHeight: 0,

  // Prediction lifecycle & race guards
  predicting: false,
  inFlight: false,
  abortCtrl: null,
  requestEpoch: 0,
  loopTimer: null,
  loopRafId: null,
  consecutiveErrors: 0,
  registerBusy: false,
  wsPredictPath: null,
  ws: null,
  wsReady: false,
  wsSendTime: 0,
  wsFrameEpoch: 0,
  wsWatchdog: null,
  lastDomRenderAt: 0,

  // Settings
  resolution: '1280x720',
  intervalMs: 0,
  confidence: 0.7,
  topK: 5,
  enableLiveness: true,
  showOverlay: true,
  mirror: true,

  // Telemetry
  predictCount: 0,
  latencyHistory: [],
  recentTickTimes: [],
  lastResult: null,
  lastCaptureDims: { w: 0, h: 0 },
  lastLogSignature: '',
  lastLogAt: 0,
};

const $ = (id) => document.getElementById(id);

const els = {
  shell: $('studioShell'),
  connPill: $('connPill'),
  connLabel: $('connLabel'),
  connPopover: $('connPopover'),
  apiBaseInput: $('apiBaseInput'),
  popMode: $('popMode'),
  popModelStatus: $('popModelStatus'),
  popVectorDim: $('popVectorDim'),
  btnReconnect: $('btnReconnect'),
  btnCloseConnPop: $('btnCloseConnPop'),
  modeBadge: $('modeBadge'),
  skinTrigger: $('skinTrigger'),
  skinPop: $('skinPop'),

  controlCard: $('controlCard'),
  predictStateBadge: $('predictStateBadge'),
  cameraSelect: $('cameraSelect'),
  btnRefreshDevices: $('btnRefreshDevices'),
  resSegmented: $('resSegmented'),
  btnCameraToggle: $('btnCameraToggle'),
  cameraBtnText: $('cameraBtnText'),
  btnStartPredict: $('btnStartPredict'),
  btnStopPredict: $('btnStopPredict'),
  btnSinglePredict: $('btnSinglePredict'),
  btnUploadPredict: $('btnUploadPredict'),
  uploadPredictInput: $('uploadPredictInput'),

  intervalSegmented: $('intervalSegmented'),
  intervalReadout: $('intervalReadout'),
  confRange: $('confRange'),
  confValue: $('confValue'),
  topkRange: $('topkRange'),
  topkValue: $('topkValue'),
  livenessToggleRow: $('livenessToggleRow'),
  chkLiveness: $('chkLiveness'),
  chkOverlay: $('chkOverlay'),
  chkMirror: $('chkMirror'),

  fpsReadout: $('fpsReadout'),
  statLatency: $('statLatency'),
  statCount: $('statCount'),
  statHits: $('statHits'),
  statLiveness: $('statLiveness'),
  statModel: $('statModel'),

  viewport: $('viewport'),
  cameraVideo: $('cameraVideo'),
  staticPreview: $('staticPreview'),
  overlayCanvas: $('overlayCanvas'),
  captureCanvas: $('captureCanvas'),
  stageEmpty: $('stageEmpty'),
  btnEmptyOpenCam: $('btnEmptyOpenCam'),
  btnEmptyUpload: $('btnEmptyUpload'),

  hudCamera: $('hudCamera'),
  hudCameraText: $('hudCameraText'),
  hudPredict: $('hudPredict'),
  hudPredictText: $('hudPredictText'),
  hudMatch: $('hudMatch'),
  hudMatchText: $('hudMatchText'),

  tbCamera: $('tbCamera'),
  tbPredict: $('tbPredict'),
  tbOnce: $('tbOnce'),
  tbMirror: $('tbMirror'),
  tbOverlay: $('tbOverlay'),
  tbSnapshot: $('tbSnapshot'),
  tbFullscreen: $('tbFullscreen'),

  resultTime: $('resultTime'),
  resultHeadline: $('resultHeadline'),
  timingBars: $('timingBars'),
  matchesList: $('matchesList'),

  regModeTag: $('regModeTag'),
  regIdLabel: $('regIdLabel'),
  regIdInput: $('regIdInput'),
  regCustomInput: $('regCustomInput'),
  regLivenessRow: $('regLivenessRow'),
  chkRegLiveness: $('chkRegLiveness'),
  btnCaptureRegister: $('btnCaptureRegister'),
  btnFileRegister: $('btnFileRegister'),
  regFileInput: $('regFileInput'),
  regFeedback: $('regFeedback'),

  libEntityLabel: $('libEntityLabel'),
  libTotalEntities: $('libTotalEntities'),
  libTotalImages: $('libTotalImages'),
  libVectorDim: $('libVectorDim'),
  btnRefreshLibrary: $('btnRefreshLibrary'),
  libraryList: $('libraryList'),

  btnToggleDock: $('btnToggleDock'),
  dockToggleLabel: $('dockToggleLabel'),
  dockAvgLatency: $('dockAvgLatency'),
  btnClearLog: $('btnClearLog'),
  latencyChart: $('latencyChart'),
  logList: $('logList'),
  toasts: $('toasts'),
};

function apiUrl(path) {
  return `${state.apiBase}${path}`;
}

function wsUrl(path) {
  if (state.apiBase) {
    return `${state.apiBase.replace(/^http/i, 'ws')}${path}`;
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}${path}`;
}

function nowTimeStr() {
  return new Date().toTimeString().slice(0, 8);
}

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function addLog(message, tone = 'info', dedupeKey = '') {
  const now = Date.now();
  if (dedupeKey && dedupeKey === state.lastLogSignature && now - state.lastLogAt < 1800) {
    return;
  }
  state.lastLogSignature = dedupeKey;
  state.lastLogAt = now;

  const row = document.createElement('div');
  row.className = `log-line ${tone}`;
  row.innerHTML = `<span class="t">[${nowTimeStr()}]</span><span class="m"></span>`;
  row.querySelector('.m').textContent = message;
  els.logList.prepend(row);
  while (els.logList.children.length > 150) {
    els.logList.removeChild(els.logList.lastChild);
  }
}

function toast(title, detail = '', tone = 'ok') {
  // Keep toast stack clean (max 4 visible)
  while (els.toasts.children.length >= 4) {
    els.toasts.removeChild(els.toasts.firstChild);
  }
  const el = document.createElement('div');
  el.className = `toast ${tone}`;
  el.innerHTML = `
    <span class="toast-dot"></span>
    <div>
      <div class="toast-title"></div>
      ${detail ? '<div class="toast-detail"></div>' : ''}
    </div>
  `;
  el.querySelector('.toast-title').textContent = title;
  if (detail) el.querySelector('.toast-detail').textContent = detail;
  el.addEventListener('click', () => el.remove());
  els.toasts.appendChild(el);
  window.setTimeout(() => el.remove(), 3600);
}

function abortInFlightRequests() {
  state.requestEpoch += 1;
  if (state.abortCtrl) {
    try {
      state.abortCtrl.abort();
    } catch {
      /* ignore */
    }
    state.abortCtrl = null;
  }
  state.inFlight = false;
}

function revokeStaticObjectUrl() {
  if (state.staticObjectUrl) {
    URL.revokeObjectURL(state.staticObjectUrl);
    state.staticObjectUrl = null;
  }
}

/* ---------- Skin Management ---------- */

function applySkin(skin) {
  const valid = ['steel', 'blue-white', 'glass-dark'].includes(skin) ? skin : 'steel';
  state.skin = valid;
  try {
    localStorage.setItem(STORAGE_SKIN, valid);
  } catch {
    /* ignore */
  }
  document.documentElement.dataset.skin = valid;
  els.shell.dataset.skin = valid;
  els.skinPop.querySelectorAll('.skin-option').forEach((btn) => {
    btn.setAttribute('aria-checked', String(btn.dataset.skinPick === valid));
  });
  drawLatencyChart();
}

/* ---------- Backend Status ---------- */

async function checkBackendStatus() {
  els.connPill.className = 'conn-pill warn';
  els.connLabel.textContent = '连接检测中…';
  try {
    const res = await fetch(apiUrl('/api/web/status'), { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const info = await res.json();
    state.online = true;
    state.mode = info.mode || 'face';
    state.modelsLoaded = Boolean(info.models_loaded);
    state.wsPredictPath = info.endpoints?.ws_predict || null;

    els.connPill.className = state.modelsLoaded ? 'conn-pill online' : 'conn-pill warn';
    els.connLabel.textContent = state.modelsLoaded ? '服务已连接 · 模型就绪' : '服务已连接 · 模型未加载';

    els.popMode.textContent = state.mode.toUpperCase();
    els.popModelStatus.textContent = state.modelsLoaded ? '已加载' : '未加载';
    els.popVectorDim.textContent = info.vector_dimension ? `${info.vector_dimension}D` : '--';

    const isFace = state.mode === 'face';
    els.modeBadge.textContent = isFace ? 'FACE · 人脸识别' : 'OBJECT · 物品检索';
    els.livenessToggleRow.hidden = !isFace;
    els.regLivenessRow.hidden = !isFace;
    els.regModeTag.textContent = isFace ? 'FACE' : 'OBJECT';
    els.regIdLabel.textContent = isFace ? '人员 ID (person_id)' : '物品 ID (object_id)';
    els.regIdInput.placeholder = isFace ? '例如：zhangsan / user_001' : '例如：part_a01 / cup_blue';
    els.libEntityLabel.textContent = isFace ? '已注册人数' : '已注册物品数';

    const modelName = isFace
      ? info.models?.face_model_name || 'InsightFace'
      : info.models?.dinov3_model || 'DINOv3';
    els.statModel.textContent = modelName;
    els.statModel.title = modelName;

    addLog(`已连接 KoalaqVision (${state.mode} 模式 · ${modelName})`, state.modelsLoaded ? 'ok' : 'warn');
    refreshLibrary();
  } catch (err) {
    state.online = false;
    state.modelsLoaded = false;
    els.connPill.className = 'conn-pill err';
    els.connLabel.textContent = '后端未连接';
    els.popMode.textContent = '--';
    els.popModelStatus.textContent = '离线';
    addLog(`连接后端失败: ${err.message}`, 'err');
  }
}

/* ---------- Local Camera Controls ---------- */

async function enumerateCameras() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const cams = devices.filter((d) => d.kind === 'videoinput');
    const prev = els.cameraSelect.value;
    els.cameraSelect.innerHTML = '';
    if (cams.length === 0) {
      els.cameraSelect.innerHTML = '<option value="">未检测到摄像头</option>';
      return;
    }
    cams.forEach((cam, idx) => {
      const opt = document.createElement('option');
      opt.value = cam.deviceId;
      opt.textContent = cam.label || `本地摄像头 ${idx + 1}`;
      els.cameraSelect.appendChild(opt);
    });
    if (prev && cams.some((c) => c.deviceId === prev)) {
      els.cameraSelect.value = prev;
    }
  } catch (err) {
    addLog(`枚举摄像头失败: ${err.message}`, 'warn');
  }
}

async function startCamera() {
  if (!navigator.mediaDevices?.getUserMedia) {
    toast('当前浏览器不支持摄像头', '请在 localhost 或 HTTPS 环境下使用 Chrome / Edge', 'err');
    addLog('navigator.mediaDevices.getUserMedia 不可用', 'err');
    return;
  }

  const seq = ++state.cameraOpenSeq;
  stopCamera(true, false);

  const [width, height] = state.resolution.split('x').map(Number);
  const deviceId = els.cameraSelect.value;
  const constraints = {
    audio: false,
    video: {
      width: { ideal: width },
      height: { ideal: height },
      ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: 'user' }),
    },
  };

  try {
    addLog(`正在打开本地摄像头 (${state.resolution})…`);
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (firstErr) {
      // Fallback if exact deviceId was unplugged or resolution constraint rejected
      if (deviceId && (firstErr.name === 'OverconstrainedError' || firstErr.name === 'NotFoundError')) {
        stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
      } else {
        throw firstErr;
      }
    }

    // Guard against stale async resolution if user closed or re-opened camera meanwhile
    if (seq !== state.cameraOpenSeq) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }

    revokeStaticObjectUrl();
    state.staticImageBlob = null;
    state.staticImageWidth = 0;
    state.staticImageHeight = 0;
    state.cameraStream = stream;
    state.cameraActive = true;
    state.lastResult = null;

    const track = stream.getVideoTracks()[0];
    if (track) {
      track.addEventListener('ended', () => {
        if (state.cameraStream === stream) {
          stopCamera(true);
          toast('摄像头连接已断开', '设备可能被拔出或被其他程序占用', 'warn');
          addLog('本地摄像头视频流意外中断', 'warn');
        }
      });
    }

    els.staticPreview.hidden = true;
    els.cameraVideo.hidden = false;
    els.cameraVideo.srcObject = stream;
    await els.cameraVideo.play();
    els.stageEmpty.hidden = true;

    await enumerateCameras();
    const settings = track?.getSettings?.() || {};
    const actualRes = settings.width && settings.height ? `${settings.width}×${settings.height}` : state.resolution;

    updateCameraUI(true, actualRes);
    resizeOverlay();
    toast('本地摄像头已开启', actualRes, 'ok');
    addLog(`本地摄像头已就绪 (${actualRes})`, 'ok');
  } catch (err) {
    if (seq !== state.cameraOpenSeq) return;
    updateCameraUI(false);
    const hint = err.name === 'NotAllowedError'
      ? '请在浏览器地址栏允许摄像头权限'
      : err.name === 'NotFoundError'
      ? '未找到可用的本地摄像头设备'
      : err.name === 'NotReadableError'
      ? '摄像头正被其他应用占用，请关闭后重试'
      : err.message;
    toast('开启摄像头失败', hint, 'err');
    addLog(`开启摄像头失败: ${hint}`, 'err');
  }
}

function stopCamera(silent = false, bumpSeq = true) {
  if (bumpSeq) state.cameraOpenSeq += 1;
  if (state.predicting) stopPrediction(true);
  abortInFlightRequests();

  if (state.cameraStream) {
    state.cameraStream.getTracks().forEach((t) => t.stop());
    state.cameraStream = null;
  }
  state.cameraActive = false;
  state.lastResult = null;
  els.cameraVideo.srcObject = null;
  els.hudMatch.hidden = true;
  clearOverlay();

  if (!state.staticImageBlob) {
    els.stageEmpty.hidden = false;
  }
  updateCameraUI(false);
  if (!silent) {
    toast('摄像头已关闭', '', 'warn');
    addLog('本地摄像头已关闭', 'warn');
  }
}

function updateCameraUI(active, resText = '') {
  els.btnCameraToggle.classList.toggle('active-cam', active);
  els.cameraBtnText.textContent = active ? '关闭本地摄像头' : '开启本地摄像头';
  els.tbCamera.textContent = active ? '关闭摄像头' : '开启摄像头';
  els.tbCamera.classList.toggle('on', active);

  const hasMedia = active || Boolean(state.staticImageBlob);
  els.btnStartPredict.disabled = !active || state.predicting;
  els.btnSinglePredict.disabled = !hasMedia;
  els.tbPredict.disabled = !active;
  els.tbOnce.disabled = !hasMedia;
  els.tbSnapshot.disabled = !hasMedia;

  els.hudCamera.classList.toggle('live', active);
  els.hudCameraText.textContent = active
    ? `摄像头已开启 · ${resText || state.resolution}`
    : state.staticImageBlob
    ? `静态图片 · ${state.staticImageWidth}×${state.staticImageHeight}`
    : '摄像头未开启';
}

/* ---------- Frame Capture & Prediction Loop ---------- */

async function grabCurrentFrameBlob(turbo = false) {
  if (state.cameraActive && els.cameraVideo.readyState >= 2 && els.cameraVideo.videoWidth > 0) {
    const vw = els.cameraVideo.videoWidth;
    const vh = els.cameraVideo.videoHeight;
    const maxW = turbo ? 640 : 960;
    const quality = turbo ? 0.72 : 0.88;
    const scale = vw > maxW ? maxW / vw : 1;
    const cw = Math.round(vw * scale);
    const ch = Math.round(vh * scale);

    els.captureCanvas.width = cw;
    els.captureCanvas.height = ch;
    const ctx = els.captureCanvas.getContext('2d');
    ctx.drawImage(els.cameraVideo, 0, 0, cw, ch);
    state.lastCaptureDims = { w: cw, h: ch };

    return new Promise((resolve) => {
      els.captureCanvas.toBlob((blob) => resolve(blob), 'image/jpeg', quality);
    });
  }

  if (state.staticImageBlob) {
    state.lastCaptureDims = { w: state.staticImageWidth, h: state.staticImageHeight };
    return state.staticImageBlob;
  }

  return null;
}

function sendWsConfig() {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    try {
      state.ws.send(JSON.stringify({ confidence: state.confidence, top_k: state.topK }));
    } catch {
      /* ignore */
    }
  }
}

function clearWsWatchdog() {
  if (state.wsWatchdog) {
    window.clearTimeout(state.wsWatchdog);
    state.wsWatchdog = null;
  }
}

function closePredictWebSocket() {
  clearWsWatchdog();
  state.wsReady = false;
  if (state.ws) {
    try {
      state.ws.onopen = null;
      state.ws.onmessage = null;
      state.ws.onerror = null;
      state.ws.onclose = null;
      state.ws.close();
    } catch {
      /* ignore */
    }
    state.ws = null;
  }
}

function pumpWsFrame() {
  if (!state.predicting || !state.wsReady || !state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  if (state.inFlight) return;
  const epoch = state.requestEpoch;
  state.inFlight = true;
  state.wsFrameEpoch = epoch;

  grabCurrentFrameBlob(true)
    .then((blob) => {
      if (!state.predicting || epoch !== state.requestEpoch || !state.ws || state.ws.readyState !== WebSocket.OPEN) {
        state.inFlight = false;
        return null;
      }
      if (!blob) {
        // Video momentarily not ready (e.g., resolution switch): retry shortly instead of stalling stream
        state.inFlight = false;
        state.loopTimer = window.setTimeout(pumpWsFrame, 100);
        return null;
      }
      return blob.arrayBuffer();
    })
    .then((buf) => {
      if (!buf) return;
      if (!state.predicting || epoch !== state.requestEpoch || !state.ws || state.ws.readyState !== WebSocket.OPEN) {
        state.inFlight = false;
        return;
      }
      state.wsSendTime = performance.now();
      clearWsWatchdog();
      state.wsWatchdog = window.setTimeout(() => {
        if (state.ws && state.inFlight) {
          addLog('WebSocket 响应超时 (8s)，正在重建通道…', 'warn');
          try {
            state.ws.close();
          } catch {
            /* ignore */
          }
        }
      }, 8000);
      state.ws.send(buf);
    })
    .catch(() => {
      clearWsWatchdog();
      state.inFlight = false;
      if (state.predicting && state.wsReady) {
        state.loopTimer = window.setTimeout(pumpWsFrame, 150);
      }
    });
}

function startWsStream() {
  closePredictWebSocket();
  if (!state.wsPredictPath) return false;

  try {
    const ws = new WebSocket(wsUrl(state.wsPredictPath));
    ws.binaryType = 'arraybuffer';
    state.ws = ws;

    ws.onopen = () => {
      if (state.ws !== ws || !state.predicting) {
        ws.close();
        return;
      }
      state.wsReady = true;
      state.consecutiveErrors = 0;
      sendWsConfig();
      pumpWsFrame();
    };

    ws.onmessage = (ev) => {
      if (state.ws !== ws) return;
      clearWsWatchdog();
      state.inFlight = false;
      if (!state.predicting || state.wsFrameEpoch !== state.requestEpoch) return;

      const elapsedMs = Math.max(1, Math.round(performance.now() - state.wsSendTime));
      let json = null;
      try {
        json = JSON.parse(ev.data);
      } catch {
        /* ignore */
      }

      state.predictCount += 1;
      recordLatency(elapsedMs, true);

      const now = performance.now();
      const allowDomUpdate = now - state.lastDomRenderAt >= 100;

      if (!json || json.code !== 0) {
        state.lastResult = null;
        clearOverlay();
        if (allowDomUpdate) {
          state.lastDomRenderAt = now;
          renderPredictionError(json?.message || '预测异常', elapsedMs);
        }
      } else {
        state.lastResult = json.data;
        drawOverlay(json.data);
        if (allowDomUpdate) {
          state.lastDomRenderAt = now;
          renderPredictionResult(json.data, elapsedMs);
        }
      }

      if (state.predicting) {
        if (state.intervalMs === 0) {
          state.loopRafId = window.requestAnimationFrame(() => {
            state.loopRafId = null;
            pumpWsFrame();
          });
        } else {
          state.loopTimer = window.setTimeout(pumpWsFrame, state.intervalMs);
        }
      }
    };

    ws.onerror = () => {
      if (state.ws !== ws) return;
      state.wsReady = false;
      state.inFlight = false;
    };

    ws.onclose = () => {
      if (state.ws !== ws) return;
      state.ws = null;
      state.wsReady = false;
      state.inFlight = false;
      // Seamless fallback to HTTP loop if still predicting
      if (state.predicting) {
        addLog('WebSocket 断开，已自动切换 HTTP 预测通道', 'warn');
        scheduleNextTick(state.intervalMs);
      }
    };

    return true;
  } catch {
    return false;
  }
}

function startPrediction() {
  if (!state.cameraActive) {
    if (state.staticImageBlob) {
      runSinglePrediction();
      return;
    }
    toast('请先开启本地摄像头', '点击「开启本地摄像头」后再开始实时预测', 'warn');
    return;
  }
  if (state.predicting) return;

  state.predicting = true;
  state.consecutiveErrors = 0;
  state.recentTickTimes = [];
  state.lastDomRenderAt = 0;
  updatePredictionUI();

  const useWs = state.intervalMs === 0 && Boolean(state.wsPredictPath);
  const modeLabel = useWs ? 'WebSocket 极速模式 (0ms)' : `间隔 ${state.intervalMs}ms`;
  addLog(`开始连续预测（${modeLabel} · 阈值 ${state.confidence.toFixed(2)}）`, 'ok');
  toast('已开始实时预测', modeLabel, 'ok');

  if (useWs && startWsStream()) {
    return;
  }
  scheduleNextTick(0);
}

function stopPrediction(silent = false) {
  const wasRunning = state.predicting || Boolean(state.loopTimer) || Boolean(state.loopRafId) || Boolean(state.ws);
  state.predicting = false;
  if (state.loopTimer) {
    window.clearTimeout(state.loopTimer);
    state.loopTimer = null;
  }
  if (state.loopRafId) {
    window.cancelAnimationFrame(state.loopRafId);
    state.loopRafId = null;
  }
  closePredictWebSocket();
  abortInFlightRequests();
  state.lastResult = null;
  els.hudMatch.hidden = true;
  clearOverlay();
  updatePredictionUI();
  if (wasRunning && !silent) {
    addLog('已停止预测', 'warn');
    toast('已停止预测', '', 'warn');
  }
}

function scheduleNextTick(delayMs) {
  if (!state.predicting) return;
  if (delayMs === 0) {
    state.loopRafId = window.requestAnimationFrame(async () => {
      state.loopRafId = null;
      if (!state.predicting) return;
      await runSinglePrediction();
      if (state.predicting && !state.wsReady) {
        scheduleNextTick(state.intervalMs);
      }
    });
    return;
  }
  state.loopTimer = window.setTimeout(async () => {
    state.loopTimer = null;
    if (!state.predicting) return;
    await runSinglePrediction();
    if (state.predicting && !state.wsReady) {
      scheduleNextTick(state.intervalMs);
    }
  }, delayMs);
}

function updatePredictionUI() {
  const on = state.predicting;
  const hasMedia = state.cameraActive || Boolean(state.staticImageBlob);

  els.controlCard.classList.toggle('predicting', on);
  els.viewport.classList.toggle('predicting', on);
  els.btnStartPredict.disabled = on || !state.cameraActive;
  els.btnStopPredict.disabled = !on;
  els.btnSinglePredict.disabled = !hasMedia;
  els.tbPredict.disabled = !state.cameraActive;
  els.tbPredict.textContent = on ? '停止预测' : '开始预测';
  els.tbPredict.classList.toggle('danger-on', on);

  els.predictStateBadge.textContent = on ? '预测中' : '待机';
  els.predictStateBadge.className = on ? 'badge live' : 'badge';

  els.hudPredict.classList.toggle('running', on);
  els.hudPredictText.textContent = on ? '实时预测运行中…' : '预测待机';
}

async function runSinglePrediction() {
  if (state.wsReady && state.predicting) {
    pumpWsFrame();
    return;
  }
  if (state.inFlight) return;
  const blob = await grabCurrentFrameBlob();
  if (!blob) return;

  const epoch = state.requestEpoch;
  const ctrl = new AbortController();
  state.abortCtrl = ctrl;
  state.inFlight = true;
  const t0 = performance.now();

  try {
    const form = new FormData();
    form.append('file', blob, 'frame.jpg');
    form.append('confidence', String(state.confidence));
    form.append('top_k', String(state.topK));
    form.append('save_temp', 'false');
    if (state.mode === 'face') {
      form.append('enable_liveness', String(state.enableLiveness));
    }

    const endpoint = state.mode === 'face' ? '/api/face/match/file' : '/api/object/match/file';
    const res = await fetch(apiUrl(endpoint), {
      method: 'POST',
      body: form,
      signal: ctrl.signal,
    });

    // Discard stale response if stopped / camera changed during flight
    if (epoch !== state.requestEpoch) return;

    const json = await res.json().catch(() => null);
    const elapsedMs = Math.round(performance.now() - t0);

    if (res.status >= 500) {
      handleTransportError(`HTTP ${res.status}`, elapsedMs);
      return;
    }

    state.consecutiveErrors = 0;
    state.predictCount += 1;
    recordLatency(elapsedMs);

    if (!res.ok || !json || json.code !== 0) {
      const msg = json?.message || json?.detail?.message || `HTTP ${res.status}`;
      state.lastResult = null;
      renderPredictionError(msg, elapsedMs);
      clearOverlay();
      return;
    }

    state.lastResult = json.data;
    renderPredictionResult(json.data, elapsedMs);
    drawOverlay(json.data);
  } catch (err) {
    if (err.name === 'AbortError' || epoch !== state.requestEpoch) return;
    const elapsedMs = Math.round(performance.now() - t0);
    handleTransportError(`网络请求失败: ${err.message}`, elapsedMs);
  } finally {
    if (state.abortCtrl === ctrl) {
      state.abortCtrl = null;
      state.inFlight = false;
    }
  }
}

function handleTransportError(msg, elapsedMs) {
  state.consecutiveErrors += 1;
  state.lastResult = null;
  clearOverlay();
  renderPredictionError(msg, elapsedMs);

  if (state.predicting && state.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
    stopPrediction(true);
    toast('后端连续异常，已自动暂停预测', msg, 'err');
    addLog(`连续 ${MAX_CONSECUTIVE_ERRORS} 次失败，已自动停止预测`, 'err');
    checkBackendStatus();
  }
}

/* ---------- Rendering Results & Overlay ---------- */

function recordLatency(ms, isWs = false) {
  state.latencyHistory.push(ms);
  if (state.latencyHistory.length > 40) state.latencyHistory.shift();

  const now = performance.now();
  state.recentTickTimes.push(now);
  if (state.recentTickTimes.length > 15) state.recentTickTimes.shift();

  let fps = 0;
  if (state.recentTickTimes.length >= 2) {
    const spanSec = (state.recentTickTimes[state.recentTickTimes.length - 1] - state.recentTickTimes[0]) / 1000;
    if (spanSec > 0.05) {
      fps = (state.recentTickTimes.length - 1) / spanSec;
    }
  } else if (ms > 0) {
    fps = 1000 / ms;
  }

  const fpsVal = Math.min(60, fps).toFixed(1);
  const avg = Math.round(state.latencyHistory.reduce((a, b) => a + b, 0) / state.latencyHistory.length);
  els.statLatency.textContent = `${ms} ms`;
  els.statCount.textContent = `${state.predictCount} 次`;
  els.fpsReadout.textContent = `${fpsVal} FPS`;
  els.dockAvgLatency.textContent = `平均耗时 ${avg} ms`;
  if (state.predicting) {
    els.hudPredictText.textContent = isWs ? `WS 极速 · ${fpsVal} FPS · ${ms} ms` : `预测中 · ${fpsVal} FPS · ${ms} ms`;
  }
  if (!isWs || now - state.lastDomRenderAt >= 100) {
    drawLatencyChart();
  }
}

function renderPredictionError(msg, elapsedMs) {
  els.resultTime.textContent = `${elapsedMs} ms`;
  els.resultHeadline.className = 'result-headline';
  els.resultHeadline.textContent = msg;
  els.timingBars.hidden = true;
  els.statHits.textContent = '0';
  els.hudMatch.hidden = true;

  if (/no face/i.test(msg)) {
    els.statLiveness.textContent = '--';
    els.statLiveness.style.color = '';
    els.matchesList.innerHTML = '<div class="empty-mini">当前画面未检测到人脸，请调整光线或角度。</div>';
    addLog(`未检测到人脸 (${elapsedMs}ms)`, 'info', 'no-face');
  } else {
    els.matchesList.innerHTML = `<div class="empty-mini">${escapeHtml(msg)}</div>`;
    addLog(`预测返回: ${msg} (${elapsedMs}ms)`, 'warn');
  }
}

function renderPredictionResult(data, elapsedMs) {
  const groups = data.grouped_matches || [];
  const totalMatches = data.total_matches ?? groups.length;
  els.resultTime.textContent = `${elapsedMs} ms`;
  els.statHits.textContent = String(totalMatches);

  if (data.liveness) {
    const passed = data.liveness.passed;
    els.statLiveness.textContent = `${passed ? '真实活体' : '疑似攻击'} (${(data.liveness.score * 100).toFixed(1)}%)`;
    els.statLiveness.style.color = passed ? 'var(--ok)' : 'var(--err)';
  } else {
    els.statLiveness.textContent = state.mode === 'face' ? '未开启' : 'N/A';
    els.statLiveness.style.color = '';
  }

  const faceCount = Array.isArray(data.faces) ? data.faces.length : data.query_face?.bbox ? 1 : 0;
  if (groups.length > 0) {
    const top = groups[0];
    const id = top.person_id || top.object_id || '未知目标';
    const pct = (Number(top.max_similarity || 0) * 100).toFixed(1);
    els.resultHeadline.className = 'result-headline';
    els.resultHeadline.textContent = `最佳匹配：${id}（${pct}%）`;
    els.hudMatch.hidden = false;
    els.hudMatchText.textContent = `命中 ${id} · ${pct}%`;
    addLog(`检测到 ${faceCount} 张人脸 · 命中 ${id} (${pct}%) · ${elapsedMs}ms`, 'ok', `hit:${id}`);
  } else {
    els.resultHeadline.className = 'result-headline muted';
    els.resultHeadline.textContent = data.query_face
      ? `已检测到 ${faceCount} 张人脸（置信度 ${(data.query_face.score * 100).toFixed(0)}%），底库暂无匹配`
      : '未找到高于阈值的匹配结果';
    els.hudMatch.hidden = !data.query_face?.bbox;
    if (data.query_face?.bbox) {
      els.hudMatchText.textContent = `检测到 ${faceCount} 张人脸 · ${(data.query_face.score * 100).toFixed(0)}%`;
      addLog(
        `检测到 ${faceCount} 张人脸 · 置信度 ${(data.query_face.score * 100).toFixed(0)}% · 底库未匹配 · ${elapsedMs}ms`,
        'info',
        `face:${faceCount}`,
      );
    }
  }

  if (data.processing_time) {
    const pt = data.processing_time;
    const total = Math.max(pt.total || 0.001, 0.001);
    const stages = Object.entries(pt).filter(([k]) => k !== 'total');
    els.timingBars.hidden = stages.length === 0;
    els.timingBars.innerHTML = stages
      .map(([k, v]) => {
        const pct = Math.min(100, Math.max(4, Math.round((Number(v) / total) * 100)));
        return `
          <div class="timing-row">
            <span class="ellipsis">${escapeHtml(k)}</span>
            <div class="timing-track"><div class="timing-fill" style="width:${pct}%"></div></div>
            <span class="mono" style="text-align:right">${Math.round(Number(v) * 1000)}ms</span>
          </div>
        `;
      })
      .join('');
  } else {
    els.timingBars.hidden = true;
  }

  if (groups.length === 0) {
    els.matchesList.innerHTML = '<div class="empty-mini">当前帧无匹配目标，可前往「抓拍注册」录入底库。</div>';
    return;
  }

  els.matchesList.innerHTML = groups
    .map((g, idx) => {
      const id = g.person_id || g.object_id || `目标 ${idx + 1}`;
      const score = Number(g.max_similarity || 0);
      const pct = Math.min(100, Math.max(0, Math.round(score * 100)));
      const samples = g.faces || g.images || [];
      const firstThumb = samples[0]?.img_face_url || samples[0]?.img_object_url || samples[0]?.img_url;
      const thumbHtml = firstThumb
        ? `<img class="match-thumb" src="${escapeHtml(apiUrl(firstThumb))}" alt="${escapeHtml(id)}" />`
        : `<div class="match-thumb">#${idx + 1}</div>`;

      return `
        <div class="match-card">
          ${thumbHtml}
          <div class="match-info">
            <div class="match-top">
              <span class="match-id">${escapeHtml(id)}</span>
              <span class="match-score">${(score * 100).toFixed(1)}%</span>
            </div>
            <div class="sim-bar"><span style="width:${pct}%"></span></div>
            <div class="sub">匹配样本 ${samples.length} 张</div>
          </div>
        </div>
      `;
    })
    .join('');
}

function resizeOverlay() {
  const rect = els.viewport.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const dpr = window.devicePixelRatio || 1;
  els.overlayCanvas.width = Math.max(1, Math.round(rect.width * dpr));
  els.overlayCanvas.height = Math.max(1, Math.round(rect.height * dpr));
  if (state.lastResult) drawOverlay(state.lastResult);
}

function clearOverlay() {
  const ctx = els.overlayCanvas.getContext('2d');
  ctx.clearRect(0, 0, els.overlayCanvas.width, els.overlayCanvas.height);
}

function drawOverlay(data) {
  const vpRect = els.viewport.getBoundingClientRect();
  if (!vpRect.width || !vpRect.height) return;
  const dpr = window.devicePixelRatio || 1;
  const targetW = Math.max(1, Math.round(vpRect.width * dpr));
  const targetH = Math.max(1, Math.round(vpRect.height * dpr));
  if (els.overlayCanvas.width !== targetW || els.overlayCanvas.height !== targetH) {
    els.overlayCanvas.width = targetW;
    els.overlayCanvas.height = targetH;
  }

  clearOverlay();
  if (!state.showOverlay || !data) return;

  const faces = Array.isArray(data.faces) && data.faces.length > 0
    ? data.faces
    : data.query_face?.bbox
    ? [data.query_face]
    : [];
  if (faces.length === 0) return;

  const { w: capW, h: capH } = state.lastCaptureDims;
  if (!capW || !capH) return;

  const mediaW = state.cameraActive ? els.cameraVideo.videoWidth : state.staticImageWidth;
  const mediaH = state.cameraActive ? els.cameraVideo.videoHeight : state.staticImageHeight;
  if (!mediaW || !mediaH) return;

  const ctx = els.overlayCanvas.getContext('2d');
  ctx.save();
  ctx.scale(dpr, dpr);

  const scale = Math.min(vpRect.width / mediaW, vpRect.height / mediaH);
  const drawW = mediaW * scale;
  const drawH = mediaH * scale;
  const offsetX = (vpRect.width - drawW) / 2;
  const offsetY = (vpRect.height - drawH) / 2;

  const mapX = (px) => {
    const x = (px / capW) * drawW + offsetX;
    return state.cameraActive && state.mirror ? vpRect.width - x : x;
  };
  const mapY = (py) => (py / capH) * drawH + offsetY;

  faces.forEach((face, idx) => {
    if (!face?.bbox) return;
    const [bx1, by1, bx2, by2] = face.bbox;
    const rawX1 = mapX(bx1);
    const rawX2 = mapX(bx2);
    const x1 = Math.min(rawX1, rawX2);
    const x2 = Math.max(rawX1, rawX2);
    const y1 = mapY(by1);
    const y2 = mapY(by2);

    const bw = x2 - x1;
    const bh = y2 - y1;
    if (bw < 2 || bh < 2) return;

    const hit = face.match || (idx === 0 ? data.grouped_matches?.[0] : null);
    const hitId = hit?.person_id || hit?.object_id;
    const hitScore = hit?.similarity ?? hit?.max_similarity;
    const color = hitId ? '#3bb273' : '#707ce3';

    ctx.fillStyle = hitId ? 'rgba(59, 178, 115, 0.10)' : 'rgba(112, 124, 227, 0.10)';
    ctx.fillRect(x1, y1, bw, bh);

    ctx.strokeStyle = hitId ? 'rgba(59, 178, 115, 0.45)' : 'rgba(112, 124, 227, 0.45)';
    ctx.lineWidth = 1;
    ctx.strokeRect(x1, y1, bw, bh);

    ctx.strokeStyle = color;
    ctx.lineWidth = 2.6;
    const corner = Math.max(12, Math.min(26, Math.min(bw, bh) * 0.24));
    ctx.beginPath();
    ctx.moveTo(x1, y1 + corner); ctx.lineTo(x1, y1); ctx.lineTo(x1 + corner, y1);
    ctx.moveTo(x2 - corner, y1); ctx.lineTo(x2, y1); ctx.lineTo(x2, y1 + corner);
    ctx.moveTo(x2, y2 - corner); ctx.lineTo(x2, y2); ctx.lineTo(x2 - corner, y2);
    ctx.moveTo(x1 + corner, y2); ctx.lineTo(x1, y2); ctx.lineTo(x1, y2 - corner);
    ctx.stroke();

    if (Array.isArray(face.landmarks)) {
      ctx.fillStyle = '#99b3ef';
      for (const pt of face.landmarks) {
        if (!Array.isArray(pt) || pt.length < 2) continue;
        const lx = mapX(pt[0]);
        const ly = mapY(pt[1]);
        ctx.beginPath();
        ctx.arc(lx, ly, 2.8, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    const label = hitId
      ? `${hitId} · ${(Number(hitScore) * 100).toFixed(1)}%`
      : `Face · ${(Number(face.score || 0) * 100).toFixed(0)}%`;

    ctx.font = '600 12px "975 Yuan UI", system-ui, sans-serif';
    const textW = ctx.measureText(label).width;
    const pillW = textW + 18;
    const pillH = 24;
    const pillX = Math.max(8, Math.min(vpRect.width - pillW - 8, x1));
    const pillY = y1 > 34 ? y1 - pillH - 6 : y2 + 6;

    ctx.fillStyle = 'rgba(18, 22, 32, 0.88)';
    roundRect(ctx, pillX, pillY, pillW, pillH, 7);
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.3;
    ctx.stroke();

    ctx.fillStyle = '#edf3fd';
    ctx.fillText(label, pillX + 9, pillY + 16);
  });

  ctx.restore();
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/* ---------- Latency Sparkline ---------- */

function drawLatencyChart() {
  const canvas = els.latencyChart;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);

  const w = rect.width;
  const h = rect.height;
  ctx.clearRect(0, 0, w, h);

  ctx.strokeStyle = state.skin === 'blue-white' ? 'rgba(31,56,88,0.08)' : 'rgba(255,255,255,0.06)';
  ctx.lineWidth = 1;
  for (let i = 1; i <= 2; i++) {
    const y = Math.round((h / 3) * i) + 0.5;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  const pts = state.latencyHistory;
  if (pts.length < 2) return;
  const maxVal = Math.max(80, ...pts) * 1.15;
  const accent = getComputedStyle(els.shell).getPropertyValue('--accent').trim() || '#5e6ad2';

  ctx.beginPath();
  pts.forEach((v, i) => {
    const x = (i / (pts.length - 1)) * w;
    const y = h - (v / maxVal) * (h - 8) - 4;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = accent;
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.lineTo(w, h);
  ctx.lineTo(0, h);
  ctx.closePath();
  ctx.fillStyle = state.skin === 'blue-white' ? 'rgba(35,109,213,0.12)' : 'rgba(94,106,210,0.18)';
  ctx.fill();
}

/* ---------- Register & Library Management ---------- */

async function registerFromBlob(blob) {
  if (state.registerBusy) return;
  const entityId = els.regIdInput.value.trim();
  if (!entityId) {
    toast('请输入目标 ID', '', 'warn');
    els.regIdInput.focus();
    return;
  }

  const custom = els.regCustomInput.value.trim();
  if (custom) {
    try {
      const parsed = JSON.parse(custom);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('必须为 JSON 对象');
      }
    } catch (err) {
      els.regFeedback.hidden = false;
      els.regFeedback.className = 'callout small err';
      els.regFeedback.textContent = `自定义元数据 JSON 格式错误：${err.message}`;
      return;
    }
  }

  state.registerBusy = true;
  els.btnCaptureRegister.disabled = true;
  els.btnFileRegister.disabled = true;

  const form = new FormData();
  form.append('file', blob, 'register.jpg');
  if (state.mode === 'face') {
    form.append('person_id', entityId);
    form.append('enable_liveness', String(els.chkRegLiveness.checked));
  } else {
    form.append('object_id', entityId);
  }
  if (custom) form.append('custom_data', custom);

  const endpoint = state.mode === 'face' ? '/api/face/train/file' : '/api/object/train/file';
  els.regFeedback.hidden = false;
  els.regFeedback.className = 'callout small';
  els.regFeedback.textContent = '正在提取特征并写入向量库…';

  try {
    const res = await fetch(apiUrl(endpoint), { method: 'POST', body: form });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json || json.code !== 0) {
      throw new Error(json?.message || json?.detail?.message || `HTTP ${res.status}`);
    }
    els.regFeedback.className = 'callout small ok';
    els.regFeedback.textContent = `注册成功：${entityId}（image_id: ${json.data?.image_id?.slice(0, 8) || '--'}）`;
    toast('注册入库成功', entityId, 'ok');
    addLog(`注册入库成功: ${entityId}`, 'ok');
    refreshLibrary();
  } catch (err) {
    els.regFeedback.className = 'callout small err';
    els.regFeedback.textContent = `注册失败：${err.message}`;
    toast('注册失败', err.message, 'err');
    addLog(`注册失败: ${err.message}`, 'err');
  } finally {
    state.registerBusy = false;
    els.btnCaptureRegister.disabled = false;
    els.btnFileRegister.disabled = false;
  }
}

async function refreshLibrary() {
  if (!state.online) return;
  const isFace = state.mode === 'face';
  const statsUrl = isFace ? '/api/face/person/stats/summary' : '/api/object/stats/summary';
  const listUrl = isFace ? '/api/face/person/list' : '/api/object/list';

  try {
    const [statsRes, listRes] = await Promise.all([
      fetch(apiUrl(statsUrl), { cache: 'no-store' }),
      fetch(apiUrl(listUrl), { cache: 'no-store' }),
    ]);
    const statsJson = await statsRes.json().catch(() => null);
    const listJson = await listRes.json().catch(() => null);

    if (statsJson?.code === 0 && statsJson.data) {
      const d = statsJson.data;
      els.libTotalEntities.textContent = String(d.total_persons ?? d.total_objects ?? 0);
      els.libTotalImages.textContent = String(d.total_faces ?? d.total_images ?? 0);
      els.libVectorDim.textContent = d.vector_dimension ? `${d.vector_dimension}D` : '--';
    }

    const items = listJson?.data?.persons || listJson?.data?.objects || [];
    if (items.length === 0) {
      els.libraryList.innerHTML = '<div class="empty-mini">底库暂无记录，可通过「抓拍注册」添加。</div>';
      return;
    }

    els.libraryList.innerHTML = items
      .map((item) => {
        const id = item.person_id || item.object_id;
        const count = item.image_count ?? 0;
        const thumb = item.thumbnail
          ? `<img class="lib-thumb" src="${escapeHtml(apiUrl(item.thumbnail))}" alt="${escapeHtml(id)}" />`
          : `<div class="lib-thumb">${escapeHtml(id.slice(0, 2).toUpperCase())}</div>`;
        return `
          <div class="library-item">
            <div class="lib-meta">
              ${thumb}
              <div style="min-width:0">
                <div class="match-id">${escapeHtml(id)}</div>
                <div class="sub">${count} 张样本</div>
              </div>
            </div>
            <button type="button" class="btn xs ghost" data-del-id="${escapeHtml(id)}">删除</button>
          </div>
        `;
      })
      .join('');

    els.libraryList.querySelectorAll('[data-del-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.delId;
        btn.disabled = true;
        const delUrl = isFace ? `/api/face/person/${encodeURIComponent(id)}` : `/api/object/${encodeURIComponent(id)}`;
        try {
          const r = await fetch(apiUrl(delUrl), { method: 'DELETE' });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          toast('已删除记录', id, 'warn');
          addLog(`已删除底库目标: ${id}`, 'warn');
          refreshLibrary();
        } catch (err) {
          btn.disabled = false;
          toast('删除失败', err.message, 'err');
        }
      });
    });
  } catch {
    els.libraryList.innerHTML = '<div class="empty-mini">暂无法读取底库（请确认后端服务与向量库已启动）</div>';
  }
}

/* ---------- Static Image Fallback & Composite Snapshot ---------- */

function loadStaticImageFile(file) {
  if (!file || !file.type.startsWith('image/')) {
    toast('不支持的文件格式', '请选择 PNG / JPG / WebP 图片', 'warn');
    return;
  }
  stopCamera(true);
  revokeStaticObjectUrl();
  state.staticImageBlob = file;
  const url = URL.createObjectURL(file);
  state.staticObjectUrl = url;

  els.staticPreview.onload = () => {
    state.staticImageWidth = els.staticPreview.naturalWidth;
    state.staticImageHeight = els.staticPreview.naturalHeight;
    els.cameraVideo.hidden = true;
    els.staticPreview.hidden = false;
    els.stageEmpty.hidden = true;
    updateCameraUI(false);
    resizeOverlay();
    addLog(`已加载本地图片: ${file.name} (${state.staticImageWidth}×${state.staticImageHeight})`, 'ok');
    runSinglePrediction();
  };
  els.staticPreview.onerror = () => {
    revokeStaticObjectUrl();
    state.staticImageBlob = null;
    toast('图片加载失败', file.name, 'err');
  };
  els.staticPreview.src = url;
}

function downloadSnapshot() {
  if (!state.cameraActive && !state.staticImageBlob) return;

  const vpRect = els.viewport.getBoundingClientRect();
  const out = document.createElement('canvas');
  const w = Math.max(1, Math.round(vpRect.width));
  const h = Math.max(1, Math.round(vpRect.height));
  out.width = w;
  out.height = h;
  const ctx = out.getContext('2d');

  // Fill stage background
  ctx.fillStyle = '#1b2434';
  ctx.fillRect(0, 0, w, h);

  const srcEl = state.cameraActive ? els.cameraVideo : els.staticPreview;
  const mw = state.cameraActive ? els.cameraVideo.videoWidth : state.staticImageWidth;
  const mh = state.cameraActive ? els.cameraVideo.videoHeight : state.staticImageHeight;

  if (mw > 0 && mh > 0) {
    const scale = Math.min(w / mw, h / mh);
    const dw = mw * scale;
    const dh = mh * scale;
    const ox = (w - dw) / 2;
    const oy = (h - dh) / 2;

    ctx.save();
    if (state.cameraActive && state.mirror) {
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(srcEl, ox, oy, dw, dh);
    ctx.restore();
  }

  if (state.showOverlay) {
    ctx.drawImage(els.overlayCanvas, 0, 0, w, h);
  }

  out.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `koalaq-${new Date().toISOString().replace(/[:.]/g, '-')}.png`;
    a.click();
    URL.revokeObjectURL(url);
    toast('已保存当前画面截图 (含叠加框)', '', 'ok');
  }, 'image/png');
}

/* ---------- Event Wiring ---------- */

function bindEvents() {
  // Skin switcher
  els.skinTrigger.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = els.skinPop.hidden;
    els.skinPop.hidden = !open;
    els.skinTrigger.setAttribute('aria-expanded', String(open));
    els.connPopover.hidden = true;
  });

  els.skinPop.querySelectorAll('.skin-option').forEach((btn) => {
    btn.addEventListener('click', () => {
      applySkin(btn.dataset.skinPick);
      els.skinPop.hidden = true;
      els.skinTrigger.setAttribute('aria-expanded', 'false');
    });
  });

  // Connection popover
  els.apiBaseInput.value = state.apiBase;
  els.connPill.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = els.connPopover.hidden;
    els.connPopover.hidden = !open;
    els.connPill.setAttribute('aria-expanded', String(open));
    els.skinPop.hidden = true;
  });

  els.btnCloseConnPop.addEventListener('click', () => {
    els.connPopover.hidden = true;
    els.connPill.setAttribute('aria-expanded', 'false');
  });

  els.btnReconnect.addEventListener('click', () => {
    state.apiBase = els.apiBaseInput.value.trim().replace(/\/+$/, '');
    try {
      localStorage.setItem(STORAGE_API, state.apiBase);
    } catch {
      /* ignore */
    }
    els.connPopover.hidden = true;
    checkBackendStatus();
  });

  document.addEventListener('click', (e) => {
    if (!els.skinPop.hidden && !e.target.closest('#skinMenu')) {
      els.skinPop.hidden = true;
      els.skinTrigger.setAttribute('aria-expanded', 'false');
    }
    if (!els.connPopover.hidden && !e.target.closest('#connWrap')) {
      els.connPopover.hidden = true;
      els.connPill.setAttribute('aria-expanded', 'false');
    }
  });

  // Camera & prediction buttons
  const toggleCamera = () => (state.cameraActive ? stopCamera() : startCamera());
  els.btnCameraToggle.addEventListener('click', toggleCamera);
  els.tbCamera.addEventListener('click', toggleCamera);
  els.btnEmptyOpenCam.addEventListener('click', startCamera);
  els.btnRefreshDevices.addEventListener('click', enumerateCameras);
  els.cameraSelect.addEventListener('change', () => {
    if (state.cameraActive) startCamera();
  });

  els.cameraVideo.addEventListener('loadedmetadata', resizeOverlay);

  els.btnStartPredict.addEventListener('click', startPrediction);
  els.btnStopPredict.addEventListener('click', () => stopPrediction());
  els.tbPredict.addEventListener('click', () => (state.predicting ? stopPrediction() : startPrediction()));
  els.btnSinglePredict.addEventListener('click', runSinglePrediction);
  els.tbOnce.addEventListener('click', runSinglePrediction);

  // Local image upload & drag-drop
  els.btnUploadPredict.addEventListener('click', () => els.uploadPredictInput.click());
  els.btnEmptyUpload.addEventListener('click', () => els.uploadPredictInput.click());
  els.uploadPredictInput.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) loadStaticImageFile(file);
    e.target.value = '';
  });

  els.viewport.addEventListener('dragover', (e) => {
    e.preventDefault();
    els.viewport.classList.add('drag-over');
  });
  els.viewport.addEventListener('dragleave', () => els.viewport.classList.remove('drag-over'));
  els.viewport.addEventListener('drop', (e) => {
    e.preventDefault();
    els.viewport.classList.remove('drag-over');
    const file = e.dataTransfer?.files?.[0];
    if (file) loadStaticImageFile(file);
  });

  // Resolution segmented control
  els.resSegmented.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      els.resSegmented.querySelectorAll('button').forEach((b) => b.classList.remove('on'));
      btn.classList.add('on');
      state.resolution = btn.dataset.res;
      if (state.cameraActive) startCamera();
    });
  });

  // Interval segmented control
  els.intervalSegmented.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      els.intervalSegmented.querySelectorAll('button').forEach((b) => b.classList.remove('on'));
      btn.classList.add('on');
      state.intervalMs = Number(btn.dataset.interval);
      els.intervalReadout.textContent = state.intervalMs === 0 ? '极速 (0ms)' : `${state.intervalMs} ms`;
      if (state.predicting) {
        if (state.intervalMs === 0 && state.wsPredictPath && !state.wsReady) {
          startWsStream();
        } else if (state.intervalMs > 0 && state.ws) {
          closePredictWebSocket();
          scheduleNextTick(state.intervalMs);
        }
      }
    });
  });

  // Sliders & toggles
  els.confRange.addEventListener('input', () => {
    state.confidence = Number(els.confRange.value);
    els.confValue.textContent = state.confidence.toFixed(2);
    sendWsConfig();
  });
  els.topkRange.addEventListener('input', () => {
    state.topK = Number(els.topkRange.value);
    els.topkValue.textContent = String(state.topK);
    sendWsConfig();
  });
  els.chkLiveness.addEventListener('change', () => {
    state.enableLiveness = els.chkLiveness.checked;
  });

  const setMirror = (val) => {
    state.mirror = val;
    els.chkMirror.checked = val;
    els.tbMirror.classList.toggle('on', val);
    els.cameraVideo.classList.toggle('mirror', val);
    if (state.lastResult) drawOverlay(state.lastResult);
  };
  els.chkMirror.addEventListener('change', () => setMirror(els.chkMirror.checked));
  els.tbMirror.addEventListener('click', () => setMirror(!state.mirror));

  const setOverlay = (val) => {
    state.showOverlay = val;
    els.chkOverlay.checked = val;
    els.tbOverlay.classList.toggle('on', val);
    if (val && state.lastResult) drawOverlay(state.lastResult);
    else clearOverlay();
  };
  els.chkOverlay.addEventListener('change', () => setOverlay(els.chkOverlay.checked));
  els.tbOverlay.addEventListener('click', () => setOverlay(!state.showOverlay));

  els.tbSnapshot.addEventListener('click', downloadSnapshot);
  els.tbFullscreen.addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else els.viewport.requestFullscreen?.();
  });
  document.addEventListener('fullscreenchange', () => {
    els.tbFullscreen.classList.toggle('on', document.fullscreenElement === els.viewport);
    resizeOverlay();
  });

  // Sidebar tabs
  document.querySelectorAll('.studio-tabs button').forEach((tab) => {
    tab.addEventListener('click', () => {
      const target = tab.dataset.tab;
      document.querySelectorAll('.studio-tabs button').forEach((t) => {
        t.setAttribute('aria-selected', String(t === tab));
      });
      document.querySelectorAll('.tab-pane').forEach((pane) => {
        pane.hidden = pane.id !== `tab-${target}`;
      });
      if (target === 'library') refreshLibrary();
    });
  });

  // Register buttons
  els.btnCaptureRegister.addEventListener('click', async () => {
    const blob = await grabCurrentFrameBlob();
    if (!blob) {
      toast('请先开启摄像头或加载图片', '', 'warn');
      return;
    }
    await registerFromBlob(blob);
  });
  els.btnFileRegister.addEventListener('click', () => els.regFileInput.click());
  els.regFileInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (file) await registerFromBlob(file);
    e.target.value = '';
  });
  els.btnRefreshLibrary.addEventListener('click', refreshLibrary);

  // Bottom dock toggle & clear log
  els.btnToggleDock.addEventListener('click', () => {
    const open = els.shell.dataset.dock !== 'true';
    els.shell.dataset.dock = String(open);
    els.dockToggleLabel.textContent = open ? '▾ 推理遥测与日志' : '▸ 推理遥测与日志';
    window.requestAnimationFrame(() => {
      resizeOverlay();
      if (open) drawLatencyChart();
    });
  });
  els.btnClearLog.addEventListener('click', () => {
    els.logList.innerHTML = '';
  });

  // ResizeObserver for pixel-perfect canvas sync on any layout shift
  if (typeof ResizeObserver !== 'undefined') {
    const vpObserver = new ResizeObserver(() => resizeOverlay());
    vpObserver.observe(els.viewport);
    const chartObserver = new ResizeObserver(() => drawLatencyChart());
    chartObserver.observe(els.latencyChart);
  } else {
    window.addEventListener('resize', () => {
      resizeOverlay();
      drawLatencyChart();
    });
  }

  // Hotplug camera list update
  navigator.mediaDevices?.addEventListener?.('devicechange', enumerateCameras);

  // Power-user keyboard shortcuts (ignored when typing in inputs)
  document.addEventListener('keydown', (e) => {
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.ctrlKey || e.metaKey || e.altKey) {
      return;
    }
    if (e.code === 'Space') {
      e.preventDefault();
      if (state.predicting) stopPrediction();
      else startPrediction();
    } else if (e.key === 'c' || e.key === 'C') {
      toggleCamera();
    } else if (e.key === 's' || e.key === 'S') {
      runSinglePrediction();
    } else if (e.key === 'm' || e.key === 'M') {
      setMirror(!state.mirror);
    }
  });

  // Clean release on tab close
  window.addEventListener('beforeunload', () => {
    stopCamera(true);
    revokeStaticObjectUrl();
  });
}

/* ---------- Boot ---------- */

applySkin(state.skin);
bindEvents();
enumerateCameras();
checkBackendStatus();
addLog('KoalaqVision Studio Web UI 已就绪（快捷键：Space 开始/停止预测 · C 摄像头 · S 单次 · M 镜像）', 'ok');
