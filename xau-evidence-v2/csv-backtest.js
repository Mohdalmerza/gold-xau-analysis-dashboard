(function (root) {
  "use strict";

  const MAX_ROWS = 500000;
  const MAX_ERRORS_SHOWN = 20;
  const TEST_FRACTION = 0.3;
  const REQUIRED_TEST_DAYS = 30;
  const REQUIRED_TEST_TRADES = 100;
  const REQUIRED_TRADES_PER_WINDOW = 20;

  function detectDelimiter(line) {
    const counts = { ",": 0, ";": 0, "\t": 0 };
    let quoted = false;
    for (let index = 0; index < line.length; index += 1) {
      const character = line[index];
      if (character === "\"") {
        if (quoted && line[index + 1] === "\"") {
          index += 1;
        } else {
          quoted = !quoted;
        }
      } else if (!quoted && Object.prototype.hasOwnProperty.call(counts, character)) {
        counts[character] += 1;
      }
    }
    return Object.entries(counts).sort((left, right) => right[1] - left[1])[0][0];
  }

  function readRows(text, delimiter) {
    const rows = [];
    let row = [];
    let cell = "";
    let quoted = false;
    for (let index = 0; index < text.length; index += 1) {
      const character = text[index];
      if (character === "\"") {
        if (quoted && text[index + 1] === "\"") {
          cell += "\"";
          index += 1;
        } else {
          quoted = !quoted;
        }
      } else if (!quoted && character === delimiter) {
        row.push(cell.trim());
        cell = "";
      } else if (!quoted && (character === "\n" || character === "\r")) {
        row.push(cell.trim());
        cell = "";
        if (row.some((value) => value !== "")) rows.push(row);
        row = [];
        if (character === "\r" && text[index + 1] === "\n") index += 1;
      } else {
        cell += character;
      }
    }
    if (quoted) throw new Error("ملف CSV ينتهي بعلامة اقتباس غير مغلقة.");
    row.push(cell.trim());
    if (row.some((value) => value !== "")) rows.push(row);
    if (rows.length > MAX_ROWS + 1) throw new Error(`تجاوز الملف الحد الأقصى (${MAX_ROWS} شمعة).`);
    return rows;
  }

  function normalizeHeader(value) {
    return value.replace(/^\uFEFF/, "").trim().toLowerCase().replace(/[\s_\-()[\].]/g, "");
  }

  function findHeader(headers, names) {
    return headers.findIndex((header) => names.includes(header));
  }

  function parseNumber(value, delimiter) {
    let normalized = value.trim().replace(/[\u00a0\u202f\s']/g, "");
    if (!normalized) return null;
    if (delimiter !== "," && normalized.includes(",") && !normalized.includes(".")) {
      normalized = normalized.replace(",", ".");
    } else {
      normalized = normalized.replace(/,/g, "");
    }
    const number = Number(normalized);
    return Number.isFinite(number) ? number : NaN;
  }

  function parseTimestamp(dateValue, timeValue, timezoneOffsetMinutes) {
    const combined = timeValue ? `${dateValue.trim()} ${timeValue.trim()}` : dateValue.trim();
    const zoneMatch = combined.match(/(Z|UTC|GMT|[+-]\d{2}:?\d{2})$/i);
    const timestampText = zoneMatch ? combined.slice(0, -zoneMatch[0].length).trim() : combined;

    const match = timestampText.match(
      /^(?:(\d{4})[./-](\d{1,2})[./-](\d{1,2})|(\d{1,2})[./-](\d{1,2})[./-](\d{4}))[ T]+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/
    );
    if (!match) return NaN;
    const year = Number(match[1] || match[6]);
    const month = Number(match[2] || match[5]);
    const day = Number(match[3] || match[4]);
    const hour = Number(match[7]);
    const minute = Number(match[8]);
    const second = Number(match[9] || 0);
    const millisecond = Number((match[10] || "").padEnd(3, "0"));
    if (month < 1 || month > 12 || day < 1 || day > 31 ||
        hour > 23 || minute > 59 || second > 59) return NaN;
    const utc = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millisecond));
    if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) {
      return NaN;
    }
    let offsetMinutes = timezoneOffsetMinutes;
    if (zoneMatch) {
      const zone = zoneMatch[0].toUpperCase();
      if (zone === "Z" || zone === "UTC" || zone === "GMT") {
        offsetMinutes = 0;
      } else {
        const parts = zone.match(/^([+-])(\d{2}):?(\d{2})$/);
        const hours = Number(parts[2]);
        const minutes = Number(parts[3]);
        if (hours > 14 || minutes > 59 || hours === 14 && minutes !== 0) return NaN;
        offsetMinutes = (parts[1] === "+" ? 1 : -1) * (hours * 60 + minutes);
      }
    }
    return utc.getTime() - offsetMinutes * 60 * 1000;
  }

  function hasExplicitTimezone(dateValue, timeValue) {
    return /(Z|UTC|GMT|[+-]\d{2}:?\d{2})$/i.test(timeValue ? timeValue.trim() : dateValue.trim());
  }

  function parseCsvText(text, options = {}) {
    if (typeof text !== "string" || text.trim() === "") throw new Error("ملف CSV فارغ.");
    const timezoneOffsetMinutes = Number(options.timezoneOffsetMinutes);
    const intervalMinutes = Number(options.expectedIntervalMinutes);
    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    if (!Number.isInteger(timezoneOffsetMinutes) || timezoneOffsetMinutes < -840 || timezoneOffsetMinutes > 840) {
      throw new Error("أدخل فرقًا زمنيًا صحيحًا بين −840 و+840 دقيقة.");
    }
    if (!Number.isFinite(intervalMinutes) || intervalMinutes <= 0 || intervalMinutes > 10080) {
      throw new Error("اختر إطار الشمعة بالدقائق قبل التحقق.");
    }

    const cleanText = text.replace(/^\uFEFF/, "");
    const firstLine = cleanText.split(/\r?\n/).find((line) => line.trim() !== "") || "";
    const delimiter = detectDelimiter(firstLine);
    const rows = readRows(cleanText, delimiter);
    if (rows.length < 2) throw new Error("يجب أن يحتوي CSV على ترويسة وصف بيانات واحد على الأقل.");
    const headers = rows[0].map(normalizeHeader);
    const timestampColumn = findHeader(headers, ["datetime", "timestamp", "datetimeutc", "timestamputc", "dateandtime"]);
    const dateColumn = findHeader(headers, ["date", "dateutc", "gmtdate"]);
    let timeColumn = findHeader(headers, ["time", "timeutc", "gmttime"]);
    const openColumn = findHeader(headers, ["open", "openprice"]);
    const highColumn = findHeader(headers, ["high", "highprice"]);
    const lowColumn = findHeader(headers, ["low", "lowprice"]);
    const closeColumn = findHeader(headers, ["close", "closeprice"]);
    const spreadColumn = headers.findIndex((header) => header.includes("spread"));
    const commissionColumn = headers.findIndex((header) => header.includes("commission"));

    const hasCombinedTimestamp = timestampColumn >= 0;
    if (!hasCombinedTimestamp && dateColumn < 0 && timeColumn < 0) {
      throw new Error("لم أجد عمود Timestamp/DateTime أو عمودي Date وTime.");
    }
    if ([openColumn, highColumn, lowColumn, closeColumn].some((column) => column < 0)) {
      throw new Error("يلزم وجود أعمدة Open وHigh وLow وClose.");
    }
    if (dateColumn >= 0 && timeColumn === dateColumn) timeColumn = -1;
    if (!hasCombinedTimestamp && dateColumn >= 0 && timeColumn < 0) {
      throw new Error("وُجد Date دون عمود Time؛ يلزم تاريخ ووقت لكل شمعة.");
    }

    const errors = [];
    const warnings = [];
    const candles = [];
    let outOfOrderRows = 0;
    let previousTimestamp = -Infinity;
    let missingSpreadValues = 0;
    let missingCommissionValues = 0;
    let naiveTimestampRows = 0;
    const timeIsCombined = hasCombinedTimestamp || dateColumn < 0;
    const timeIndex = hasCombinedTimestamp ? timestampColumn : timeIsCombined ? timeColumn : dateColumn;

    for (let rowIndex = 1; rowIndex < rows.length; rowIndex += 1) {
      const row = rows[rowIndex];
      const rowNumber = rowIndex + 1;
      const get = (column) => column < 0 ? "" : (row[column] || "");
      const dateValue = get(timeIndex);
      const timeValue = timeIsCombined ? "" : get(timeColumn);
      if (!hasExplicitTimezone(dateValue, timeValue)) naiveTimestampRows += 1;
      const timestamp = parseTimestamp(dateValue, timeValue, timezoneOffsetMinutes);
      if (!Number.isFinite(timestamp)) {
        errors.push(`السطر ${rowNumber}: تاريخ/وقت غير مفهوم.`);
        if (errors.length >= MAX_ERRORS_SHOWN) break;
        continue;
      }
      const open = parseNumber(get(openColumn), delimiter);
      const high = parseNumber(get(highColumn), delimiter);
      const low = parseNumber(get(lowColumn), delimiter);
      const close = parseNumber(get(closeColumn), delimiter);
      if (![open, high, low, close].every((value) => Number.isFinite(value) && value > 0)) {
        errors.push(`السطر ${rowNumber}: OHLC يجب أن تكون أرقامًا موجبة وصالحة.`);
        if (errors.length >= MAX_ERRORS_SHOWN) break;
        continue;
      }
      if (high < Math.max(open, low, close) || low > Math.min(open, high, close)) {
        errors.push(`السطر ${rowNumber}: ترتيب OHLC مستحيل (High/Low لا يحتويان Open وClose).`);
        if (errors.length >= MAX_ERRORS_SHOWN) break;
        continue;
      }
      let spread = null;
      if (spreadColumn >= 0) {
        spread = parseNumber(get(spreadColumn), delimiter);
        if (spread === null) {
          missingSpreadValues += 1;
        } else if (!Number.isFinite(spread) || spread < 0) {
          errors.push(`السطر ${rowNumber}: قيمة Spread يجب أن تكون رقمًا غير سالب.`);
          if (errors.length >= MAX_ERRORS_SHOWN) break;
          continue;
        }
      }
      let commission = null;
      if (commissionColumn >= 0) {
        commission = parseNumber(get(commissionColumn), delimiter);
        if (commission === null) {
          missingCommissionValues += 1;
        } else if (!Number.isFinite(commission) || commission < 0) {
          errors.push(`السطر ${rowNumber}: قيمة Commission يجب أن تكون رقمًا غير سالب.`);
          if (errors.length >= MAX_ERRORS_SHOWN) break;
          continue;
        }
      }
      if (timestamp < previousTimestamp) outOfOrderRows += 1;
      previousTimestamp = timestamp;
      candles.push({ timestamp, open, high, low, close, spread, commission });
    }

    if (errors.length) {
      return {
        candles: [],
        errors,
        warnings,
        meta: {
          rowsRead: rows.length - 1,
          errorCount: errors.length,
          delimiter,
          hasSpread: spreadColumn >= 0,
          hasCommission: commissionColumn >= 0,
          naiveTimestampRows,
          gaps: []
        }
      };
    }
    if (candles.length > MAX_ROWS) throw new Error(`تجاوز الملف الحد الأقصى (${MAX_ROWS} شمعة).`);
    candles.sort((left, right) => left.timestamp - right.timestamp);
    for (let index = 1; index < candles.length; index += 1) {
      if (candles[index].timestamp === candles[index - 1].timestamp) {
        errors.push(`توقيت مكرر في الشمعة ${index + 1}; احذف التكرار قبل الاختبار.`);
        break;
      }
    }
    const intervalMs = intervalMinutes * 60 * 1000;
    const gaps = [];
    for (let index = 1; index < candles.length; index += 1) {
      const delta = candles[index].timestamp - candles[index - 1].timestamp;
      if (delta > intervalMs + 1000) {
        gaps.push({
          after: candles[index - 1].timestamp,
          before: candles[index].timestamp,
          missingBars: Math.max(0, Math.round(delta / intervalMs) - 1)
        });
      } else if (delta < intervalMs - 1000) {
        errors.push(`فاصل أقصر من الإطار المحدد قرب الشمعة ${index + 1}; افحص التكرار أو اختيار الإطار.`);
        break;
      }
    }
    const first = candles[0];
    const last = candles[candles.length - 1];
    if (last.timestamp + intervalMs > nowMs) {
      errors.push("آخر شمعة قد تكون غير مكتملة؛ احذفها ثم أعد الاستيراد بعد إغلاقها.");
    }
    if (outOfOrderRows > 0) warnings.push(`تم ترتيب ${outOfOrderRows} صفًا زمنيًا تصاعديًا؛ لم تُعدّل قيم OHLC.`);
    if (spreadColumn >= 0 && missingSpreadValues > 0) {
      errors.push(`عمود Spread به ${missingSpreadValues} قيمة مفقودة؛ لا يمكن تقدير التكلفة بأمان.`);
    }
    if (commissionColumn >= 0 && missingCommissionValues > 0) {
      warnings.push(`عمود Commission به ${missingCommissionValues} قيم مفقودة؛ لن يُستخدم تلقائيًا لعدم وضوح وحدته.`);
    }
    if (commissionColumn >= 0) {
      warnings.push("تم التحقق من عمود Commission لكن لم يُطبّق تلقائيًا؛ وحدته لكل عقد/لوت تختلف. أدخل نسبة العمولة لكل جهة.");
    }
    if (naiveTimestampRows > 0) {
      warnings.push(`طُبّق فرق المنطقة الزمنية الذي أدخلته (${timezoneOffsetMinutes} دقيقة عن UTC) على الطوابع بلا منطقة زمنية.`);
    }
    if (gaps.length > 0) {
      warnings.push(`اكتُشفت ${gaps.length} فجوة/فجوات زمنية (${gaps.reduce((sum, gap) => sum + gap.missingBars, 0)} شمعة متوقعة). لم تُنشأ شموع مفقودة.`);
    }
    return {
      candles: errors.length ? [] : candles,
      errors,
      warnings,
      gaps,
      meta: {
        rowsRead: rows.length - 1,
        candleCount: candles.length,
        outOfOrderRows,
        intervalMinutes,
        timezoneOffsetMinutes,
        hasSpread: spreadColumn >= 0,
        hasCommission: commissionColumn >= 0,
        naiveTimestampRows,
        spreadCoverage: candles.length ? (candles.filter((candle) => Number.isFinite(candle.spread)).length / candles.length) : 0,
        startUtc: first ? first.timestamp : null,
        endUtcExclusive: last ? last.timestamp + intervalMs : null,
        gaps
      }
    };
  }

  function calculateSignal(candles, index, intervalMs) {
    if (index < 20 || index >= candles.length) return { key: "wait", stop: null };
    for (let cursor = index - 19; cursor <= index; cursor += 1) {
      if (Math.abs(candles[cursor].timestamp - candles[cursor - 1].timestamp - intervalMs) > 1000) {
        return { key: "wait", stop: null };
      }
    }
    const closes = candles.slice(index - 20, index + 1).map((candle) => candle.close);
    const current = closes[closes.length - 1];
    const previous20 = closes.slice(0, 20);
    const sma9 = closes.slice(-9).reduce((sum, price) => sum + price, 0) / 9;
    const sma21 = closes.reduce((sum, price) => sum + price, 0) / 21;
    let gains = 0;
    let losses = 0;
    for (let changeIndex = closes.length - 14; changeIndex < closes.length; changeIndex += 1) {
      const change = closes[changeIndex] - closes[changeIndex - 1];
      if (change > 0) gains += change;
      if (change < 0) losses -= change;
    }
    const averageGain = gains / 14;
    const averageLoss = losses / 14;
    const rsi = averageLoss === 0 ? (averageGain === 0 ? 50 : 100) : 100 - 100 / (1 + averageGain / averageLoss);
    const recent = candles.slice(index - 13, index + 1);
    const low14 = Math.min(...recent.map((candle) => candle.low));
    const high14 = Math.max(...recent.map((candle) => candle.high));
    if (current > Math.max(...previous20) && sma9 > sma21 && rsi >= 50 && rsi < 70 && current > low14) {
      return { key: "bullish", stop: low14, rsi, sma9, sma21 };
    }
    if (current < Math.min(...previous20) && sma9 < sma21 && rsi >= 30 && rsi < 50 && current < high14) {
      return { key: "bearish", stop: high14, rsi, sma9, sma21 };
    }
    return { key: "wait", stop: null, rsi, sma9, sma21 };
  }

  function barExit(position, candle, signalKey, isLastBar) {
    const { direction, stop, target } = position;
    if (direction === 1) {
      if (candle.open <= stop) return { reason: "stop_gap", price: candle.open };
      if (candle.low <= stop) return { reason: "stop", price: stop };
      if (candle.high >= target) return { reason: "target_2r", price: target };
    } else {
      if (candle.open >= stop) return { reason: "stop_gap", price: candle.open };
      if (candle.high >= stop) return { reason: "stop", price: stop };
      if (candle.low <= target) return { reason: "target_2r", price: target };
    }
    if (signalKey !== position.signal) return { reason: "signal_ceased", price: candle.close };
    if (isLastBar) return { reason: "test_period_end", price: candle.close };
    return null;
  }

  function updateTrailingStop(position, candle) {
    const next = { ...position };
    if (position.direction === 1) {
      next.best = Math.max(position.best, candle.high);
      if (next.best >= position.entryPrice + position.risk) {
        next.trailingActive = true;
        next.stop = Math.max(position.entryPrice, next.best - position.risk);
      }
    } else {
      next.best = Math.min(position.best, candle.low);
      if (next.best <= position.entryPrice - position.risk) {
        next.trailingActive = true;
        next.stop = Math.min(position.entryPrice, next.best + position.risk);
      }
    }
    return next;
  }

  function adjustedFill(price, candle, direction, isEntry, options) {
    const side = isEntry ? direction : -direction;
    const slip = Number(options.slippagePercentPerSide) / 100;
    const spread = Number.isFinite(candle.spread)
      ? candle.spread * (options.spreadUnit === "points" ? options.pointSize : 1)
      : 0;
    return price * (1 + side * slip) + side * spread / 2;
  }

  function closeTrade(position, exit, candle, exitIndex, options) {
    const entryFill = adjustedFill(position.entryRaw, position.entryCandle, position.direction, true, options);
    const exitFill = adjustedFill(exit.price, candle, position.direction, false, options);
    const grossPnl = position.direction * (exitFill - entryFill);
    const commissionPercent = Number(options.commissionPercentPerSide) / 100;
    const commission = (Math.abs(entryFill) + Math.abs(exitFill)) * commissionPercent;
    const netPnl = grossPnl - commission;
    const executionCost = Math.abs(entryFill - position.entryRaw) +
      Math.abs(exitFill - exit.price) + commission;
    return {
      entryAt: position.entryCandle.timestamp,
      exitAt: candle.timestamp,
      direction: position.signal,
      entryPrice: position.entryRaw,
      exitPrice: exit.price,
      reason: exit.reason,
      grossPnl,
      costs: executionCost,
      netPnl,
      entryIndex: position.entryIndex,
      exitIndex
    };
  }

  function summarizeTrades(trades, candles, startIndex, endIndex, skippedEntries, intervalMs) {
    let netPnl = 0;
    let peak = 0;
    let maxDrawdown = 0;
    let wins = 0;
    for (const trade of trades) {
      netPnl += trade.netPnl;
      if (trade.netPnl > 0) wins += 1;
      peak = Math.max(peak, netPnl);
      maxDrawdown = Math.max(maxDrawdown, peak - netPnl);
    }
    const count = trades.length;
    const days = Math.max(0, (candles[endIndex].timestamp + intervalMs - candles[startIndex].timestamp) / 86400000);
    return {
      tradeCount: count,
      wins,
      losses: count - wins,
      winRatePercent: count ? wins / count * 100 : null,
      winRateInterval95: wilsonInterval(wins, count),
      netPnlUsdPerOunce: netPnl,
      expectancyUsdPerOunce: count ? netPnl / count : null,
      maxRealizedDrawdownUsdPerOunce: maxDrawdown,
      totalExecutionCostUsdPerOunce: trades.reduce((sum, trade) => sum + trade.costs, 0),
      skippedInvalidEntries: skippedEntries,
      periodStartUtc: candles[startIndex].timestamp,
      periodEndExclusiveUtc: candles[endIndex].timestamp + intervalMs,
      periodDays: days,
      trades
    };
  }

  function wilsonInterval(successes, trials) {
    if (!trials) return null;
    const z = 1.96;
    const proportion = successes / trials;
    const denominator = 1 + z * z / trials;
    const center = (proportion + z * z / (2 * trials)) / denominator;
    const margin = z * Math.sqrt((proportion * (1 - proportion) / trials) + (z * z / (4 * trials * trials))) / denominator;
    return [Math.max(0, center - margin) * 100, Math.min(1, center + margin) * 100];
  }

  function simulate(candles, signals, startIndex, endIndex, exitRule, options) {
    const trades = [];
    let skippedInvalidEntries = 0;
    let position = null;
    let lastSignal = startIndex > 0 ? signals[startIndex - 1].key : "wait";
    for (let index = startIndex; index <= endIndex; index += 1) {
      const candle = candles[index];
      const signal = signals[index];
      if (position) {
        const exit = barExit(position, candle, signal.key, index === endIndex);
        if (exit) {
          trades.push(closeTrade(position, exit, candle, index, options));
          position = null;
          lastSignal = signal.key;
          continue;
        }
        if (exitRule === "trailing") position = updateTrailingStop(position, candle);
        lastSignal = signal.key;
        continue;
      }
      if ((signal.key === "bullish" || signal.key === "bearish") && signal.key !== lastSignal && index + 1 <= endIndex) {
        const entryIndex = index + 1;
        const entryCandle = candles[entryIndex];
        const direction = signal.key === "bullish" ? 1 : -1;
        const entry = entryCandle.open;
        const risk = direction * (entry - signal.stop);
        if (Number.isFinite(risk) && risk > 0) {
          position = {
            signal: signal.key,
            direction,
            entryIndex,
            entryCandle,
            entryRaw: entry,
            entryPrice: entry,
            risk,
            stop: signal.stop,
            target: entry + direction * risk * 2,
            best: entry,
            trailingActive: false
          };
        } else {
          skippedInvalidEntries += 1;
        }
      }
      lastSignal = signal.key;
    }
    return summarizeTrades(
      trades,
      candles,
      startIndex,
      endIndex,
      skippedInvalidEntries,
      Number(options.expectedIntervalMinutes) * 60 * 1000
    );
  }

  function runHoldoutBacktest(candles, options = {}) {
    if (!Array.isArray(candles) || candles.length < 70) {
      return { error: "يلزم 70 شمعة على الأقل لتهيئة المؤشرات واختبار خارج العينة." };
    }
    const commissionPercentPerSide = Number(options.commissionPercentPerSide);
    const slippagePercentPerSide = Number(options.slippagePercentPerSide);
    const pointSize = Number(options.pointSize);
    if (![commissionPercentPerSide, slippagePercentPerSide].every(Number.isFinite) ||
        commissionPercentPerSide < 0 || slippagePercentPerSide < 0) {
      return { error: "العمولة والانزلاق يجب أن يكونا رقمين غير سالبين." };
    }
    const expectedIntervalMinutes = Number(options.expectedIntervalMinutes);
    if (!Number.isFinite(expectedIntervalMinutes) || expectedIntervalMinutes <= 0) {
      return { error: "اختر إطار الشمعة قبل بدء الاختبار." };
    }
    if (options.hasSpread && options.spreadUnit === "points" && (!Number.isFinite(pointSize) || pointSize <= 0)) {
      return { error: "أدخل حجم النقطة الذي يستخدمه ملف الوسيط لتحويل Spread إلى سعر." };
    }
    if (options.spreadUnit !== "points" && options.spreadUnit !== "price") {
      return { error: "اختر وحدة عمود Spread أو استورد ملفًا من دونه." };
    }
    const intervalMs = expectedIntervalMinutes * 60 * 1000;
    for (let index = 0; index < candles.length; index += 1) {
      const candle = candles[index];
      if (!candle || !Number.isFinite(candle.timestamp) ||
          ![candle.open, candle.high, candle.low, candle.close].every((price) => Number.isFinite(price) && price > 0) ||
          candle.high < Math.max(candle.open, candle.low, candle.close) ||
          candle.low > Math.min(candle.open, candle.high, candle.close) ||
          index > 0 && candle.timestamp <= candles[index - 1].timestamp) {
        return { error: `بيانات OHLC أو التوقيت غير صالحة عند الشمعة ${index + 1}.` };
      }
    }
    const signals = candles.map((_, index) => calculateSignal(candles, index, intervalMs));
    const testStart = Math.ceil(candles.length * 7 / 10);
    const testBars = candles.length - testStart;
    const config = {
      ...options,
      commissionPercentPerSide,
      slippagePercentPerSide,
      expectedIntervalMinutes,
      pointSize
    };
    const baseline = simulate(candles, signals, testStart, candles.length - 1, "fixed2r", config);
    const trailing = simulate(candles, signals, testStart, candles.length - 1, "trailing", config);
    const windows = [];
    for (let windowIndex = 0; windowIndex < 3; windowIndex += 1) {
      const start = testStart + Math.floor(testBars * windowIndex / 3);
      const end = testStart + Math.floor(testBars * (windowIndex + 1) / 3) - 1;
      if (end < start) continue;
      windows.push({
        index: windowIndex + 1,
        startUtc: candles[start].timestamp,
        endUtcExclusive: candles[end].timestamp + intervalMs,
        baseline: simulate(candles, signals, start, end, "fixed2r", config),
        trailing: simulate(candles, signals, start, end, "trailing", config)
      });
    }
    const testDays = Math.max(0, (candles[candles.length - 1].timestamp + intervalMs - candles[testStart].timestamp) / 86400000);
    const everyWindowHasTrades = windows.length === 3 &&
      windows.every((window) => window.baseline.tradeCount >= REQUIRED_TRADES_PER_WINDOW &&
        window.trailing.tradeCount >= REQUIRED_TRADES_PER_WINDOW);
    const sufficientEvidence = testDays >= REQUIRED_TEST_DAYS &&
      baseline.tradeCount >= REQUIRED_TEST_TRADES &&
      trailing.tradeCount >= REQUIRED_TEST_TRADES &&
      everyWindowHasTrades;
    return {
      error: null,
      protocol: {
        trainFractionForWarmup: 0.7,
        testFraction: TEST_FRACTION,
        indicatorParameters: "Fixed: prior-20-close breakout, SMA9/21, simple RSI14; no parameter tuning",
        entry: "Fresh bullish or bearish condition at completed candle close; enter next candle open",
        stop: "Prior 14 completed candle lows for long, highs for short, including the signal candle",
        fixedExit: "Initial stop, fixed 2R target, or signal cessation at close",
        trailingExit: "Same entry and fixed 2R target; after +1R, breakeven then 1R from best completed OHLC; changed stop applies next bar",
        sameBarPrecedence: "Stop first if stop and target are both touched in one candle; stop gaps fill at open",
        positionUnit: "1 troy ounce, sequential trades; no account return or leverage",
        costs: {
          commissionPercentPerSide,
          slippagePercentPerSide,
          spreadUnit: options.hasSpread ? options.spreadUnit : "no spread column",
          pointSize: options.hasSpread && options.spreadUnit === "points" ? pointSize : null,
          csvCommissionApplied: false
        },
        timeframeMinutes: expectedIntervalMinutes,
        testStartIndex: testStart,
        testPeriodStartUtc: candles[testStart].timestamp,
        testPeriodEndExclusiveUtc: candles[candles.length - 1].timestamp + intervalMs,
        testBars,
        gapCount: options.gapCount || 0,
        missingBarCount: options.missingBarCount || 0,
        testDays,
        sufficientEvidence,
        adequacyMessage: sufficientEvidence
          ? "العينة استوفت حدود الحجم المعلنة لهذا التقرير فقط؛ لا تثبت موثوقية مستقبلية."
          : `الدليل غير كافٍ: يلزم ≥${REQUIRED_TEST_DAYS} يومًا في الاختبار و≥${REQUIRED_TEST_TRADES} صفقة إجمالًا و≥${REQUIRED_TRADES_PER_WINDOW} صفقة في كل نافذة.`
      },
      baseline,
      trailing,
      windows
    };
  }

  function mountUi(api) {
    const elements = {
      file: document.getElementById("csvFileInput"),
      interval: document.getElementById("csvInterval"),
      timezone: document.getElementById("csvTimezone"),
      spreadUnit: document.getElementById("csvSpreadUnit"),
      pointSize: document.getElementById("csvPointSize"),
      commission: document.getElementById("csvCommissionPercent"),
      slippage: document.getElementById("csvSlippagePercent"),
      confirmXau: document.getElementById("csvConfirmXau"),
      confirmTimezone: document.getElementById("csvConfirmTimezone"),
      gapWrap: document.getElementById("csvGapConfirmWrap"),
      allowGaps: document.getElementById("csvAllowGaps"),
      run: document.getElementById("csvRunButton"),
      clear: document.getElementById("csvClearButton"),
      status: document.getElementById("csvStatus"),
      validation: document.getElementById("csvValidationSummary"),
      meta: document.getElementById("csvMeta"),
      warnings: document.getElementById("csvWarnings"),
      errors: document.getElementById("csvErrors"),
      results: document.getElementById("csvResults"),
      protocol: document.getElementById("csvProtocol"),
      adequacy: document.getElementById("csvAdequacy"),
      baseline: document.getElementById("csvBaselineMetrics"),
      trailing: document.getElementById("csvTrailingMetrics"),
      windows: document.getElementById("csvWindows"),
      strategyValidity: document.getElementById("strategyValidityStatus")
    };
    if (Object.values(elements).some((element) => !element)) return;

    const state = { text: "", parsed: null, validation: null };
    const MAX_FILE_BYTES = 20 * 1024 * 1024;
    const formatNumber = (value, digits = 2) => Number.isFinite(value)
      ? new Intl.NumberFormat("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value)
      : "—";
    const formatDate = (timestamp) => Number.isFinite(timestamp)
      ? new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(new Date(timestamp)) + " UTC"
      : "—";

    function replaceList(list, values) {
      list.replaceChildren();
      for (const value of values) {
        const item = document.createElement("li");
        item.textContent = value;
        list.append(item);
      }
    }

    function renderMetrics(container, result) {
      const interval = result.winRateInterval95;
      const winRate = result.winRatePercent === null
        ? "لا صفقات مكتملة"
        : `${formatNumber(result.winRatePercent)}% · Wilson 95% ${formatNumber(interval[0])}–${formatNumber(interval[1])}%`;
      const metrics = [
        ["الصفقات المكتملة", String(result.tradeCount)],
        ["الصفقات الرابحة", `${result.wins} (${winRate})`],
        ["صافي P&L · أونصة متتابعة", `${formatNumber(result.netPnlUsdPerOunce)} USD`],
        ["التوقع لكل صفقة", `${formatNumber(result.expectancyUsdPerOunce)} USD`],
        ["أقصى تراجع محقق", `${formatNumber(result.maxRealizedDrawdownUsdPerOunce)} USD`],
        ["تكاليف التنفيذ المقدّرة", `${formatNumber(result.totalExecutionCostUsdPerOunce)} USD`]
      ];
      container.replaceChildren();
      for (const [label, value] of metrics) {
        const term = document.createElement("dt");
        const description = document.createElement("dd");
        term.textContent = label;
        description.textContent = value;
        container.append(term, description);
      }
    }

    function renderWindows(windows) {
      elements.windows.replaceChildren();
      const heading = document.createElement("h4");
      heading.textContent = "تفصيل النوافذ الزمنية الثلاث داخل الاختبار المحجوز";
      elements.windows.append(heading);
      for (const windowResult of windows) {
        const card = document.createElement("article");
        card.className = "csv-window";
        const title = document.createElement("h5");
        title.textContent = `نافذة ${windowResult.index} · ${formatDate(windowResult.startUtc)} — ${formatDate(windowResult.endUtcExclusive)}`;
        card.append(title);
        for (const [label, result] of [["المرجع 2R", windowResult.baseline], ["التتبع بعد 1R", windowResult.trailing]]) {
          const line = document.createElement("p");
          const win = result.winRatePercent === null
            ? "لا صفقات"
            : `${formatNumber(result.winRatePercent)}% فوز (n=${result.tradeCount}, Wilson 95% ${formatNumber(result.winRateInterval95[0])}–${formatNumber(result.winRateInterval95[1])}%)`;
          line.textContent = `${label}: ${win} · صافي ${formatNumber(result.netPnlUsdPerOunce)} USD · توقع ${formatNumber(result.expectancyUsdPerOunce)} USD/صفقة · تراجع ${formatNumber(result.maxRealizedDrawdownUsdPerOunce)} USD.`;
          card.append(line);
        }
        elements.windows.append(card);
      }
    }

    function readOptions() {
      return {
        expectedIntervalMinutes: elements.interval.value,
        timezoneOffsetMinutes: elements.timezone.value
      };
    }

    function costOptions() {
      return {
        commissionPercentPerSide: Number(elements.commission.value),
        slippagePercentPerSide: Number(elements.slippage.value),
        expectedIntervalMinutes: Number(elements.interval.value),
        spreadUnit: elements.spreadUnit.value,
        pointSize: Number(elements.pointSize.value),
        hasSpread: Boolean(state.validation && state.validation.meta && state.validation.meta.hasSpread),
        gapCount: state.validation && state.validation.gaps ? state.validation.gaps.length : 0,
        missingBarCount: state.validation && state.validation.gaps
          ? state.validation.gaps.reduce((sum, gap) => sum + gap.missingBars, 0)
          : 0
      };
    }

    function costsAreValid() {
      const commission = Number(elements.commission.value);
      const slippage = Number(elements.slippage.value);
      const pointSize = Number(elements.pointSize.value);
      return elements.commission.value.trim() !== "" &&
        elements.slippage.value.trim() !== "" &&
        Number.isFinite(commission) && commission >= 0 &&
        Number.isFinite(slippage) && slippage >= 0 &&
        (!costOptions().hasSpread || elements.spreadUnit.value !== "points" || Number.isFinite(pointSize) && pointSize > 0);
    }

    function updateRunButton() {
      const noErrors = state.validation && state.validation.errors.length === 0;
      const noUnconfirmedGaps = !state.validation || !state.validation.gaps || !state.validation.gaps.length || elements.allowGaps.checked;
      const timezoneConfirmed = !state.validation || !state.validation.meta.naiveTimestampRows || elements.confirmTimezone.checked;
      elements.run.disabled = !(noErrors && state.parsed && elements.confirmXau.checked && timezoneConfirmed && noUnconfirmedGaps && costsAreValid());
      if (state.parsed && noErrors) {
        if (!elements.confirmXau.checked) elements.status.textContent = "أكد رمز XAUUSD ووحدة السعر قبل تشغيل الاختبار.";
        else if (!timezoneConfirmed) elements.status.textContent = "أكد منطقة وقت التصدير؛ التوقيت غير الصريح يعتمد على إدخالك.";
        else if (!noUnconfirmedGaps) elements.status.textContent = "أكد متابعة الاختبار مع الفجوات الظاهرة، أو أصلح ملف المصدر.";
        else if (!costsAreValid()) elements.status.textContent = "أدخل عمولة وانزلاقًا لكل جهة؛ اكتب 0 صراحةً إذا لم تضع تكلفة.";
      }
    }

    function validateCurrentFile() {
      clearResults();
      elements.gapWrap.hidden = true;
      elements.allowGaps.checked = false;
      elements.validation.hidden = !state.text;
      state.validation = null;
      state.parsed = null;
      if (!state.text) {
        elements.status.textContent = "لم تُحمّل بيانات. لا توجد نتائج XAUUSD من Exness/MT5 بعد.";
        updateRunButton();
        return;
      }
      if (!elements.interval.value) {
        elements.status.textContent = "اختر إطار الشمعة حتى يمكن كشف الفجوات والتحقق من الفاصل الزمني.";
        replaceList(elements.errors, []);
        replaceList(elements.warnings, []);
        elements.meta.textContent = "";
        updateRunButton();
        return;
      }
      try {
        state.validation = api.parseCsvText(state.text, readOptions());
        replaceList(elements.errors, state.validation.errors);
        replaceList(elements.warnings, state.validation.warnings);
        const meta = state.validation.meta;
        elements.meta.textContent = meta.candleCount
          ? `${meta.candleCount} شمعة OHLC · ${formatDate(meta.startUtc)} — ${formatDate(meta.endUtcExclusive)} · إطار ${meta.intervalMinutes} دقيقة · ${meta.outOfOrderRows} صفًا أعيد ترتيبه · ${meta.naiveTimestampRows} توقيتًا بلا منطقة زمنية · فجوات ${meta.gaps.length} · Spread ${meta.hasSpread ? `موجود (${formatNumber(meta.spreadCoverage * 100, 1)}% مكتمل)` : "غير موجود"} · Commission ${meta.hasCommission ? "موجود، بعد التحقق لا يُطبّق تلقائيًا" : "غير موجود"}.`
          : `${meta.rowsRead} صفوف مقروءة · أخطاء: ${meta.errorCount}.`;
        state.parsed = state.validation.errors.length === 0 ? state.validation.candles : null;
        if (state.validation.gaps.length) {
          elements.gapWrap.hidden = false;
          elements.status.textContent = "اكتملت قراءة الملف؛ راجع الفجوات، ولا يبدأ الاختبار حتى تؤكد المتابعة.";
        } else if (state.validation.errors.length) {
          elements.status.textContent = "الملف لم يجتز التحقق؛ لا يمكن تشغيل الاختبار على صفوف غير صالحة.";
        } else {
          elements.status.textContent = "الملف اجتاز فحوصات البنية؛ النتائج التاريخية لا تثبت صلاحية استراتيجية.";
        }
      } catch (error) {
        elements.meta.textContent = "";
        replaceList(elements.warnings, []);
        replaceList(elements.errors, [error instanceof Error ? error.message : "تعذر تحليل CSV."]);
        elements.status.textContent = "تعذر التحقق من الملف.";
      }
      updateRunButton();
    }

    function clearResults() {
      elements.results.hidden = true;
      elements.protocol.textContent = "";
      elements.adequacy.textContent = "";
      elements.baseline.replaceChildren();
      elements.trailing.replaceChildren();
      elements.windows.replaceChildren();
      elements.strategyValidity.textContent = "غير مثبتة؛ يلزم اختبار زمني على بيانات XAUUSD من وسيطك، وحتى الاختبار لا يضمن نتائج مستقبلية.";
    }

    async function readSelectedFile() {
      const file = elements.file.files[0];
      clearResults();
      elements.confirmXau.checked = false;
      elements.confirmTimezone.checked = false;
      state.text = "";
      state.parsed = null;
      state.validation = null;
      if (!file) {
        validateCurrentFile();
        elements.clear.disabled = true;
        return;
      }
      elements.clear.disabled = false;
      if (file.size > MAX_FILE_BYTES) {
        elements.validation.hidden = false;
        elements.meta.textContent = "";
        replaceList(elements.warnings, []);
        replaceList(elements.errors, ["حجم الملف يتجاوز 20 MiB؛ لم يُقرأ أو يُرفع."]);
        elements.status.textContent = "تعذر قبول الملف بسبب حد الحجم المحلي.";
        updateRunButton();
        return;
      }
      try {
        state.text = await file.text();
        validateCurrentFile();
      } catch (error) {
        elements.validation.hidden = false;
        elements.meta.textContent = "";
        replaceList(elements.warnings, []);
        replaceList(elements.errors, [error instanceof Error ? error.message : "تعذر قراءة الملف محليًا."]);
        elements.status.textContent = "تعذر قراءة الملف؛ لم يُرسل إلى أي خادم.";
        updateRunButton();
      }
    }

    function runTest() {
      clearResults();
      elements.status.textContent = "جارٍ حساب الاختبار المحلي…";
      elements.run.disabled = true;
      window.setTimeout(() => {
        const result = api.runHoldoutBacktest(state.parsed, costOptions());
        if (result.error) {
          elements.status.textContent = result.error;
          updateRunButton();
          return;
        }
        elements.protocol.textContent =
          `أول 70% من السجل لتهيئة المؤشرات فقط؛ آخر 30% اختبار زمني محجوز غير متداخل ومقسّم إلى 3 نوافذ. لم تُضبط المعلمات على فترة الاختبار. الفترة: ${formatDate(result.protocol.testPeriodStartUtc)} — ${formatDate(result.protocol.testPeriodEndExclusiveUtc)}؛ ${result.protocol.testBars} شمعة اختبار، ${formatNumber(result.protocol.testDays, 1)} يومًا، إطار ${result.protocol.timeframeMinutes} دقيقة. التكاليف المفترضة لكل جهة: عمولة ${formatNumber(result.protocol.costs.commissionPercentPerSide, 4)}% وانزلاق ${formatNumber(result.protocol.costs.slippagePercentPerSide, 4)}%${result.protocol.costs.spreadUnit === "no spread column" ? "؛ لا يوجد Spread في الملف" : `؛ Spread مأخوذ من CSV بوحدة ${result.protocol.costs.spreadUnit}${result.protocol.costs.spreadUnit === "points" ? ` وحجم نقطة ${formatNumber(result.protocol.costs.pointSize, 6)}` : ""}`}. Commission CSV مفحوص لكنه غير مطبّق تلقائيًا. ${result.protocol.gapCount} فجوة و${result.protocol.missingBarCount} شمعة متوقعة مفقودة؛ لم تُنشأ شموع، ولم تُحتسب إشارات جديدة حتى تتوفر 20 شمعة متصلة بعد الفجوة. الدخول على افتتاح الشمعة التالية؛ مقارنة القاعدتين تستخدم الإشارات والدخول والتكاليف نفسها. تنفيذ مُطبّع إلى أونصة تروي واحدة متتابعة، بلا عائد حساب أو رافعة.`;
        elements.adequacy.textContent = result.protocol.adequacyMessage;
        elements.adequacy.className = `csv-adequacy ${result.protocol.sufficientEvidence ? "sample-limited" : "insufficient"}`;
        renderMetrics(elements.baseline, result.baseline);
        renderMetrics(elements.trailing, result.trailing);
        renderWindows(result.windows);
        elements.results.hidden = false;
        elements.strategyValidity.textContent = result.protocol.sufficientEvidence
          ? "اختبار الملف الحالي استوفى حدود حجم العينة المعروضة؛ هذا لا يثبت صلاحية الاستراتيجية مستقبلًا."
          : "اختبار الملف الحالي لا يحقق حدود حجم العينة المعلنة؛ صلاحية الاستراتيجية غير مثبتة.";
        elements.status.textContent = "اكتمل الحساب المحلي؛ لا تُعد هذه النتيجة توقعًا أو إثباتًا للموثوقية.";
        updateRunButton();
      }, 20);
    }

    elements.file.addEventListener("change", readSelectedFile);
    for (const input of [elements.interval, elements.spreadUnit]) {
      input.addEventListener("change", validateCurrentFile);
    }
    for (const input of [elements.pointSize, elements.commission, elements.slippage, elements.confirmXau]) {
      input.addEventListener("input", updateRunButton);
      input.addEventListener("change", updateRunButton);
    }
    elements.confirmTimezone.addEventListener("change", updateRunButton);
    elements.timezone.addEventListener("change", () => {
      elements.confirmTimezone.checked = false;
      validateCurrentFile();
    });
    elements.allowGaps.addEventListener("change", updateRunButton);
    elements.clear.addEventListener("click", () => {
      elements.file.value = "";
      elements.confirmXau.checked = false;
      state.text = "";
      state.parsed = null;
      state.validation = null;
      clearResults();
      validateCurrentFile();
      elements.clear.disabled = true;
    });
    elements.run.addEventListener("click", runTest);
    elements.clear.disabled = true;
    updateRunButton();
  }

  const api = {
    parseCsvText,
    calculateSignal,
    barExit,
    updateTrailingStop,
    wilsonInterval,
    runHoldoutBacktest
  };
  root.XauCsvBacktest = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (typeof document !== "undefined") mountUi(api);
})(typeof window !== "undefined" ? window : globalThis);
