"use strict";

const PRICE_URL = "https://api.gold-api.com/price/XAU";
const LIVE_STORAGE_KEY = "xau-dashboard-live-observations-evidence-v2";
const MANUAL_STORAGE_KEY = "xau-dashboard-manual-observations-evidence-v2";
const MODE_STORAGE_KEY = "xau-dashboard-mode-evidence-v2";
const JOURNAL_STORAGE_KEY = "xau-dashboard-signal-journal-evidence-v2";
const EXIT_RULE_STORAGE_KEY = "xau-dashboard-journal-exit-rule-evidence-v2";
const CANDLE_DATA_FOR_LIVE_ALERTS = false;
const MAX_SNAPSHOTS = 500;
const POLL_INTERVAL_MS = 60 * 1000;
const SAMPLE_MIN_SPACING_MS = 45 * 1000;
const SAMPLE_MAX_GAP_MS = 3 * 60 * 1000;
const MAX_FRESH_AGE_MS = 3 * 60 * 1000;

let activeMode = "live";
let lastError = "";
let manualError = "";
let storageLoadError = "";
let storageReadable = true;
let liveObservations = [];
let manualObservations = [];
try {
  activeMode = localStorage.getItem(MODE_STORAGE_KEY) === "manual" ? "manual" : "live";
  liveObservations = loadObservations(LIVE_STORAGE_KEY);
  manualObservations = loadObservations(MANUAL_STORAGE_KEY);
} catch (error) {
  storageReadable = false;
  storageLoadError = error instanceof Error ? error.message : "تعذر استعادة سجل الملاحظات المحلي.";
  lastError = storageLoadError;
  manualError = storageLoadError;
}
let journalState = SignalJournal.createState();
let journalStorageAvailable = storageReadable;
let journalStorageError = "";
let journalInitialized = false;
let selectedExitRule = "existing";
let exitRuleSaveError = "";
if (journalStorageAvailable) {
  try {
    const storedJournal = localStorage.getItem(JOURNAL_STORAGE_KEY);
    if (storedJournal !== null) journalState = SignalJournal.restoreState(JSON.parse(storedJournal));
    if (localStorage.getItem(EXIT_RULE_STORAGE_KEY) === "trailing_1r") {
      selectedExitRule = "trailing_1r";
    }
  } catch (error) {
    journalStorageAvailable = false;
    journalStorageError = "تعذر قراءة سجل الإشارات التجريبي المحلي. امسح بيانات الموقع ثم أعد فتح الصفحة.";
  }
}
let currentQuote = null;
let requestInFlight = false;
let analysisResult = { key: "wait", reason: "تُحمّل البيانات…" };

const elements = {
  statusDot: document.getElementById("statusDot"),
  sourceStatus: document.getElementById("sourceStatus"),
  refreshButton: document.getElementById("refreshButton"),
  freshnessBadge: document.getElementById("freshnessBadge"),
  spotPrice: document.getElementById("spotPrice"),
  quoteTimestamp: document.getElementById("quoteTimestamp"),
  quoteAge: document.getElementById("quoteAge"),
  quoteError: document.getElementById("quoteError"),
  dataAvailabilityStatus: document.getElementById("dataAvailabilityStatus"),
  liveModeButton: document.getElementById("liveModeButton"),
  manualModeButton: document.getElementById("manualModeButton"),
  manualPanel: document.getElementById("manualPanel"),
  manualPrice: document.getElementById("manualPrice"),
  manualTime: document.getElementById("manualTime"),
  addManualButton: document.getElementById("addManualButton"),
  signalBadge: document.getElementById("signalBadge"),
  signalSummary: document.getElementById("signalSummary"),
  sma9Value: document.getElementById("sma9Value"),
  sma21Value: document.getElementById("sma21Value"),
  rsiValue: document.getElementById("rsiValue"),
  rangeValue: document.getElementById("rangeValue"),
  scenarioGrid: document.getElementById("scenarioGrid"),
  useScenarioButton: document.getElementById("useScenarioButton"),
  signalReason: document.getElementById("signalReason"),
  exitRuleSelect: document.getElementById("exitRuleSelect"),
  exitRuleDescription: document.getElementById("exitRuleDescription"),
  notificationButton: document.getElementById("notificationButton"),
  notificationStatus: document.getElementById("notificationStatus"),
  journalStatus: document.getElementById("journalStatus"),
  journalNotice: document.getElementById("journalNotice"),
  journalActive: document.getElementById("journalActive"),
  journalEventsBody: document.getElementById("journalEventsBody"),
  riskBudget: document.getElementById("riskBudget"),
  calcEntry: document.getElementById("calcEntry"),
  calcStop: document.getElementById("calcStop"),
  positionSize: document.getElementById("positionSize"),
  positionNotional: document.getElementById("positionNotional"),
  recordCount: document.getElementById("recordCount"),
  observationsBody: document.getElementById("observationsBody"),
  lastChecked: document.getElementById("lastChecked")
};

function formatPrice(value) {
  if (!Number.isFinite(value)) return "—";
  return new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
}

function formatQuantity(value) {
  if (!Number.isFinite(value)) return "—";
  return new Intl.NumberFormat("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 4 }).format(value);
}

function formatTimestamp(timestamp) {
  if (!Number.isFinite(timestamp)) return "—";
  return new Intl.DateTimeFormat("ar", { dateStyle: "medium", timeStyle: "medium" }).format(new Date(timestamp));
}

function formatAge(timestamp, now = Date.now()) {
  if (!Number.isFinite(timestamp)) return "غير معروف";
  const ageMs = now - timestamp;
  if (ageMs < -30 * 1000) return "وقت المصدر في المستقبل";
  if (ageMs < 60 * 1000) return "منذ أقل من دقيقة";
  const minutes = Math.floor(Math.max(0, ageMs) / 60 / 1000);
  if (minutes < 60) return `منذ ${minutes} دقيقة`;
  const hours = Math.floor(minutes / 60);
  return `منذ ${hours} ساعة و${minutes % 60} دقيقة`;
}

function validateObservation(item) {
  return item &&
    Number.isFinite(item.price) && item.price > 0 &&
    Number.isFinite(item.timestamp) &&
    Number.isFinite(item.capturedAt) &&
    ["live", "manual"].includes(item.source);
}

function loadObservations(key) {
  const raw = localStorage.getItem(key);
  if (raw === null) return [];
  const parsed = JSON.parse(raw);
  const expectedSource = key === LIVE_STORAGE_KEY ? "live" : "manual";
  if (!Array.isArray(parsed) || parsed.some((item, index) =>
    !validateObservation(item) ||
    item.source !== expectedSource ||
    (index > 0 && item.timestamp <= parsed[index - 1].timestamp))) {
    throw new Error(`تعذر قراءة سجل الملاحظات المحلي (${key}). لم يُستخدم سجل غير صالح.`);
  }
  return parsed.slice(-MAX_SNAPSHOTS);
}

function saveObservations(mode, observations) {
  const key = mode === "live" ? LIVE_STORAGE_KEY : MANUAL_STORAGE_KEY;
  localStorage.setItem(key, JSON.stringify(observations.slice(-MAX_SNAPSHOTS)));
}

function getActiveObservations() {
  return activeMode === "live" ? liveObservations : manualObservations;
}

function appendObservation(observation) {
  const observations = getActiveObservations();
  const last = observations[observations.length - 1];
  if (last && observation.timestamp <= last.timestamp) return false;
  if (last && observation.capturedAt - last.capturedAt < SAMPLE_MIN_SPACING_MS) return false;
  const next = [...observations, observation].slice(-MAX_SNAPSHOTS);
  saveObservations(activeMode, next);
  observations.splice(0, observations.length, ...next);
  return true;
}

function calculateSma(prices, period) {
  if (prices.length < period) throw new Error(`insufficient samples for SMA${period}`);
  return prices.slice(-period).reduce((sum, price) => sum + price, 0) / period;
}

function calculateRsi(prices, period = 14) {
  if (prices.length < period + 1) throw new Error(`insufficient samples for RSI${period}`);
  let gains = 0;
  let losses = 0;
  for (let index = prices.length - period; index < prices.length; index += 1) {
    const change = prices[index] - prices[index - 1];
    if (change > 0) gains += change;
    if (change < 0) losses -= change;
  }
  const averageGain = gains / period;
  const averageLoss = losses / period;
  if (averageLoss === 0) return averageGain === 0 ? 50 : 100;
  return 100 - 100 / (1 + averageGain / averageLoss);
}

function analyzeObservations(observations, now = Date.now()) {
  const samples = observations.slice(-21);
  if (samples.length < 21) {
    return { key: "wait", ready: false, reason: `يلزم 21 ملاحظة سعر محلية على الأقل؛ المتوفر ${samples.length}. لا توجد بيانات شموع تاريخية من المصدر.` };
  }
  if (samples.some((item, index) => index > 0 &&
      item.capturedAt - samples[index - 1].capturedAt > SAMPLE_MAX_GAP_MS)) {
    return { key: "wait", ready: false, reason: "توجد فجوة زمنية أكبر من 3 دقائق بين الملاحظات؛ أُوقف التحليل بدل افتراض بيانات مفقودة." };
  }
  const latest = samples[samples.length - 1];
  if (now - latest.timestamp > MAX_FRESH_AGE_MS || latest.timestamp > now + 30 * 1000) {
    return { key: "wait", ready: false, reason: "آخر ملاحظة متأخرة أو مؤرخة بالمستقبل؛ لا تُعرض إشارة من سعر غير حديث." };
  }

  const prices = samples.map((item) => item.price);
  const current = prices[prices.length - 1];
  const sma9 = calculateSma(prices, 9);
  const sma21 = calculateSma(prices, 21);
  const rsi14 = calculateRsi(prices, 14);
  const previous20 = prices.slice(0, -1);
  const priorHigh = Math.max(...previous20);
  const priorLow = Math.min(...previous20);
  const last14 = prices.slice(-14);
  const low14 = Math.min(...last14);
  const high14 = Math.max(...last14);

  let key = "wait";
  let reason = "لا تتوافق شروط الاتجاه والزخم والاختراق معًا.";
  if (current > priorHigh && sma9 > sma21 && rsi14 >= 50 && rsi14 < 70 && current > low14) {
    key = "bullish";
    reason = `تحقق شرط تعليمي صاعد: السعر تجاوز أعلى الملاحظات العشرين السابقة، SMA9 فوق SMA21، وRSI14 ضمن [50، 70).`;
  } else if (current < priorLow && sma9 < sma21 && rsi14 >= 30 && rsi14 < 50 && current < high14) {
    key = "bearish";
    reason = `تحقق شرط تعليمي هابط: السعر كسر أدنى الملاحظات العشرين السابقة، SMA9 دون SMA21، وRSI14 ضمن [30، 50).`;
  }

  let scenario = null;
  if (key !== "wait") {
    const entry = current;
    const stop = key === "bullish" ? low14 : high14;
    const riskDistance = Math.abs(entry - stop);
    if (riskDistance > 0) {
      scenario = {
        entry,
        stop,
        target1: entry + (key === "bullish" ? 1 : -1) * riskDistance,
        target2: entry + (key === "bullish" ? 2 : -2) * riskDistance,
        riskDistance
      };
    } else {
      key = "wait";
      reason = "لم يتكون فرق سعر صالح بين الدخول الافتراضي ومستوى الإبطال؛ النتيجة انتظار.";
    }
  }

  return { key, ready: true, reason, current, sma9, sma21, rsi14, priorHigh, priorLow, low14, high14, scenario, sampleCount: samples.length };
}

function renderMode() {
  const live = activeMode === "live";
  elements.liveModeButton.classList.toggle("active", live);
  elements.manualModeButton.classList.toggle("active", !live);
  elements.liveModeButton.setAttribute("aria-pressed", String(live));
  elements.manualModeButton.setAttribute("aria-pressed", String(!live));
  elements.manualPanel.hidden = live;
  elements.refreshButton.hidden = !live;
  elements.sourceStatus.textContent = live ? "مصدر السعر: Gold-API · قراءة عامة" : "مصدر الملاحظات: إدخال يدوي";
}

function getLatestObservation() {
  const observations = getActiveObservations();
  return observations.length ? observations[observations.length - 1] : null;
}

function renderQuote(now = Date.now()) {
  const latest = activeMode === "live" ? (currentQuote || getLatestObservation()) : getLatestObservation();
  let quoteIsFresh = false;
  if (!latest) {
    elements.spotPrice.textContent = "—";
    elements.quoteTimestamp.textContent = "—";
    elements.quoteAge.textContent = "لا توجد ملاحظة سعر في هذا الوضع.";
    elements.freshnessBadge.textContent = "لا بيانات";
    elements.freshnessBadge.className = "freshness stale";
  } else {
    elements.spotPrice.textContent = formatPrice(latest.price);
    elements.quoteTimestamp.textContent = formatTimestamp(latest.timestamp);
    elements.quoteAge.textContent = `${formatAge(latest.timestamp, now)} · ${activeMode === "live" ? "توقيت Gold-API" : "توقيت الملاحظة اليدوية"}`;
    const age = now - latest.timestamp;
    quoteIsFresh = age >= -30 * 1000 && age <= MAX_FRESH_AGE_MS;
    const sourceError = activeMode === "live" ? lastError : manualError;
    elements.freshnessBadge.textContent = sourceError ? "آخر تحديث فشل" : quoteIsFresh ? "حديثة" : "متأخرة";
    elements.freshnessBadge.className = `freshness ${quoteIsFresh && !sourceError ? "fresh" : "stale"}`;
  }
  const sourceError = activeMode === "live" ? lastError : manualError;
  elements.dataAvailabilityStatus.textContent = !latest
    ? "لا توجد نقطة سعر متاحة؛ لا توجد شموع OHLC حية."
    : sourceError
      ? `فشل آخر تحديث؛ آخر نقطة ${quoteIsFresh ? "ما زالت ضمن حد العمر" : "قديمة"} · ${activeMode === "live" ? "Gold-API" : "إدخال يدوي"} · لا توجد شموع OHLC.`
      : `${quoteIsFresh ? "نقطة سعر حديثة" : "آخر نقطة سعر قديمة"} · ${activeMode === "live" ? "Gold-API" : "إدخال يدوي"} · لا توجد شموع OHLC.`;
  elements.quoteError.textContent = activeMode === "live" ? lastError : manualError;
  elements.statusDot.className = activeMode === "live" && !lastError ? "live-dot" : "live-dot offline";
  elements.lastChecked.textContent = currentQuote && activeMode === "live"
    ? `آخر تحقق محلي: ${formatTimestamp(currentQuote.capturedAt)}`
    : activeMode === "manual" ? "إدخال يدوي · لا اتصال بمصدر خارجي" : "بانتظار فحص المصدر";
}

function setScenarioGrid(scenario) {
  const values = scenario
    ? [scenario.entry, scenario.stop, scenario.target1, scenario.target2].map((value) => `${formatPrice(value)} USD`)
    : ["—", "—", "—", "—"];
  for (const [index, cell] of [...elements.scenarioGrid.children].entries()) {
    cell.querySelector("strong").textContent = values[index];
  }
  elements.useScenarioButton.disabled = !scenario;
}

function renderAnalysis(now = Date.now()) {
  const observations = getActiveObservations();
  analysisResult = analyzeObservations(observations, now);
  const labels = { bullish: "شرط عينة صاعد", bearish: "شرط عينة هابط", wait: "انتظار" };
  elements.signalBadge.textContent = labels[analysisResult.key];
  elements.signalBadge.className = `signal-badge ${analysisResult.key}`;
  elements.signalSummary.textContent = activeMode === "live"
    ? "الإطار: ملاحظات سعر نقطية متباعدة نحو دقيقة؛ ليست شموع 1m أو 15m."
    : "الإطار: ملاحظات سعر يدوية؛ التوقيت والفواصل يعتمدان على إدخالاتك، وليست شموع سوق.";

  for (const [element, value] of [
    [elements.sma9Value, analysisResult.sma9],
    [elements.sma21Value, analysisResult.sma21]
  ]) element.textContent = Number.isFinite(value) ? `${formatPrice(value)} USD` : "—";
  elements.rsiValue.textContent = Number.isFinite(analysisResult.rsi14) ? analysisResult.rsi14.toFixed(1) : "—";
  elements.rangeValue.textContent = Number.isFinite(analysisResult.low14) && Number.isFinite(analysisResult.high14)
    ? `${formatPrice(analysisResult.low14)} – ${formatPrice(analysisResult.high14)}`
    : "—";
  setScenarioGrid(analysisResult.scenario);
  elements.signalReason.textContent = analysisResult.reason;
}

function renderObservations(now = Date.now()) {
  const observations = getActiveObservations();
  elements.recordCount.textContent = `${Math.min(observations.length, 21)} / 21 · محفوظ ${observations.length}`;
  elements.observationsBody.replaceChildren();
  const recent = observations.slice(-10).reverse();
  if (recent.length === 0) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 4;
    cell.textContent = "لا توجد ملاحظات بعد.";
    row.append(cell);
    elements.observationsBody.append(row);
    return;
  }
  for (const observation of recent) {
    const row = document.createElement("tr");
    const values = [
      formatTimestamp(observation.timestamp),
      `${formatPrice(observation.price)} USD`,
      observation.source === "live" ? "Gold-API" : "يدوي",
      formatAge(observation.timestamp, now)
    ];
    for (const value of values) {
      const cell = document.createElement("td");
      cell.textContent = value;
      row.append(cell);
    }
    elements.observationsBody.append(row);
  }
}

function saveJournalState() {
  if (!journalStorageAvailable || !storageReadable) return false;
  try {
    localStorage.setItem(JOURNAL_STORAGE_KEY, JSON.stringify(journalState));
    return true;
  } catch (error) {
    journalStorageAvailable = false;
    journalStorageError = "تعذر حفظ سجل الإشارات التجريبي في التخزين المحلي.";
    return false;
  }
}

function eventReason(event) {
  const direction = event.direction === "bullish" ? "صاعد" : "هابط";
  if (event.type === "entry") {
    const context = event.context;
    const ruleLabel = context.exitRule === "trailing_1r" ? "قاعدة وقف التتبع 1R/هدف 2R" : "قاعدة الخروج الحالية";
    return `تحقق الشرط ${direction}؛ SMA9 ${formatPrice(context.sma9)}، SMA21 ${formatPrice(context.sma21)}، RSI14 ${Number(context.rsi14).toFixed(1)}، ${context.sampleCount} ملاحظة. ${ruleLabel}.`;
  }
  const reasons = {
    invalidation: "بلغ السعر الملاحظ مستوى الإبطال/الوقف.",
    target_1r: "بلغ السعر الملاحظ الهدف الأول 1R؛ أُغلق السيناريو التجريبي.",
    target_2r: "بلغ السعر الملاحظ الهدف الثابت 2R؛ أُغلق السيناريو التجريبي.",
    breakeven_stop: "لامس السعر وقف التعادل بعد تفعيل 1R.",
    trailing_stop: "لامس السعر الوقف المتحرك المحسوب من أفضل سعر ملاحظ.",
    signal_ceased: "زالت شروط الإشارة عند ملاحظة سعر حديثة."
  };
  return `${reasons[event.reason] || "انتهى السيناريو التجريبي."} اتجاه الإشارة: ${direction}.`;
}

function sendJournalNotification(event) {
  const typeLabel = event.type === "entry" ? "دخول افتراضي" : "خروج افتراضي";
  const direction = event.direction === "bullish" ? "صاعد" : "هابط";
  const message = `${typeLabel} ${direction} · ${formatPrice(event.price)} USD/oz · ${eventReason(event)}`;
  elements.journalNotice.textContent = `${formatTimestamp(event.timestamp)} · ${message}`;
  const NotificationApi = window.Notification;
  if (SignalJournal.permissionStatus(NotificationApi) !== "granted") return;
  try {
    new NotificationApi(`XAU/USD · ${typeLabel}`, {
      body: `${direction} · ${formatPrice(event.price)} USD/oz · ${eventReason(event)}`,
      tag: event.id
    });
  } catch (error) {
    elements.notificationStatus.textContent = "تعذر عرض إشعار المتصفح؛ ستظل التنبيهات داخل اللوحة.";
  }
}

function renderExitRuleDescription() {
  const activeRule = journalState.active && journalState.active.exitRule;
  const selection = selectedExitRule === "trailing_1r"
    ? "الجديدة: بعد +1R يتحرك الوقف إلى التعادل ثم يتبع أفضل سعر بمسافة 1R؛ الهدف 2R."
    : "الحالية: الخروج عند الإبطال أو الهدف الأول 1R أو زوال شرط الإشارة.";
  const current = activeRule && activeRule !== selectedExitRule
    ? " السيناريو المفتوح يحتفظ بقاعدته الأصلية؛ الاختيار يسري على الإشارات الجديدة."
    : " الاختيار يسري على الإشارات الجديدة.";
  elements.exitRuleSelect.value = selectedExitRule;
  elements.exitRuleDescription.textContent = `${selection}${current}${exitRuleSaveError ? ` ${exitRuleSaveError}` : ""}`;
}

function changeExitRule() {
  const value = elements.exitRuleSelect.value;
  if (!["existing", "trailing_1r"].includes(value)) return;
  selectedExitRule = value;
  try {
    localStorage.setItem(EXIT_RULE_STORAGE_KEY, selectedExitRule);
    exitRuleSaveError = "";
  } catch (error) {
    exitRuleSaveError = "تعذر حفظ اختيار الخروج؛ قد يعود إلى القاعدة الحالية بعد إعادة التحميل.";
  }
  render();
}

function renderNotificationPermission() {
  if (!CANDLE_DATA_FOR_LIVE_ALERTS) {
    elements.notificationButton.disabled = true;
    elements.notificationButton.textContent = "التنبيهات موقوفة لغياب الشموع";
    elements.notificationStatus.textContent = "لا تُطلب صلاحية المتصفح؛ لا توجد بيانات OHLC موثقة لتوليد تنبيه.";
    return;
  }
  const NotificationApi = window.Notification;
  const permission = SignalJournal.permissionStatus(NotificationApi);
  if (permission === "unsupported") {
    elements.notificationButton.disabled = true;
    elements.notificationButton.textContent = "إشعارات المتصفح غير متاحة";
    elements.notificationStatus.textContent = "ستظهر التنبيهات داخل اللوحة فقط.";
  } else if (permission === "granted") {
    elements.notificationButton.disabled = true;
    elements.notificationButton.textContent = "إشعارات المتصفح مفعّلة";
    elements.notificationStatus.textContent = "تظهر التنبيهات هنا وفي إشعارات المتصفح ما دام مسموحًا بها.";
  } else if (permission === "denied") {
    elements.notificationButton.disabled = true;
    elements.notificationButton.textContent = "إشعارات المتصفح مرفوضة";
    elements.notificationStatus.textContent = "لن نطلب الإذن مجددًا؛ ستظهر التنبيهات داخل اللوحة.";
  } else {
    elements.notificationButton.disabled = false;
    elements.notificationButton.textContent = "تفعيل إشعارات المتصفح";
    elements.notificationStatus.textContent = "لا يُطلب الإذن إلا بعد الضغط على الزر؛ واللوحة تعرض التنبيهات دائمًا.";
  }
}

async function requestBrowserNotificationPermission() {
  const result = await SignalJournal.requestNotificationPermission(window.Notification);
  renderNotificationPermission();
  if (result.status === "error") {
    elements.notificationStatus.textContent = "تعذر طلب الإذن؛ ستظل التنبيهات داخل اللوحة.";
  } else if (result.status === "default") {
    elements.notificationStatus.textContent = "لم يُمنح الإذن؛ ستظل التنبيهات داخل اللوحة.";
  }
}

function renderJournal(now = Date.now()) {
  if (!journalInitialized) {
    journalInitialized = true;
    const latest = getLatestObservation();
    if (latest && !journalState.lastProcessedKey) {
      journalState = SignalJournal.baseline(journalState, latest, analysisResult.ready ? analysisResult.key : null);
      saveJournalState();
    }
  }

  const latest = getLatestObservation();
  const allowProcessing = CANDLE_DATA_FOR_LIVE_ALERTS &&
    journalStorageAvailable &&
    (activeMode !== "live" || !lastError) &&
    (activeMode !== "manual" || !manualError);
  if (latest) {
    const result = SignalJournal.processObservation(
      journalState,
      latest,
      analysisResult,
      now,
      { allowProcessing, maxAgeMs: MAX_FRESH_AGE_MS, exitRule: selectedExitRule }
    );
    if (result.state !== journalState) {
      journalState = result.state;
      saveJournalState();
      if (result.event) sendJournalNotification(result.event);
    }
  }

  const fresh = SignalJournal.isFreshObservation(latest, now, MAX_FRESH_AGE_MS);
  if (!journalStorageAvailable) {
    elements.journalStatus.textContent = journalStorageError || "التتبع متوقف؛ التخزين المحلي غير متاح.";
  } else if (!CANDLE_DATA_FOR_LIVE_ALERTS) {
    elements.journalStatus.textContent = "تنبيهات الدخول والخروج موقوفة: لا توجد شموع OHLC حية؛ شرط العينة النقطية ليس تنبيهًا.";
  } else if (activeMode === "live" && lastError) {
    elements.journalStatus.textContent = "التتبع متوقف مؤقتًا بسبب خطأ/انقطاع مصدر السعر؛ لا يُسجل خروج دون ملاحظة حديثة.";
  } else if (!fresh || !analysisResult.ready) {
    elements.journalStatus.textContent = "التتبع ينتظر بيانات كافية وحديثة؛ لا تُنشأ أحداث من سعر متأخر أو مفقود.";
  } else if (journalState.active) {
    elements.journalStatus.textContent = journalState.active.exitRule === "trailing_1r"
      ? "مراقبة قاعدة التعادل/التتبع: تحديث الوقف من كل ملاحظة ينطبق على الملاحظة التالية، وليس على حركة سابقة بين العينات."
      : "مراقبة قاعدة الخروج الحالية؛ سيُسجل الخروج عند الإبطال أو هدف 1R أو زوال الشرط.";
  } else {
    elements.journalStatus.textContent = "ينتظر أول انتقال جديد إلى شرط صاعد أو هابط؛ لا يعيد تنبيه الشرط نفسه.";
  }

  if (journalState.active) {
    const active = journalState.active;
    const direction = active.direction === "bullish" ? "صاعد" : "هابط";
    const trailing = active.exitRule === "trailing_1r";
    const activeStop = trailing && active.trailingActive ? active.trailingStop : active.stop;
    const target = trailing ? active.target2 : active.target1;
    const atBreakEven = active.direction === "bullish"
      ? activeStop <= active.entryPrice
      : activeStop >= active.entryPrice;
    const stopLabel = !trailing
      ? "الإبطال"
      : !active.trailingActive
        ? "الوقف الابتدائي"
        : atBreakEven ? "وقف التعادل" : "الوقف المتحرك";
    elements.journalActive.hidden = false;
    elements.journalActive.textContent =
      `سيناريو ${direction} مفتوح للمراقبة فقط · الدخول ${formatPrice(active.entryPrice)} USD/oz عند ${formatTimestamp(active.entryAt)} · ${stopLabel} ${formatPrice(activeStop)} · ${trailing ? "الهدف 2R" : "الهدف 1R"} ${formatPrice(target)}${trailing ? ` · أفضل سعر ${formatPrice(active.bestFavorablePrice)}${active.trailingActive ? " · التتبع مفعّل" : " · التتبع ينتظر +1R"}` : ""}. لا توجد صفقة فعلية.`;
  } else {
    elements.journalActive.hidden = true;
    elements.journalActive.textContent = "";
  }

  elements.journalEventsBody.replaceChildren();
  const recent = journalState.events.slice(-20).reverse();
  if (recent.length === 0) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 4;
    cell.textContent = "لا توجد أحداث مسجلة بعد.";
    row.append(cell);
    elements.journalEventsBody.append(row);
  } else {
    for (const event of recent) {
      const row = document.createElement("tr");
      const values = [
        formatTimestamp(event.timestamp),
        `${event.type === "entry" ? "دخول افتراضي" : "خروج افتراضي"} · ${event.direction === "bullish" ? "صاعد" : "هابط"}`,
        `${formatPrice(event.price)} USD/oz`,
        eventReason(event)
      ];
      for (const value of values) {
        const cell = document.createElement("td");
        cell.textContent = value;
        row.append(cell);
      }
      elements.journalEventsBody.append(row);
    }
  }
  renderExitRuleDescription();
  renderNotificationPermission();
}

function calculatePositionSize() {
  const budget = Number(elements.riskBudget.value);
  const entry = Number(elements.calcEntry.value);
  const stop = Number(elements.calcStop.value);
  const distance = Math.abs(entry - stop);
  if (![budget, entry, stop, distance].every(Number.isFinite) || budget <= 0 || entry <= 0 || stop <= 0 || distance <= 0) {
    elements.positionSize.textContent = "—";
    elements.positionNotional.textContent = "أدخل حد خسارة موجبًا وسعرَي دخول وإبطال مختلفين.";
    return;
  }
  const ounces = budget / distance;
  const notional = ounces * entry;
  if (!Number.isFinite(ounces) || !Number.isFinite(notional)) {
    elements.positionSize.textContent = "—";
    elements.positionNotional.textContent = "القيم المدخلة كبيرة جدًا لحساب الحجم.";
    return;
  }
  elements.positionSize.textContent = `${formatQuantity(ounces)} أونصة`;
  elements.positionNotional.textContent = `قيمة اسمية افتراضية: ${formatPrice(notional)} USD · فرق الإبطال: ${formatPrice(distance)} USD/oz`;
}

function render(now = Date.now()) {
  renderMode();
  renderQuote(now);
  renderAnalysis(now);
  renderJournal(now);
  renderObservations(now);
  calculatePositionSize();
}

async function fetchLiveQuote() {
  if (requestInFlight || activeMode !== "live") return;
  const requestMode = activeMode;
  requestInFlight = true;
  elements.refreshButton.disabled = true;
  lastError = storageLoadError;
  try {
    const response = await fetch(PRICE_URL, { headers: { Accept: "application/json" }, cache: "no-store" });
    if (!response.ok) throw new Error(`رفض مصدر Gold-API الطلب (HTTP ${response.status}).`);
    const quote = await response.json();
    const price = Number(quote.price);
    const timestamp = Date.parse(quote.updatedAt);
    if (quote.symbol !== "XAU" || quote.currency !== "USD" || !Number.isFinite(price) || price <= 0 || !Number.isFinite(timestamp)) {
      throw new Error("استجابة مصدر Gold-API ناقصة أو غير صالحة؛ لم تُستخدم قيمة بديلة.");
    }
    const capturedAt = Date.now();
    if (timestamp > capturedAt + 30 * 1000) throw new Error("توقيت السعر من المصدر يقع في المستقبل؛ لم يُستخدم.");
    currentQuote = { price, timestamp, capturedAt, source: "live" };
    try {
      if (!storageReadable) throw new Error(storageLoadError || "تعذر قراءة التخزين المحلي.");
      if (activeMode === requestMode && activeMode === "live") appendObservation(currentQuote);
    } catch (storageError) {
      lastError = "تعذر حفظ ملاحظة السعر في التخزين المحلي؛ السعر الحالي ظاهر لكن لن يُضاف إلى سجل المؤشرات.";
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    lastError = /Failed to fetch|NetworkError|Load failed/i.test(message)
      ? "تعذر الوصول إلى Gold-API (شبكة أو CORS). لا تُعرض بيانات بديلة."
      : message || "تعذر الوصول إلى Gold-API. لا تُعرض بيانات بديلة.";
  } finally {
    requestInFlight = false;
    elements.refreshButton.disabled = false;
    render();
  }
}

function switchMode(mode) {
  if (!["live", "manual"].includes(mode)) throw new Error("Unknown observation mode");
  activeMode = mode;
  manualError = "";
  try {
    if (!storageReadable) throw new Error(storageLoadError || "تعذر قراءة التخزين المحلي.");
    localStorage.setItem(MODE_STORAGE_KEY, mode);
    lastError = "";
  } catch (error) {
    lastError = error instanceof Error ? `تعذر حفظ اختيار الوضع: ${error.message}` : "تعذر حفظ اختيار الوضع.";
  }
  if (mode === "live") fetchLiveQuote();
  render();
}

function setManualTimestampDefault() {
  const now = new Date();
  now.setMinutes(now.getMinutes() - now.getTimezoneOffset());
  elements.manualTime.value = now.toISOString().slice(0, 16);
}

function addManualObservation() {
  const price = Number(elements.manualPrice.value);
  const timestamp = Date.parse(elements.manualTime.value);
  const capturedAt = Date.now();
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(timestamp)) {
    manualError = "أدخل سعرًا موجبًا ووقت ملاحظة صالحًا.";
    render();
    return;
  }
  if (timestamp > capturedAt + 30 * 1000) {
    manualError = "وقت الملاحظة لا يمكن أن يكون في المستقبل.";
    render();
    return;
  }
  const last = manualObservations[manualObservations.length - 1];
  if (last && timestamp <= last.timestamp) {
    manualError = "يجب أن يكون وقت الملاحظة أحدث من آخر إدخال يدوي.";
    render();
    return;
  }
  if (last && timestamp - last.timestamp < SAMPLE_MIN_SPACING_MS) {
    manualError = "اترك دقيقة تقريبًا بين الملاحظات حتى لا تحسب تكرارًا لنقطة واحدة.";
    render();
    return;
  }
  if (!storageReadable) {
    manualError = storageLoadError || "تعذر قراءة التخزين المحلي؛ امسح بيانات الموقع من المتصفح ثم أعد فتح التطبيق.";
    render();
    return;
  }
  activeMode = "manual";
  const observation = { price, timestamp, capturedAt: timestamp, source: "manual" };
  const nextObservations = [...manualObservations, observation].slice(-MAX_SNAPSHOTS);
  try {
    saveObservations("manual", nextObservations);
  } catch (error) {
    manualError = "تعذر حفظ الملاحظة اليدوية في التخزين المحلي.";
    render();
    return;
  }
  manualObservations.splice(0, manualObservations.length, ...nextObservations);
  try {
    localStorage.setItem(MODE_STORAGE_KEY, "manual");
    manualError = "";
  } catch (error) {
    manualError = "حُفظت الملاحظة اليدوية، لكن تعذر حفظ اختيار الوضع بعد إعادة فتح الصفحة.";
  }
  elements.manualPrice.value = "";
  setManualTimestampDefault();
  render();
}

function useScenarioInCalculator() {
  if (!analysisResult.scenario) return;
  elements.calcEntry.value = analysisResult.scenario.entry.toFixed(2);
  elements.calcStop.value = analysisResult.scenario.stop.toFixed(2);
  calculatePositionSize();
}

function initialize() {
  elements.manualTime.value = "";
  setManualTimestampDefault();
  elements.refreshButton.addEventListener("click", fetchLiveQuote);
  elements.liveModeButton.addEventListener("click", () => switchMode("live"));
  elements.manualModeButton.addEventListener("click", () => switchMode("manual"));
  elements.addManualButton.addEventListener("click", addManualObservation);
  elements.useScenarioButton.addEventListener("click", useScenarioInCalculator);
  elements.exitRuleSelect.addEventListener("change", changeExitRule);
  elements.notificationButton.addEventListener("click", requestBrowserNotificationPermission);
  for (const input of [elements.riskBudget, elements.calcEntry, elements.calcStop]) {
    input.addEventListener("input", () => {
      calculatePositionSize();
    });
  }
  render();
  if (activeMode === "live") fetchLiveQuote();
  window.setInterval(() => {
    if (activeMode === "live") fetchLiveQuote();
  }, POLL_INTERVAL_MS);
  window.setInterval(() => render(), 10 * 1000);
}

initialize();
