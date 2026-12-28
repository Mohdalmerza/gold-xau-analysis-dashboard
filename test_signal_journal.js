"use strict";

const assert = require("node:assert/strict");
const {
  createState,
  processObservation,
  requestNotificationPermission,
  restoreState
} = require("./signal-journal.js");

function observation(at, price, source = "live") {
  return { source, timestamp: at, capturedAt: at, price };
}

function analysis(key, scenario) {
  return {
    key,
    ready: true,
    reason: `rule-${key}`,
    sma9: 101,
    sma21: 100,
    rsi14: 55,
    sampleCount: 21,
    scenario
  };
}

function levels(entry, stop, target1, target2) {
  return { entry, stop, target1, target2 };
}

function transition(state, sample, signal, now = sample.capturedAt, options) {
  return processObservation(state, sample, signal, now, options);
}

function testEntryDuplicateSuppressionAndSignalEpisode() {
  const first = observation(10_000, 100);
  const entered = transition(createState(), first, analysis("bullish", levels(100, 95, 105, 110)));
  assert.equal(entered.status, "entered");
  assert.equal(entered.event.type, "entry");
  assert.equal(entered.event.price, 100);
  assert.equal(entered.state.active.direction, "bullish");

  const duplicate = transition(entered.state, first, analysis("bullish", levels(100, 95, 105, 110)));
  assert.equal(duplicate.status, "duplicate");
  assert.equal(duplicate.state.events.length, 1);

  const targetSample = observation(20_000, 105);
  const exited = transition(
    entered.state,
    targetSample,
    analysis("bullish", levels(105, 100, 110, 115))
  );
  assert.equal(exited.event.reason, "target_1r");
  assert.equal(exited.state.active, null);

  const sameEpisode = transition(
    exited.state,
    observation(30_000, 106),
    analysis("bullish", levels(106, 101, 111, 116))
  );
  assert.equal(sameEpisode.event, null);
  assert.equal(sameEpisode.state.events.length, 2);

  const ceased = transition(
    sameEpisode.state,
    observation(40_000, 104),
    analysis("wait", null)
  );
  const reentered = transition(
    ceased.state,
    observation(50_000, 102),
    analysis("bullish", levels(102, 97, 107, 112))
  );
  assert.equal(reentered.status, "entered");
  assert.equal(reentered.state.events.length, 3);
}

function testInvalidationAndSignalCeaseExits() {
  const enteredShort = transition(
    createState(),
    observation(10_000, 100),
    analysis("bearish", levels(100, 105, 95, 90))
  );
  const stopped = transition(
    enteredShort.state,
    observation(20_000, 106),
    analysis("wait", null)
  );
  assert.equal(stopped.event.reason, "invalidation");
  assert.equal(stopped.event.price, 106);

  const enteredLong = transition(
    createState(),
    observation(30_000, 100),
    analysis("bullish", levels(100, 95, 105, 110))
  );
  const signalCeased = transition(
    enteredLong.state,
    observation(40_000, 101),
    analysis("wait", null)
  );
  assert.equal(signalCeased.event.reason, "signal_ceased");
}

function testStaleUnreadyAndNetworkFailurePauseWithoutEvents() {
  const state = createState();
  const stale = transition(
    state,
    observation(1_000, 100),
    analysis("bullish", levels(100, 95, 105, 110)),
    500_000
  );
  assert.equal(stale.status, "paused");
  assert.strictEqual(stale.state, state);

  const unready = transition(
    state,
    observation(10_000, 100),
    { key: "wait", ready: false },
    10_000
  );
  assert.equal(unready.status, "paused");
  assert.strictEqual(unready.state, state);

  const networkError = transition(
    state,
    observation(10_000, 100),
    analysis("bullish", levels(100, 95, 105, 110)),
    10_000,
    { allowProcessing: false }
  );
  assert.equal(networkError.status, "paused");
  assert.strictEqual(networkError.state, state);
  assert.equal(networkError.state.events.length, 0);
}

function testReloadPersistenceAndValidation() {
  const entered = transition(
    createState(),
    observation(10_000, 100, "manual"),
    analysis("bullish", levels(100, 95, 105, 110))
  );
  const restored = restoreState(JSON.parse(JSON.stringify(entered.state)));
  assert.equal(restored.active.entryPrice, 100);
  assert.equal(restored.events[0].source, "manual");
  assert.equal(restored.lastProcessedKey, entered.state.lastProcessedKey);
  assert.throws(() => restoreState({ events: [{ bad: true }] }), /invalid/);
}

async function testNotificationPermissionFallback() {
  let deniedCalls = 0;
  const denied = await requestNotificationPermission({
    permission: "denied",
    requestPermission() {
      deniedCalls += 1;
      return "granted";
    }
  });
  assert.equal(denied.status, "denied");
  assert.equal(deniedCalls, 0);
  assert.equal((await requestNotificationPermission(null)).status, "unsupported");

  let requested = 0;
  const granted = await requestNotificationPermission({
    permission: "default",
    async requestPermission() {
      requested += 1;
      return "granted";
    }
  });
  assert.equal(granted.status, "granted");
  assert.equal(requested, 1);
}

async function main() {
  testEntryDuplicateSuppressionAndSignalEpisode();
  testInvalidationAndSignalCeaseExits();
  testStaleUnreadyAndNetworkFailurePauseWithoutEvents();
  testReloadPersistenceAndValidation();
  await testNotificationPermissionFallback();
  console.log("5 signal journal test groups passed.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
