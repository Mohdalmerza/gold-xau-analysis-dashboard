import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import backtest_paxg as backtest


def rising_signal_bars():
    bars = []
    price = 100.0
    for index in range(21):
        if index:
            price += 0.2 if index % 2 == 0 else -0.15
        previous = bars[-1]["close"] if bars else price
        bars.append({
            "open_ms": index * backtest.INTERVAL_MS,
            "open": previous,
            "high": max(previous, price) + 0.02,
            "low": min(previous, price) - 0.02,
            "close": price,
            "volume": 1.0,
            "close_ms": (index + 1) * backtest.INTERVAL_MS - 1,
        })
    return bars


def append_bar(bars, open_price, high_price, low_price, close_price):
    index = len(bars)
    bars.append({
        "open_ms": index * backtest.INTERVAL_MS,
        "open": open_price,
        "high": high_price,
        "low": low_price,
        "close": close_price,
        "volume": 1.0,
        "close_ms": (index + 1) * backtest.INTERVAL_MS - 1,
    })


class BacktestSignalTests(unittest.TestCase):
    def test_bullish_rule_uses_close_breakout_sma_and_simple_rsi(self):
        bars = rising_signal_bars()
        self.assertTrue(backtest.bullish_signal(bars, 20))
        flat = [dict(bar, open=100.0, high=100.0, low=100.0, close=100.0) for bar in bars]
        self.assertFalse(backtest.bullish_signal(flat, 20))

    def test_stop_wins_when_stop_and_target_are_both_touched(self):
        bars = rising_signal_bars()
        signal_close = bars[20]["close"]
        stop = min(bar["low"] for bar in bars[6:20])
        target = signal_close + 2 * (signal_close - stop)
        append_bar(bars, signal_close, target + 0.1, stop - 0.1, signal_close)
        for rule in ("existing", "trail_after_1r"):
            result = backtest.simulate(bars, 20, 22, 0.0, 0.0, exit_rule=rule)
            self.assertEqual(result["trade_count"], 1)
            self.assertEqual(result["trades"][0]["exit_reason"], "stop_both_touched")

    def test_target_and_signal_cease_exits_use_their_selected_rules(self):
        bars = rising_signal_bars()
        signal_close = bars[20]["close"]
        stop = min(bar["low"] for bar in bars[6:20])
        target = signal_close + 2 * (signal_close - stop)
        append_bar(bars, signal_close, target + 0.1, signal_close + 0.01, target)
        target_result = backtest.simulate(bars, 20, 22, 0.0, 0.0)
        self.assertEqual(target_result["trades"][0]["exit_reason"], "target_2r")
        trailing_target_result = backtest.simulate(
            bars, 20, 22, 0.0, 0.0, exit_rule="trail_after_1r"
        )
        self.assertEqual(trailing_target_result["trades"][0]["exit_reason"], "target_2r")

        bars = rising_signal_bars()
        append_bar(bars, signal_close, signal_close + 0.02, signal_close - 0.12, signal_close - 0.1)
        cease_result = backtest.simulate(bars, 20, 22, 0.0, 0.0)
        self.assertEqual(cease_result["trades"][0]["exit_reason"], "signal_ceased")

    def test_trailing_stop_activation_and_movement_for_long_and_short(self):
        long_position = {
            "direction": "long",
            "entry_reference": 100.0,
            "risk_distance": 10.0,
            "best_favorable_price": 100.0,
            "stop": 90.0,
            "trailing_active": False,
        }
        self.assertEqual(backtest.update_trailing_stop(long_position, 109.99, 95.0), 90.0)
        self.assertFalse(long_position["trailing_active"])
        self.assertEqual(backtest.update_trailing_stop(long_position, 110.0, 101.0), 100.0)
        self.assertTrue(long_position["trailing_active"])
        self.assertEqual(backtest.update_trailing_stop(long_position, 115.0, 104.0), 105.0)

        short_position = {
            "direction": "short",
            "entry_reference": 100.0,
            "risk_distance": 10.0,
            "best_favorable_price": 100.0,
            "stop": 110.0,
            "trailing_active": False,
        }
        self.assertEqual(backtest.update_trailing_stop(short_position, 105.0, 90.01), 110.0)
        self.assertFalse(short_position["trailing_active"])
        self.assertEqual(backtest.update_trailing_stop(short_position, 99.0, 90.0), 100.0)
        self.assertTrue(short_position["trailing_active"])
        self.assertEqual(backtest.update_trailing_stop(short_position, 96.0, 85.0), 95.0)

    def test_trailing_stop_activates_after_completed_bar_and_applies_next_bar(self):
        bars = rising_signal_bars()
        entry = bars[20]["close"]
        stop = min(bar["low"] for bar in bars[6:20])
        risk = entry - stop
        append_bar(bars, entry, entry + risk, entry - 0.1 * risk, entry + 0.25 * risk)
        append_bar(
            bars,
            entry + 0.25 * risk,
            entry + 0.5 * risk,
            entry - 0.01 * risk,
            entry - 0.01 * risk,
        )
        result = backtest.simulate(bars, 20, 23, 0.0, 0.0, exit_rule="trail_after_1r")
        trade = result["trades"][0]
        self.assertEqual(result["trade_count"], 1)
        self.assertTrue(trade["trailing_active"])
        self.assertEqual(trade["exit_reason"], "breakeven_stop")
        self.assertAlmostEqual(trade["exit_reference"], entry)

    def test_exit_rule_does_not_duplicate_a_signal_episode(self):
        bars = rising_signal_bars()
        entry = bars[20]["close"]
        stop = min(bar["low"] for bar in bars[6:20])
        target = entry + 2 * (entry - stop)
        append_bar(bars, entry, target + 0.1, entry + 0.01, entry + 0.01)
        append_bar(bars, entry + 0.01, entry + 0.1, entry, entry + 0.02)
        for rule in ("existing", "trail_after_1r"):
            result = backtest.simulate(bars, 20, 23, 0.0, 0.0, exit_rule=rule)
            signal_episodes = sum(
                backtest.bullish_signal(bars, index) and not backtest.bullish_signal(bars, index - 1)
                for index in range(20, 23)
            )
            self.assertLessEqual(result["trade_count"], signal_episodes)

    def test_cost_scenarios_reduce_pnl_and_gap_entry_is_skipped(self):
        bars = rising_signal_bars()
        signal_close = bars[20]["close"]
        stop = min(bar["low"] for bar in bars[6:20])
        append_bar(bars, stop - 0.1, stop, stop - 0.2, stop - 0.1)
        skipped = backtest.simulate(bars, 20, 22, 0.001, 0.0005)
        self.assertEqual(skipped["trade_count"], 0)
        self.assertEqual(skipped["skipped_invalid_entries"], 1)

        bars = rising_signal_bars()
        append_bar(bars, signal_close, signal_close + 0.02, signal_close - 0.12, signal_close - 0.1)
        gross = backtest.simulate(bars, 20, 22, 0.0, 0.0)
        net = backtest.simulate(bars, 20, 22, 0.001, 0.0005)
        self.assertLess(net["net_pnl_usdt_per_one_paxg_per_trade"], gross["net_pnl_usdt_per_one_paxg_per_trade"])


if __name__ == "__main__":
    unittest.main()
