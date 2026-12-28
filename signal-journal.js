(function (root) {
  "use strict";

  const MAX_EVENTS = 200;
  const DIRECTIONS = ["bullish", "bearish"];

  function createState() {
    return { events: [], active: null, lastProcessedKey: null, lastSignalKey: null };
  }

  function observationKey(observation) {
    return `${observation.source}:${observation.timestamp}:${observation.capturedAt}`;
  }

  function isFreshObservation(observation, now, maxAgeMs) {
    return Boolean(observation) &&
      Number.isFinite(observation.price) &&
      observation.price > 0 &&
      Number.isFinite(observation.timestamp) &&
      Number.isFinite(observation.capturedAt) &&
      ["live", "manual"].includes(observation.source) &&
      now - observation.timestamp <= maxAgeMs &&
      observation.timestamp <= now + 30 * 1000 &&
      now - observation.capturedAt <= maxAgeMs &&
      observation.capturedAt <= now + 30 * 1000;
  }

  function isValidEvent(event) {
    return event &&
      typeof event.id === "string" &&
      ["entry", "exit"].includes(event.type) &&
      Number.isFinite(event.timestamp) &&
      Number.isFinite(event.price) &&
      event.price > 0 &&
      DIRECTIONS.includes(event.direction) &&
      typeof event.reason === "string";
  }

  function isValidActive(active) {
    return active &&
      typeof active.id === "string" &&
      DIRECTIONS.includes(active.direction) &&
      (active.exitRule === undefined || ["existing", "trailing_1r"].includes(active.exitRule)) &&
      Number.isFinite(active.entryAt) &&
      Number.isFinite(active.entryPrice) &&
      active.entryPrice > 0 &&
      Number.isFinite(active.stop) &&
      Number.isFinite(active.target1) &&
      Number.isFinite(active.target2) &&
      active.context &&
      typeof active.context === "object" &&
      (active.exitRule !== "trailing_1r" ||
        Number.isFinite(active.riskDistance) && active.riskDistance > 0 &&
        Number.isFinite(active.bestFavorablePrice) &&
        typeof active.trailingActive === "boolean" &&
        Number.isFinite(active.trailingStop));
  }

  function restoreState(value) {
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        !Array.isArray(value.events) ||
        (value.active !== null && !isValidActive(value.active)) ||
        (value.lastProcessedKey !== null && typeof value.lastProcessedKey !== "string") ||
        (value.lastSignalKey !== null && !["wait", ...DIRECTIONS].includes(value.lastSignalKey)) ||
        value.events.some((event) => !isValidEvent(event))) {
      throw new Error("Stored signal journal is invalid.");
    }
    return {
      events: value.events.slice(-MAX_EVENTS),
      active: value.active,
      lastProcessedKey: value.lastProcessedKey,
      lastSignalKey: value.lastSignalKey
    };
  }

  function baseline(state, observation, signalKey) {
    if (state.lastProcessedKey || !observation) return state;
    return {
      ...state,
      lastProcessedKey: observationKey(observation),
      lastSignalKey: ["wait", ...DIRECTIONS].includes(signalKey) ? signalKey : null
    };
  }

  function addEvent(state, event) {
    return { ...state, events: [...state.events, event].slice(-MAX_EVENTS) };
  }

  function processObservation(state, observation, analysis, now, options = {}) {
    if (options.allowProcessing === false ||
        !isFreshObservation(observation, now, options.maxAgeMs || 180 * 1000) ||
        !analysis || analysis.ready !== true) {
      return { state, event: null, status: "paused" };
    }

    const key = observationKey(observation);
    if (key === state.lastProcessedKey) return { state, event: null, status: "duplicate" };

    let next = { ...state, lastProcessedKey: key };
    const price = observation.price;
    let exitReason = null;
    if (next.active) {
      const active = next.active;
      const exitRule = active.exitRule === "trailing_1r" ? "trailing_1r" : "existing";
      const activeStop = exitRule === "trailing_1r" && Number.isFinite(active.trailingStop)
        ? active.trailingStop
        : active.stop;
      const activeTarget = exitRule === "trailing_1r" ? active.target2 : active.target1;
      if (active.direction === "bullish" && price <= activeStop ||
          active.direction === "bearish" && price >= activeStop) {
        if (exitRule === "trailing_1r" && active.trailingActive) {
          exitReason = active.direction === "bullish" && activeStop <= active.entryPrice ||
            active.direction === "bearish" && activeStop >= active.entryPrice
            ? "breakeven_stop"
            : "trailing_stop";
        } else {
          exitReason = "invalidation";
        }
      } else if (active.direction === "bullish" && price >= activeTarget ||
          active.direction === "bearish" && price <= activeTarget) {
        exitReason = exitRule === "trailing_1r" ? "target_2r" : "target_1r";
      } else if (analysis.key !== active.direction) {
        exitReason = "signal_ceased";
      }

      next = { ...next, lastSignalKey: analysis.key };
      if (!exitReason) {
        if (exitRule === "trailing_1r") {
          let bestFavorablePrice = active.bestFavorablePrice;
          let trailingActive = active.trailingActive;
          let trailingStop = active.trailingStop;
          if (active.direction === "bullish") {
            bestFavorablePrice = Math.max(bestFavorablePrice, price);
            if (bestFavorablePrice >= active.entryPrice + active.riskDistance) {
              trailingActive = true;
              trailingStop = Math.max(active.entryPrice, bestFavorablePrice - active.riskDistance);
            }
          } else {
            bestFavorablePrice = Math.min(bestFavorablePrice, price);
            if (bestFavorablePrice <= active.entryPrice - active.riskDistance) {
              trailingActive = true;
              trailingStop = Math.min(active.entryPrice, bestFavorablePrice + active.riskDistance);
            }
          }
          next = {
            ...next,
            active: { ...active, bestFavorablePrice, trailingActive, trailingStop }
          };
        }
        return { state: next, event: null, status: "tracking" };
      }

      const event = {
        id: `exit:${key}`,
        type: "exit",
        timestamp: now,
        marketTimestamp: observation.timestamp,
        source: observation.source,
        price,
        direction: active.direction,
        reason: exitReason,
        context: active.context
      };
      next = addEvent({ ...next, active: null }, event);
      return { state: next, event, status: "exited" };
    }

    next = { ...next, lastSignalKey: analysis.key };
    if (!DIRECTIONS.includes(analysis.key) || !analysis.scenario ||
        state.lastSignalKey === analysis.key) {
      return { state: next, event: null, status: "idle" };
    }

    const context = {
      signal: analysis.key,
      rule: analysis.reason,
      exitRule: options.exitRule === "trailing_1r" ? "trailing_1r" : "existing",
      sma9: analysis.sma9,
      sma21: analysis.sma21,
      rsi14: analysis.rsi14,
      sampleCount: analysis.sampleCount
    };
    const active = {
      id: `entry:${key}`,
      direction: analysis.key,
      entryAt: now,
      entryPrice: price,
      stop: analysis.scenario.stop,
      target1: analysis.scenario.target1,
      target2: analysis.scenario.target2,
      exitRule: options.exitRule === "trailing_1r" ? "trailing_1r" : "existing",
      riskDistance: analysis.scenario.riskDistance,
      bestFavorablePrice: price,
      trailingActive: false,
      trailingStop: analysis.scenario.stop,
      source: observation.source,
      context
    };
    const event = {
      id: active.id,
      type: "entry",
      timestamp: now,
      marketTimestamp: observation.timestamp,
      source: observation.source,
      price,
      direction: active.direction,
      reason: "signal_valid",
      context
    };
    next = addEvent({ ...next, active }, event);
    return { state: next, event, status: "entered" };
  }

  function permissionStatus(api) {
    if (!api) return "unsupported";
    if (["default", "granted", "denied"].includes(api.permission)) return api.permission;
    return "unsupported";
  }

  async function requestNotificationPermission(api) {
    const current = permissionStatus(api);
    if (current !== "default") return { status: current };
    if (typeof api.requestPermission !== "function") return { status: "unsupported" };
    try {
      const requested = await api.requestPermission();
      return {
        status: ["granted", "denied", "default"].includes(requested) ? requested : "unsupported"
      };
    } catch (error) {
      return { status: "error", error };
    }
  }

  const api = {
    MAX_EVENTS,
    createState,
    observationKey,
    isFreshObservation,
    restoreState,
    baseline,
    processObservation,
    permissionStatus,
    requestNotificationPermission
  };
  root.SignalJournal = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
