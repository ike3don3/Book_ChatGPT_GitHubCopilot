// localStorage に保存するキーとトリガー検知用の正規表現
const STORAGE_KEY = "arb-keyword-events";
const TRIGGER_REGEX = /(とは|って何|の定義|を説明|について|とは何|定義は)/;

// DOM 参照をまとめておく
const elements = {
  recognitionStatus: document.getElementById("recognitionStatus"),
  pendingCount: document.getElementById("pendingCount"),
  startBtn: document.getElementById("startBtn"),
  stopBtn: document.getElementById("stopBtn"),
  clearBtn: document.getElementById("clearBtn"),
  reminderSeconds: document.getElementById("reminderSeconds"),
  keywordList: document.getElementById("keywordList"),
  transcriptLog: document.getElementById("transcriptLog"),
  canvas: document.getElementById("keywordCanvas"),
  overlay: document.getElementById("canvasOverlay"),
  overlayKeyword: document.getElementById("overlayKeyword"),
  overlayPrompt: document.getElementById("overlayPrompt"),
  promptCard: document.getElementById("promptCard"),
  promptKeyword: document.getElementById("promptKeyword"),
  promptText: document.getElementById("promptText"),
  promptMeta: document.getElementById("promptMeta"),
  successBtn: document.getElementById("successBtn"),
  failBtn: document.getElementById("failBtn"),
  chartSummary: document.getElementById("chartSummary"),
  chartRoot: document.getElementById("recallChart"),
};

// アプリ全体の状態管理
const state = {
  recognition: null,
  recognizing: false,
  events: [],
  reminders: new Map(),
  activePromptId: null,
  chartReady: false,
  chart: null,
  chartData: null,
  matter: null,
  resizeObserver: null,
};

// ログ表示用の現在時刻
const nowIso = () => new Date().toISOString();

// 保存済みイベントを読み出す
function loadEvents() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    console.warn("Failed to parse stored events", error);
    return [];
  }
}

// イベントを localStorage に保存
function saveEvents() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state.events));
}

// HH:mm:ss 形式に整形
function formatTime(ts) {
  const date = new Date(ts);
  return `${date.getHours().toString().padStart(2, "0")}:${date
    .getMinutes()
    .toString()
    .padStart(2, "0")}:${date.getSeconds().toString().padStart(2, "0")}`;
}

// ミリ秒を相対時刻に変換
function formatRelative(ms) {
  if (ms <= 0) return "いま";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}秒後`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem === 0 ? `${min}分後` : `${min}分${rem}秒後`;
}

// ステータス表示を更新
function updateStatus() {
  elements.recognitionStatus.textContent = state.recognizing ? "認識中" : "停止中";
  const pending = state.events.filter((evt) => evt.status === "pending" || evt.status === "asked").length;
  elements.pendingCount.textContent = String(pending);
}

// 直近の音声認識ログを追加
function pushTranscriptLog(text) {
  const entry = document.createElement("div");
  entry.className = "log-entry";
  entry.textContent = text;
  const stamp = document.createElement("span");
  stamp.textContent = formatTime(nowIso());
  entry.appendChild(stamp);
  elements.transcriptLog.prepend(entry);
  const maxEntries = 12;
  while (elements.transcriptLog.childElementCount > maxEntries) {
    elements.transcriptLog.removeChild(elements.transcriptLog.lastElementChild);
  }
}

// キーワード抽出の前処理
function normalizeKeyword(raw) {
  if (!raw) return "";
  return raw
    .replace(/[「」『』（）()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// トリガー語に基づいてキーワードを抽出
function extractKeywordFromTranscript(transcript) {
  const cleaned = normalizeKeyword(transcript);
  if (!cleaned) return null;

  const match = cleaned.match(TRIGGER_REGEX);
  if (!match) return null;

  const triggerIndex = match.index ?? cleaned.length;
  const beforeTrigger = cleaned.slice(0, triggerIndex).trim();
  if (!beforeTrigger) return null;

  const tokens = beforeTrigger.split(/\s+/);
  const keyword = tokens.slice(-3).join(" ");
  return keyword.length > 1 ? keyword : null;
}

// リマインドを予約
function scheduleReminder(event) {
  const delay = Math.max(event.remindAt - Date.now(), 0);
  const timerId = window.setTimeout(() => triggerReminder(event.id), delay);
  state.reminders.set(event.id, timerId);
}

// ページ再読込後にタイマーを復元
function rescheduleAllReminders() {
  state.reminders.forEach((timerId) => window.clearTimeout(timerId));
  state.reminders.clear();
  state.events.forEach((evt) => {
    if (evt.status === "pending") {
      scheduleReminder(evt);
    }
  });
}

// 音声合成で問いかけを読み上げる
function announce(text) {
  if (!window.speechSynthesis) return;
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = "ja-JP";
  utterance.rate = 1.02;
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(utterance);
}

// キャンバス上のオーバーレイ表示を更新
function setOverlay(keyword, prompt, reminding) {
  elements.overlayKeyword.textContent = keyword;
  elements.overlayPrompt.textContent = prompt;
  elements.overlay.classList.toggle("reminding", reminding);
}

// キーワードイベントの初期データを構築
function buildKeywordEvent(keyword, transcript) {
  const remindSeconds = Math.max(Number(elements.reminderSeconds.value) || 300, 15);
  const createdAt = Date.now();
  return {
    id: crypto.randomUUID(),
    keyword,
    transcript,
    createdAt,
    remindAt: createdAt + remindSeconds * 1000,
    status: "pending",
    askedAt: null,
    answeredAt: null,
    outcome: null,
  };
}

// 検知されたキーワードを登録
function registerKeyword(keyword, transcript) {
  const event = buildKeywordEvent(keyword, transcript);
  state.events.push(event);
  saveEvents();
  scheduleReminder(event);
  addMatterBody(event);
  renderKeywordList();
  updateStatus();
  setOverlay(keyword, `「${formatRelative(event.remindAt - Date.now())}」に問いかけます`, false);
}

// リマインド発火時の処理
function triggerReminder(eventId) {
  const event = state.events.find((evt) => evt.id === eventId);
  if (!event || event.status !== "pending") return;

  event.status = "asked";
  event.askedAt = Date.now();
  state.activePromptId = event.id;
  saveEvents();
  updatePromptCard();
  updateStatus();
  renderKeywordList();
  emphasizeMatterBody(event.id);

  const prompt = `${event.keyword}について説明してください。`;
  announce(prompt);
  setOverlay(event.keyword, "説明してください！", true);
}

// いまの問いかけカードを更新
function updatePromptCard() {
  const event = state.events.find((evt) => evt.id === state.activePromptId && evt.status === "asked");
  if (!event) {
    elements.promptCard.classList.remove("active");
    elements.promptCard.classList.add("idle");
    elements.promptKeyword.textContent = "待機中";
    elements.promptText.textContent = "次の問いかけを準備しています";
    elements.promptMeta.textContent = "キーワードを検知するとここに表示されます。";
    elements.successBtn.disabled = true;
    elements.failBtn.disabled = true;
    const last = state.events[state.events.length - 1];
    if (last) {
      setOverlay(last.keyword, "次のキーワードを待っています", false);
    }
    return;
  }

  elements.promptCard.classList.add("active");
  elements.promptCard.classList.remove("idle");
  elements.promptKeyword.textContent = event.keyword;
  elements.promptText.textContent = `${event.keyword}について説明してください！`;
  elements.promptMeta.textContent = `${formatTime(event.createdAt)} に検知 / ${formatTime(event.remindAt)} に問いかけ`;
  elements.successBtn.disabled = false;
  elements.failBtn.disabled = false;
}

// 成否ボタンが押された後の処理
function completeActivePrompt(outcome) {
  const event = state.events.find((evt) => evt.id === state.activePromptId && evt.status === "asked");
  if (!event) return;
  event.status = "done";
  event.answeredAt = Date.now();
  event.outcome = outcome;
  state.activePromptId = null;
  saveEvents();
  updatePromptCard();
  renderKeywordList();
  updateStatus();
  updateChart();
  resolveMatterBody(event.id, outcome);

  const summary = outcome === "ok" ? "思い出せました！" : "思い出せなかったので復習しましょう。";
  setOverlay(event.keyword, summary, false);
}

// ステータス表示ラベル
function getStatusLabel(event) {
  if (event.status === "pending") return "待機中";
  if (event.status === "asked") return "回答待ち";
  if (event.outcome === "ok") return "OK";
  if (event.outcome === "ng") return "NG";
  return "完了";
}

// CSS 用のステータスクラス
function getStatusClass(event) {
  if (event.status === "pending") return "pending";
  if (event.status === "asked") return "asked";
  if (event.outcome === "ok") return "done-ok";
  if (event.outcome === "ng") return "done-ng";
  return "done";
}

// サイドバーのキーワード一覧を描画
function renderKeywordList() {
  elements.keywordList.innerHTML = "";
  const items = [...state.events].sort((a, b) => b.createdAt - a.createdAt);
  if (items.length === 0) {
    const empty = document.createElement("li");
    empty.className = "keyword-item";
    empty.innerHTML = "<div class=\"name\">まだ検知されていません</div><div class=\"meta\">音声認識を開始してください</div>";
    elements.keywordList.appendChild(empty);
    return;
  }

  items.forEach((evt) => {
    const li = document.createElement("li");
    li.className = `keyword-item ${getStatusClass(evt)}`;

    const nextAction = evt.status === "pending"
      ? formatRelative(evt.remindAt - Date.now())
      : evt.status === "asked"
        ? "回答してください"
        : `${evt.outcome === "ok" ? "OK" : "NG"} / ${formatTime(evt.answeredAt)}`;

    li.innerHTML = `
      <div class="name">${evt.keyword}</div>
      <div class="badge">${getStatusLabel(evt)}</div>
      <div class="meta">検知: ${formatTime(evt.createdAt)}</div>
      <div class="meta">次: ${nextAction}</div>
    `;

    elements.keywordList.appendChild(li);
  });
}

// OK/NG の記録を時間バケットで集計
function bucketizeEvents() {
  const answered = state.events.filter((evt) => evt.status === "done" && evt.answeredAt);
  if (answered.length === 0) return [];

  const buckets = new Map();
  answered.forEach((evt) => {
    const minute = new Date(evt.answeredAt);
    minute.setSeconds(0, 0);
    const key = minute.getTime();
    const prev = buckets.get(key) || { total: 0, ok: 0 };
    prev.total += 1;
    if (evt.outcome === "ok") prev.ok += 1;
    buckets.set(key, prev);
  });

  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([time, stats]) => {
      const ratio = Math.round((stats.ok / stats.total) * 100);
      return [new Date(time), ratio, stats.ok, stats.total];
    });
}

// グラフ上部の要約文を更新
function updateChartSummary(points) {
  const done = state.events.filter((evt) => evt.status === "done");
  if (done.length === 0) {
    elements.chartSummary.textContent = "記録が蓄積されるとグラフが描画されます。";
    return;
  }
  const okCount = done.filter((evt) => evt.outcome === "ok").length;
  const ratio = Math.round((okCount / done.length) * 100);
  const latest = points[points.length - 1];
  const latestRatio = latest ? latest[1] : ratio;
  elements.chartSummary.textContent = `累計 ${done.length}件中 ${okCount}件成功（${ratio}%） / 直近バケット ${latestRatio}%`;
}

// Google Charts の描画処理
function updateChart() {
  if (!state.chartReady || !state.chartData || !state.chart) return;
  const points = bucketizeEvents();
  state.chartData.removeRows(0, state.chartData.getNumberOfRows());
  points.forEach((point) => state.chartData.addRow(point));

  updateChartSummary(points);

  const options = {
    backgroundColor: "transparent",
    legend: { position: "none" },
    hAxis: {
      textStyle: { color: "#cbd5f5" },
      gridlines: { color: "rgba(148, 163, 184, 0.15)" },
      format: "HH:mm",
    },
    vAxis: {
      minValue: 0,
      maxValue: 100,
      ticks: [0, 25, 50, 75, 100],
      textStyle: { color: "#cbd5f5" },
      gridlines: { color: "rgba(148, 163, 184, 0.15)" },
      title: "Recall率 (%)",
      titleTextStyle: { color: "#e5e7eb" },
    },
    series: {
      0: {
        color: "#38bdf8",
        lineWidth: 3,
        pointSize: 6,
      },
    },
    tooltip: { isHtml: true },
    chartArea: {
      left: 56,
      right: 24,
      top: 18,
      bottom: 46,
    },
  };

  state.chart.draw(state.chartData, options);
}

// Google Charts の初期化
function initChart() {
  if (!window.google?.charts) return;
  google.charts.load("current", { packages: ["corechart"] });
  google.charts.setOnLoadCallback(() => {
    state.chartData = new google.visualization.DataTable();
    state.chartData.addColumn("datetime", "時刻");
    state.chartData.addColumn("number", "Recall率");
    state.chartData.addColumn({ type: "number", role: "ok" });
    state.chartData.addColumn({ type: "number", role: "total" });
    state.chart = new google.visualization.LineChart(elements.chartRoot);
    state.chartReady = true;
    updateChart();
  });
}

// Web Speech API の音声認識を初期化
function initSpeechRecognition() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    elements.recognitionStatus.textContent = "未対応";
    elements.overlayPrompt.textContent = "このブラウザは音声認識に未対応です";
    elements.startBtn.disabled = true;
    return;
  }

  const recognition = new SpeechRecognition();
  recognition.lang = "ja-JP";
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;

  recognition.onstart = () => {
    state.recognizing = true;
    updateStatus();
    elements.startBtn.disabled = true;
    elements.stopBtn.disabled = false;
    setOverlay("Listening...", "講義のキーワードを探しています", false);
  };

  recognition.onend = () => {
    state.recognizing = false;
    updateStatus();
    elements.startBtn.disabled = false;
    elements.stopBtn.disabled = true;
  };

  recognition.onerror = (event) => {
    console.warn("Speech recognition error", event.error);
    pushTranscriptLog(`認識エラー: ${event.error}`);
    elements.recognitionStatus.textContent = `エラー(${event.error})`;
  };

  recognition.onresult = (event) => {
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const result = event.results[i];
      if (!result.isFinal) continue;
      const transcript = result[0].transcript.trim();
      pushTranscriptLog(transcript);
      const keyword = extractKeywordFromTranscript(transcript);
      if (keyword) {
        registerKeyword(keyword, transcript);
      }
      drawTranscript(transcript, keyword);
    }
  };

  state.recognition = recognition;
}

// 認識開始
function startRecognition() {
  if (!state.recognition) return;
  state.recognition.start();
}

// 認識停止
function stopRecognition() {
  if (!state.recognition) return;
  state.recognition.stop();
  state.recognizing = false;
  updateStatus();
}

// 学習履歴をリセット
function clearHistory() {
  state.reminders.forEach((timerId) => window.clearTimeout(timerId));
  state.reminders.clear();
  state.events = [];
  state.activePromptId = null;
  saveEvents();
  renderKeywordList();
  updatePromptCard();
  updateStatus();
  updateChart();
  resetMatterWorld();
  setOverlay("待機中", "音声認識を開始してください", false);
}

// Canvas 描画関連
const canvasCtx = elements.canvas.getContext("2d");
const floatingWords = [];

// キャンバス上に浮遊テキストを追加
function addFloatingWord(text, keyword) {
  const baseSize = keyword ? 56 : 28;
  floatingWords.push({
    text: keyword || text,
    size: baseSize,
    x: elements.canvas.width / 2,
    y: elements.canvas.height / 2,
    alpha: 1,
    scale: 1,
    emphasis: Boolean(keyword),
    angle: keyword ? -0.08 : 0,
    spin: keyword ? 0.0025 : 0,
  });
}

// キャンバス背景の描画
function drawBackground() {
  const { width, height } = elements.canvas;
  const gradient = canvasCtx.createLinearGradient(0, 0, width, height);
  gradient.addColorStop(0, "rgba(15, 23, 42, 0.85)");
  gradient.addColorStop(1, "rgba(30, 41, 59, 0.95)");
  canvasCtx.fillStyle = gradient;
  canvasCtx.fillRect(0, 0, width, height);

  for (let i = 0; i < 40; i += 1) {
    const x = (i * 97) % width;
    const y = (i * 53) % height;
    const radius = (i % 5) + 1;
    canvasCtx.fillStyle = "rgba(148, 163, 184, 0.08)";
    canvasCtx.beginPath();
    canvasCtx.arc(x, y, radius, 0, Math.PI * 2);
    canvasCtx.fill();
  }
}

// 浮遊テキストの描画
function drawFloatingWords() {
  canvasCtx.textAlign = "center";
  canvasCtx.textBaseline = "middle";
  floatingWords.forEach((word) => {
    word.alpha -= word.emphasis ? 0.004 : 0.01;
    word.scale += word.emphasis ? 0.0009 : 0.0015;
    word.angle += word.spin;
  });

  while (floatingWords.length > 0 && floatingWords[0].alpha <= 0) {
    floatingWords.shift();
  }

  floatingWords.forEach((word) => {
    canvasCtx.save();
    canvasCtx.translate(word.x, word.y);
    canvasCtx.rotate(word.angle);
    canvasCtx.scale(word.scale, word.scale);
    const color = word.emphasis ? "56, 189, 248" : "203, 213, 225";
    canvasCtx.fillStyle = `rgba(${color}, ${Math.max(word.alpha, 0)})`;
    canvasCtx.shadowColor = word.emphasis ? "rgba(56, 189, 248, 0.45)" : "transparent";
    canvasCtx.shadowBlur = word.emphasis ? 28 : 0;
    canvasCtx.font = `800 ${word.size}px \"Segoe UI\", sans-serif`;
    canvasCtx.fillText(word.text, 0, 0);
    canvasCtx.restore();
  });
}

// Matter.js のエンジンを起動
function matterLoop() {
  if (!state.matter) return;
  const { Runner } = Matter;
  if (!state.matter.runner) {
    state.matter.runner = Runner.create();
    Runner.run(state.matter.runner, state.matter.engine);
  }
}

// Matter.js の物理ボディを描画
function drawMatterBodies() {
  if (!state.matter) return;
  const { bodies } = state.matter;
  canvasCtx.save();
  canvasCtx.textAlign = "center";
  canvasCtx.textBaseline = "middle";
  bodies.forEach(({ body, event }) => {
    const pos = body.position;
    const radius = body.circleRadius || 30;
    const color = event.status === "asked"
      ? "248, 113, 113"
      : event.status === "done" && event.outcome === "ok"
        ? "52, 211, 153"
        : "56, 189, 248";
    canvasCtx.fillStyle = `rgba(${color}, 0.35)`;
    canvasCtx.strokeStyle = `rgba(${color}, 0.85)`;
    canvasCtx.lineWidth = 2;
    canvasCtx.beginPath();
    canvasCtx.arc(pos.x, pos.y, radius, 0, Math.PI * 2);
    canvasCtx.fill();
    canvasCtx.stroke();

    canvasCtx.fillStyle = "rgba(15, 23, 42, 0.9)";
    canvasCtx.font = `700 ${Math.max(14, radius / 2.6)}px \"Segoe UI\", sans-serif`;
    canvasCtx.fillText(event.keyword.slice(0, 10), pos.x, pos.y);
  });
  canvasCtx.restore();
}

// Canvas アニメーションループ
function animationLoop() {
  canvasCtx.clearRect(0, 0, elements.canvas.width, elements.canvas.height);
  drawBackground();
  drawMatterBodies();
  drawFloatingWords();
  requestAnimationFrame(animationLoop);
}

// 認識ログを Canvas に反映
function drawTranscript(transcript, keyword) {
  addFloatingWord(transcript, keyword);
}

// Matter.js の壁を生成
function createWalls(width, height) {
  const { Bodies } = Matter;
  return [
    Bodies.rectangle(width / 2, height + 40, width + 120, 80, { isStatic: true }),
    Bodies.rectangle(-40, height / 2, 80, height + 120, { isStatic: true }),
    Bodies.rectangle(width + 40, height / 2, 80, height + 120, { isStatic: true }),
  ];
}

// Matter.js を初期化
function initMatter() {
  if (!window.Matter) return;
  const { Engine, World } = Matter;
  const engine = Engine.create();
  engine.gravity.y = 0.9;

  const walls = createWalls(elements.canvas.width, elements.canvas.height);
  World.add(engine.world, walls);

  state.matter = {
    engine,
    world: engine.world,
    walls,
    bodies: [],
    runner: null,
    World,
  };

  matterLoop();
}

// キャンバスサイズ変更に合わせて壁を再生成
function rebuildWalls() {
  if (!state.matter) return;
  const { World } = state.matter;
  state.matter.walls.forEach((wall) => World.remove(state.matter.world, wall));
  state.matter.walls = createWalls(elements.canvas.width, elements.canvas.height);
  World.add(state.matter.world, state.matter.walls);
}

// 物理ボディを削除
function resetMatterWorld() {
  if (!state.matter) return;
  const { World } = state.matter;
  state.matter.bodies.forEach(({ body }) => World.remove(state.matter.world, body));
  state.matter.bodies = [];
}

// キーワードを物理ボールとして追加
function addMatterBody(event) {
  if (!state.matter) return;
  const { World } = state.matter;
  const { Bodies } = Matter;
  const radius = Math.min(80, 32 + event.keyword.length * 3.2);
  const width = elements.canvas.width;
  const x = 120 + Math.random() * Math.max(120, width - 240);
  const body = Bodies.circle(x, -60, radius, {
    restitution: 0.45,
    friction: 0.02,
    density: 0.0025,
    label: event.id,
  });
  World.add(state.matter.world, body);
  state.matter.bodies.push({ body, event });
}

// 問いかけ対象のボールを強調
function emphasizeMatterBody(eventId) {
  if (!state.matter) return;
  const target = state.matter.bodies.find((entry) => entry.event.id === eventId);
  if (!target) return;
  Matter.Body.setVelocity(target.body, { x: 0, y: -8 });
  Matter.Body.setAngularVelocity(target.body, 0.12);
}

// 回答後のボール演出
function resolveMatterBody(eventId, outcome) {
  if (!state.matter) return;
  const target = state.matter.bodies.find((entry) => entry.event.id === eventId);
  if (!target) return;
  const direction = outcome === "ok" ? -12 : -6;
  Matter.Body.setVelocity(target.body, { x: (Math.random() - 0.5) * 6, y: direction });
  Matter.Body.setAngularVelocity(target.body, (Math.random() - 0.5) * 0.4);
}

// 保存済みイベントから物理ボールを再構築
function rebuildMatterBodiesFromEvents() {
  resetMatterWorld();
  state.events.forEach((evt) => {
    if (evt.status === "pending" || evt.status === "asked") {
      addMatterBody(evt);
    }
  });
}

// 表示サイズに合わせて Canvas を調整
function resizeCanvasToDisplaySize() {
  const rect = elements.canvas.getBoundingClientRect();
  const displayWidth = Math.max(320, Math.round(rect.width));
  const displayHeight = Math.round((displayWidth * 520) / 960);
  if (elements.canvas.width !== displayWidth || elements.canvas.height !== displayHeight) {
    elements.canvas.width = displayWidth;
    elements.canvas.height = displayHeight;
    rebuildWalls();
    rebuildMatterBodiesFromEvents();
  }
}

// リサイズ監視をセット
function initResizeObserver() {
  resizeCanvasToDisplaySize();
  state.resizeObserver = new ResizeObserver(() => resizeCanvasToDisplaySize());
  state.resizeObserver.observe(elements.canvas);
}

// 初期化シーケンス
function bootstrap() {
  state.events = loadEvents();
  initMatter();
  rebuildMatterBodiesFromEvents();
  initSpeechRecognition();
  initChart();
  renderKeywordList();
  updatePromptCard();
  updateStatus();
  rescheduleAllReminders();
  animationLoop();
  initResizeObserver();
}

// UI イベントのバインド
elements.startBtn.addEventListener("click", startRecognition);
elements.stopBtn.addEventListener("click", stopRecognition);
elements.clearBtn.addEventListener("click", clearHistory);
elements.successBtn.addEventListener("click", () => completeActivePrompt("ok"));
elements.failBtn.addEventListener("click", () => completeActivePrompt("ng"));

elements.reminderSeconds.addEventListener("change", () => {
  const safeValue = Math.max(Number(elements.reminderSeconds.value) || 300, 15);
  elements.reminderSeconds.value = String(safeValue);
});

window.addEventListener("beforeunload", () => {
  state.reminders.forEach((timerId) => window.clearTimeout(timerId));
});

bootstrap();
