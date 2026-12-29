(function () {
  "use strict";

  const csvApi = window.XauCsvBacktest;
  const journal = window.SignalJournal;
  const results = document.getElementById("testResults");
  let assertions = 0;

  function assert(condition, message) {
    assertions += 1;
    if (!condition) throw new Error(message);
  }

  function equal(actual, expected, message) {
    assert(actual === expected, `${message}: expected ${expected}, got ${actual}`);
  }

  function makeCandles(count, intervalMinutes = 15, start = Date.UTC(2025, 0, 1)) {
    const candles = [];
    let close = 2000;
    for (let index = 0; index < count; index += 1) {
      if (index > 0) close += index === 20 ? 3 : index % 5 < 3 ? 1 : -1;
      candles.push({
        timestamp: start + index * intervalMinutes * 60 * 1000,
        open: close - 0.1,
        high: close + 0.5,
        low: close - 0.5,
        close
      });
    }
    return candles;
  }

  function makeCsv(candles, header = "Timestamp,Open,High,Low,Close") {
    return [header, ...candles.map((candle) =>
      `${new Date(candle.timestamp).toISOString()},${candle.open},${candle.high},${candle.low},${candle.close}`
    )].join("\n");
  }

  function journalObservation(at, price) {
    return { source: "live", timestamp: at, capturedAt: at, price };
  }

  function journalAnalysis(key, entry, stop) {
    const risk = Math.abs(entry - stop);
    return {
      key,
      ready: true,
      reason: `rule-${key}`,
      sma9: 101,
      sma21: 100,
      rsi14: 55,
      sampleCount: 21,
      scenario: key === "wait" ? null : {
        entry,
        stop,
        target1: entry + (key === "bullish" ? risk : -risk),
        target2: entry + (key === "bullish" ? risk * 2 : -risk * 2),
        riskDistance: risk
      }
    };
  }

  try {
    assert(csvApi && journal, "Both local test modules loaded.");

    const one = csvApi.parseCsvText(
      "Timestamp,Open,High,Low,Close\n2025-01-01T10:00:00+03:00,2000,2002,1998,2001",
      { expectedIntervalMinutes: 15, timezoneOffsetMinutes: 0, nowMs: Date.UTC(2030, 0, 1) }
    );
    equal(one.errors.length, 0, "Explicit timezone CSV parses");
    equal(one.meta.naiveTimestampRows, 0, "Explicit timezone is recognized");
    equal(one.candles[0].timestamp, Date.UTC(2025, 0, 1, 7), "Explicit UTC offset is applied");

    const naive = csvApi.parseCsvText(
      "Date;Time;Open;High;Low;Close\n2025.01.01;10:00:00;2000,5;2002,0;1998,0;2001,0",
      { expectedIntervalMinutes: 15, timezoneOffsetMinutes: 180, nowMs: Date.UTC(2030, 0, 1) }
    );
    equal(naive.errors.length, 0, "MT5-style semicolon CSV parses");
    equal(naive.meta.naiveTimestampRows, 1, "Naive timestamp is counted");
    equal(naive.candles[0].timestamp, Date.UTC(2025, 0, 1, 7), "User timezone offset is applied");
    equal(naive.candles[0].open, 2000.5, "Decimal comma is parsed with semicolon delimiter");

    const invalidCost = csvApi.parseCsvText(
      "Timestamp,Open,High,Low,Close,Spread,Commission\n2025-01-01T10:00:00Z,2000,2002,1998,2001,-1,-0.5",
      { expectedIntervalMinutes: 15, timezoneOffsetMinutes: 0, nowMs: Date.UTC(2030, 0, 1) }
    );
    assert(invalidCost.errors.some((error) => error.includes("Spread")), "Negative spread is rejected");

    const validCostCandles = makeCandles(90);
    const costCsv = [
      "Timestamp,Open,High,Low,Close,Spread,Commission",
      ...validCostCandles.map((candle) =>
        `${new Date(candle.timestamp).toISOString()},${candle.open},${candle.high},${candle.low},${candle.close},10,0.5`
      )
    ].join("\n");
    const validCosts = csvApi.parseCsvText(costCsv, {
      expectedIntervalMinutes: 15,
      timezoneOffsetMinutes: 0,
      nowMs: validCostCandles[validCostCandles.length - 1].timestamp + 15 * 60 * 1000
    });
    equal(validCosts.errors.length, 0, "Spread and commission columns validate");
    equal(validCosts.meta.spreadCoverage, 1, "Spread coverage is complete");
    const costReport = csvApi.runHoldoutBacktest(validCosts.candles, {
      expectedIntervalMinutes: 15,
      commissionPercentPerSide: 0.1,
      slippagePercentPerSide: 0.05,
      hasSpread: true,
      spreadUnit: "points",
      pointSize: 0.01
    });
    equal(costReport.protocol.costs.pointSize, 0.01, "MT5 points are converted using explicit point size");
    equal(costReport.protocol.costs.csvCommissionApplied, false, "CSV commission is not silently applied");
    assert(csvApi.runHoldoutBacktest(validCosts.candles, {
      expectedIntervalMinutes: 15,
      commissionPercentPerSide: 0.1,
      slippagePercentPerSide: 0.05,
      hasSpread: true,
      spreadUnit: "points"
    }).error !== null, "Spread points require an explicit conversion size");

    const badOhlc = csvApi.parseCsvText(
      "Timestamp,Open,High,Low,Close\n2025-01-01T10:00:00Z,2000,1999,1998,2001",
      { expectedIntervalMinutes: 15, timezoneOffsetMinutes: 0, nowMs: Date.UTC(2030, 0, 1) }
    );
    assert(badOhlc.errors.some((error) => error.includes("ترتيب OHLC")), "Impossible OHLC is rejected");

    const duplicate = makeCandles(2);
    duplicate[1].timestamp = duplicate[0].timestamp;
    const duplicateResult = csvApi.parseCsvText(makeCsv(duplicate), {
      expectedIntervalMinutes: 15, timezoneOffsetMinutes: 0, nowMs: Date.UTC(2030, 0, 1)
    });
    assert(duplicateResult.errors.some((error) => error.includes("مكرر")), "Duplicate timestamps are rejected");

    const gapCandles = makeCandles(3);
    gapCandles[2].timestamp += 15 * 60 * 1000;
    const gapResult = csvApi.parseCsvText(makeCsv(gapCandles), {
      expectedIntervalMinutes: 15, timezoneOffsetMinutes: 0, nowMs: Date.UTC(2030, 0, 1)
    });
    equal(gapResult.gaps.length, 1, "Time gap is surfaced");
    equal(gapResult.gaps[0].missingBars, 1, "Missing candle count is correct");

    const incomplete = makeCandles(2);
    const incompleteResult = csvApi.parseCsvText(makeCsv(incomplete), {
      expectedIntervalMinutes: 15,
      timezoneOffsetMinutes: 0,
      nowMs: incomplete[1].timestamp + 15 * 60 * 1000 - 1
    });
    assert(incompleteResult.errors.some((error) => error.includes("غير مكتملة")), "Open final candle is rejected");

    const signalCandles = makeCandles(25, 1);
    equal(csvApi.calculateSignal(signalCandles, 20, 60 * 1000).key, "bullish", "Completed bullish rule can trigger");
    const earlierSignal = csvApi.calculateSignal(signalCandles, 20, 60 * 1000).key;
    signalCandles[24].close = 1;
    equal(csvApi.calculateSignal(signalCandles, 20, 60 * 1000).key, earlierSignal, "Future candles cannot change a past signal");
    signalCandles[20].timestamp += 60 * 60 * 1000;
    equal(csvApi.calculateSignal(signalCandles, 20, 60 * 1000).key, "wait", "Signals wait through a discontinuous lookback");

    const long = {
      direction: 1, entryPrice: 100, risk: 5, stop: 95, best: 100, trailingActive: false
    };
    const longAtBreakEven = csvApi.updateTrailingStop(long, { high: 105, low: 99 });
    equal(longAtBreakEven.stop, 100, "Long stop moves to breakeven at +1R");
    const longTrail = csvApi.updateTrailingStop(longAtBreakEven, { high: 108, low: 101 });
    equal(longTrail.stop, 103, "Long stop trails 1R from favorable high");
    const longNoLoosen = csvApi.updateTrailingStop(longTrail, { high: 106, low: 102 });
    equal(longNoLoosen.stop, 103, "Long trailing stop never loosens");

    const short = {
      direction: -1, entryPrice: 100, risk: 5, stop: 105, best: 100, trailingActive: false
    };
    const shortAtBreakEven = csvApi.updateTrailingStop(short, { high: 101, low: 95 });
    equal(shortAtBreakEven.stop, 100, "Short stop moves to breakeven at +1R");
    const shortTrail = csvApi.updateTrailingStop(shortAtBreakEven, { high: 99, low: 92 });
    equal(shortTrail.stop, 97, "Short stop trails 1R from favorable low");
    const shortNoLoosen = csvApi.updateTrailingStop(shortTrail, { high: 98, low: 94 });
    equal(shortNoLoosen.stop, 97, "Short trailing stop never loosens");

    const collision = csvApi.barExit(
      { direction: 1, stop: 95, target: 110, signal: "bullish" },
      { open: 100, low: 94, high: 111, close: 105 },
      "bullish",
      false
    );
    equal(collision.reason, "stop", "Stop wins when stop and target touch in one candle");
    const shortCollision = csvApi.barExit(
      { direction: -1, stop: 105, target: 90, signal: "bearish" },
      { open: 100, low: 89, high: 106, close: 95 },
      "bearish",
      false
    );
    equal(shortCollision.reason, "stop", "Short stop wins if both limits touch in one candle");
    const gapExit = csvApi.barExit(
      { direction: 1, stop: 95, target: 110, signal: "bullish" },
      { open: 92, low: 90, high: 100, close: 96 },
      "bullish",
      false
    );
    equal(gapExit.price, 92, "Stop gap is filled at candle open");

    const allCandles = makeCandles(90);
    const imported = csvApi.parseCsvText(makeCsv(allCandles), {
      expectedIntervalMinutes: 15,
      timezoneOffsetMinutes: 0,
      nowMs: allCandles[allCandles.length - 1].timestamp + 15 * 60 * 1000
    });
    equal(imported.errors.length, 0, "Complete OHLC dataset validates");
    const report = csvApi.runHoldoutBacktest(imported.candles, {
      expectedIntervalMinutes: 15,
      commissionPercentPerSide: 0,
      slippagePercentPerSide: 0,
      spreadUnit: "points",
      hasSpread: false
    });
    equal(report.error, null, "Holdout report runs on validated candles");
    equal(report.windows.length, 3, "Report has three chronological windows");
    assert(report.protocol.sufficientEvidence === false, "Short synthetic sample is marked insufficient");
    equal(report.protocol.testBars, 27, "Final 30 percent is reserved for testing");
    assert(Number.isFinite(report.baseline.netPnlUsdPerOunce), "Net P&L is finite");
    equal(csvApi.runHoldoutBacktest(imported.candles, {}).error !== null, true, "Missing cost/timeframe assumptions are rejected");

    const state = journal.createState();
    const observation = {
      source: "live", timestamp: Date.UTC(2025, 0, 1), capturedAt: Date.UTC(2025, 0, 1), price: 2000
    };
    const paused = journal.processObservation(state, observation, { ready: true, key: "bullish" }, observation.timestamp, {
      allowProcessing: false, maxAgeMs: 180 * 1000
    });
    equal(paused.state.events.length, 0, "Alert processing can be safely gated");

    let journalState = journal.createState();
    const entryObservation = journalObservation(10_000, 100);
    const journalEntry = journal.processObservation(
      journalState,
      entryObservation,
      journalAnalysis("bullish", 100, 95),
      10_000,
      { exitRule: "trailing_1r" }
    );
    equal(journalEntry.status, "entered", "Paper journal opens a simulated signal");
    const duplicateEntry = journal.processObservation(
      journalEntry.state,
      entryObservation,
      journalAnalysis("bullish", 100, 95),
      10_000,
      { exitRule: "trailing_1r" }
    );
    equal(duplicateEntry.status, "duplicate", "Journal suppresses duplicate sample");
    journalState = journal.processObservation(
      journalEntry.state,
      journalObservation(20_000, 105),
      journalAnalysis("bullish", 105, 100),
      20_000
    ).state;
    equal(journalState.active.trailingStop, 100, "Journal moves long stop to breakeven at +1R");
    journalState = journal.processObservation(
      journalState,
      journalObservation(30_000, 108),
      journalAnalysis("bullish", 108, 103),
      30_000
    ).state;
    equal(journalState.active.trailingStop, 103, "Journal raises long trailing stop");
    const journalExit = journal.processObservation(
      journalState,
      journalObservation(40_000, 103),
      journalAnalysis("bullish", 103, 98),
      40_000
    );
    equal(journalExit.event.reason, "trailing_stop", "Journal logs trailing-stop exit");

    journalState = journal.createState();
    const shortEntry = journal.processObservation(
      journalState,
      journalObservation(50_000, 100),
      journalAnalysis("bearish", 100, 105),
      50_000,
      { exitRule: "trailing_1r" }
    );
    journalState = journal.processObservation(
      shortEntry.state,
      journalObservation(60_000, 95),
      journalAnalysis("bearish", 95, 100),
      60_000
    ).state;
    equal(journalState.active.trailingStop, 100, "Journal moves short stop to breakeven at +1R");
    journalState = journal.processObservation(
      journalState,
      journalObservation(70_000, 92),
      journalAnalysis("bearish", 92, 97),
      70_000
    ).state;
    equal(journalState.active.trailingStop, 97, "Journal lowers short trailing stop");
    const targetExit = journal.processObservation(
      journalState,
      journalObservation(80_000, 90),
      journalAnalysis("bearish", 90, 95),
      80_000
    );
    equal(targetExit.event.reason, "target_2r", "Journal retains fixed 2R target");

    results.textContent = `نجحت ${assertions} عملية تحقق.`;
    results.dataset.status = "passed";
  } catch (error) {
    results.textContent = `فشل بعد ${assertions} عملية تحقق: ${error.message}`;
    results.dataset.status = "failed";
    throw error;
  }
})();
