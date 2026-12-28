#!/usr/bin/env python3
"""Reproducible, public-data PAXGUSDT proxy test comparing two long-only exits."""

import argparse
import json
import math
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone


BASE_URL = "https://api.binance.com/api/v3/klines"
SYMBOL = "PAXGUSDT"
INTERVAL_MS = 60_000
LIMIT = 1000
WARMUP_BARS = 20
MAX_RETRIES = 4
USER_AGENT = "GoldDashboard-PAXG-educational-backtest/1.0"


def parse_end_utc(value):
    if not value:
        return datetime.now(timezone.utc)
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("--end-utc must include a timezone, preferably Z")
    return parsed.astimezone(timezone.utc)


def to_milliseconds(value):
    return int(value.timestamp() * 1000)


def fetch_page(start_ms, end_ms):
    query = urllib.parse.urlencode({
        "symbol": SYMBOL,
        "interval": "1m",
        "startTime": start_ms,
        "endTime": end_ms - 1,
        "limit": LIMIT,
    })
    request = urllib.request.Request(
        f"{BASE_URL}?{query}",
        headers={"Accept": "application/json", "User-Agent": USER_AGENT},
    )
    for attempt in range(MAX_RETRIES):
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                payload = json.loads(response.read().decode("utf-8"))
            if not isinstance(payload, list):
                raise RuntimeError(f"Binance returned a non-list kline payload: {payload!r}")
            return payload
        except urllib.error.HTTPError as error:
            if error.code not in (418, 429, 500, 502, 503, 504) or attempt + 1 == MAX_RETRIES:
                raise RuntimeError(f"Binance kline request failed: HTTP {error.code}") from error
            retry_after = error.headers.get("Retry-After")
            delay = float(retry_after) if retry_after else 1.5 * (attempt + 1)
            time.sleep(min(max(delay, 1.0), 15.0))
        except (TimeoutError, urllib.error.URLError) as error:
            if attempt + 1 == MAX_RETRIES:
                raise RuntimeError(f"Binance kline request failed: {error}") from error
            time.sleep(1.0 * (attempt + 1))
    raise RuntimeError("Binance kline request exhausted retries")


def validate_bar(row):
    if not isinstance(row, list) or len(row) < 7:
        raise RuntimeError("Malformed Binance kline row")
    try:
        open_ms = int(row[0])
        open_price, high_price, low_price, close_price = map(float, row[1:5])
        volume = float(row[5])
        close_ms = int(row[6])
    except (TypeError, ValueError) as error:
        raise RuntimeError("Non-numeric Binance OHLCV field") from error
    prices = (open_price, high_price, low_price, close_price, volume)
    if not all(math.isfinite(value) for value in prices):
        raise RuntimeError("Non-finite Binance OHLCV value")
    if min(open_price, high_price, low_price, close_price) <= 0 or volume < 0:
        raise RuntimeError("Non-positive price or negative Binance volume")
    if high_price < max(open_price, close_price) or low_price > min(open_price, close_price):
        raise RuntimeError("Inconsistent Binance OHLC values")
    if close_ms != open_ms + INTERVAL_MS - 1:
        raise RuntimeError("Unexpected candle duration")
    return {
        "open_ms": open_ms,
        "open": open_price,
        "high": high_price,
        "low": low_price,
        "close": close_price,
        "volume": volume,
        "close_ms": close_ms,
    }


def download_bars(start_ms, end_ms):
    by_open_time = {}
    cursor = start_ms
    pages = 0
    raw_rows = 0
    while cursor < end_ms:
        page = fetch_page(cursor, end_ms)
        pages += 1
        raw_rows += len(page)
        if not page:
            break
        for row in page:
            bar = validate_bar(row)
            if start_ms <= bar["open_ms"] < end_ms and bar["close_ms"] < end_ms:
                if bar["open_ms"] in by_open_time:
                    raise RuntimeError(f"Duplicate candle at {bar['open_ms']}")
                by_open_time[bar["open_ms"]] = bar
        last_open = int(page[-1][0])
        next_cursor = last_open + INTERVAL_MS
        if next_cursor <= cursor:
            raise RuntimeError("Binance pagination did not advance")
        cursor = next_cursor
        if len(page) < LIMIT:
            break
        time.sleep(0.22)

    expected_times = range(start_ms, end_ms, INTERVAL_MS)
    missing = [stamp for stamp in expected_times if stamp not in by_open_time]
    if missing:
        examples = [datetime.fromtimestamp(stamp / 1000, timezone.utc).isoformat() for stamp in missing[:8]]
        raise RuntimeError(
            f"Missing {len(missing)} one-minute candle(s) in the requested warmup/test window; "
            f"first UTC timestamps: {examples}"
        )
    bars = [by_open_time[stamp] for stamp in expected_times]
    if len(bars) != (end_ms - start_ms) // INTERVAL_MS:
        raise RuntimeError("Candle count does not match the requested minute grid")
    return bars, pages, raw_rows


def bullish_signal(bars, index):
    if index < 20:
        return False
    closes = [bar["close"] for bar in bars[index - 20:index + 1]]
    current = closes[-1]
    sma9 = sum(closes[-9:]) / 9
    sma21 = sum(closes) / 21
    changes = [closes[position] - closes[position - 1] for position in range(7, 21)]
    gains = sum(max(change, 0.0) for change in changes) / 14
    losses = sum(max(-change, 0.0) for change in changes) / 14
    if losses == 0:
        rsi14 = 50.0 if gains == 0 else 100.0
    else:
        rsi14 = 100 - 100 / (1 + gains / losses)
    prior20 = closes[:-1]
    return current > max(prior20) and sma9 > sma21 and 50 <= rsi14 < 70


def timestamp_text(timestamp_ms):
    return datetime.fromtimestamp(timestamp_ms / 1000, timezone.utc).isoformat().replace("+00:00", "Z")


def update_trailing_stop(position, bar_high, bar_low):
    """Update a completed-bar trailing stop; callers use it for the next bar."""
    entry = position["entry_reference"]
    risk = position["risk_distance"]
    if position["direction"] == "long":
        position["best_favorable_price"] = max(position["best_favorable_price"], bar_high)
        if position["best_favorable_price"] >= entry + risk:
            position["trailing_active"] = True
            position["stop"] = max(
                position["stop"],
                entry,
                position["best_favorable_price"] - risk,
            )
    elif position["direction"] == "short":
        position["best_favorable_price"] = min(position["best_favorable_price"], bar_low)
        if position["best_favorable_price"] <= entry - risk:
            position["trailing_active"] = True
            position["stop"] = min(
                position["stop"],
                entry,
                position["best_favorable_price"] + risk,
            )
    else:
        raise ValueError(f"Unknown position direction: {position['direction']}")
    return position["stop"]


def stop_exit_reason(position, exit_rule, gap=False):
    if exit_rule == "existing":
        return "stop_gap" if gap else "stop"
    if not position["trailing_active"]:
        reason = "initial_stop"
    elif position["direction"] == "long" and position["stop"] <= position["entry_reference"]:
        reason = "breakeven_stop"
    elif position["direction"] == "short" and position["stop"] >= position["entry_reference"]:
        reason = "breakeven_stop"
    else:
        reason = "trailing_stop"
    return f"{reason}_gap" if gap else reason


def simulate(bars, start_index, end_index, fee_per_side, slippage_per_side, exit_rule="existing"):
    if exit_rule not in ("existing", "trail_after_1r"):
        raise ValueError(f"Unknown exit rule: {exit_rule}")
    trade_refs = []
    skipped_entries = 0
    unfilled_signals = 0
    realized_net = 0.0
    max_drawdown = 0.0
    peak_pnl = 0.0
    position = None
    pending = None
    prior_signal = bullish_signal(bars, start_index - 1)

    def close_position(exit_reference, exit_index, reason):
        nonlocal position, realized_net
        entry_fill = position["entry_reference"] * (1 + slippage_per_side)
        exit_fill = exit_reference * (1 - slippage_per_side)
        entry_fee = entry_fill * fee_per_side
        exit_fee = exit_fill * fee_per_side
        net_pnl = (exit_fill - exit_fee) - (entry_fill + entry_fee)
        trade_refs.append({
            "signal_time_utc": timestamp_text(position["signal_ms"]),
            "entry_time_utc": timestamp_text(bars[position["entry_index"]]["open_ms"]),
            "exit_bar_close_utc": timestamp_text(bars[exit_index]["close_ms"]),
            "entry_reference": position["entry_reference"],
            "entry_fill": entry_fill,
            "initial_stop": position["initial_stop"],
            "stop": position["stop"],
            "target_2r": position["target"],
            "exit_reference": exit_reference,
            "exit_fill": exit_fill,
            "exit_reason": reason,
            "exit_rule": exit_rule,
            "trailing_active": position["trailing_active"],
            "best_favorable_price": position["best_favorable_price"],
            "gross_pnl_usdt_per_paxg": exit_reference - position["entry_reference"],
            "fees_usdt_per_paxg": entry_fee + exit_fee,
            "net_pnl_usdt_per_paxg": net_pnl,
            "net_return_percent_of_entry_notional": 100 * net_pnl / position["entry_reference"],
            "net_r_multiple": net_pnl / position["risk_distance"],
        })
        realized_net += net_pnl
        position = None

    for index in range(start_index, end_index):
        bar = bars[index]
        signal_now = bullish_signal(bars, index)

        if pending is not None:
            entry_reference = bar["open"]
            stop = pending["stop"]
            risk_distance = entry_reference - stop
            if risk_distance <= 0:
                skipped_entries += 1
            else:
                position = {
                    "signal_ms": pending["signal_ms"],
                    "entry_index": index,
                    "direction": "long",
                    "entry_reference": entry_reference,
                    "initial_stop": stop,
                    "stop": stop,
                    "risk_distance": risk_distance,
                    "target": entry_reference + 2 * risk_distance,
                    "best_favorable_price": entry_reference,
                    "trailing_active": False,
                }
            pending = None

        if position is not None:
            stop_hit = bar["low"] <= position["stop"]
            target_hit = bar["high"] >= position["target"]
            if bar["open"] <= position["stop"]:
                close_position(bar["open"], index, stop_exit_reason(position, exit_rule, gap=True))
            elif stop_hit and target_hit:
                close_position(position["stop"], index, "stop_both_touched")
            elif stop_hit:
                close_position(position["stop"], index, stop_exit_reason(position, exit_rule))
            elif target_hit:
                close_position(position["target"], index, "target_2r")
            elif not signal_now:
                close_position(bar["close"], index, "signal_ceased")
            elif exit_rule == "trail_after_1r":
                update_trailing_stop(position, bar["high"], bar["low"])

        if signal_now and not prior_signal and position is None and pending is None:
            if index + 1 < end_index:
                prior_lows = [bars[lookback]["low"] for lookback in range(index - 14, index)]
                pending = {"signal_ms": bar["close_ms"], "stop": min(prior_lows)}
            else:
                unfilled_signals += 1
        prior_signal = signal_now

        if position is not None:
            entry_fill = position["entry_reference"] * (1 + slippage_per_side)
            mark_exit = bar["close"] * (1 - slippage_per_side)
            entry_fee = entry_fill * fee_per_side
            exit_fee = mark_exit * fee_per_side
            floating_net = (mark_exit - exit_fee) - (entry_fill + entry_fee)
            equity_pnl = realized_net + floating_net
        else:
            equity_pnl = realized_net
        peak_pnl = max(peak_pnl, equity_pnl)
        max_drawdown = max(max_drawdown, peak_pnl - equity_pnl)

    if position is not None:
        last_index = end_index - 1
        close_position(bars[last_index]["close"], last_index, "test_window_end")
        equity_pnl = realized_net
        peak_pnl = max(peak_pnl, equity_pnl)
        max_drawdown = max(max_drawdown, peak_pnl - equity_pnl)

    trade_count = len(trade_refs)
    net_total = sum(trade["net_pnl_usdt_per_paxg"] for trade in trade_refs)
    winners = sum(trade["net_pnl_usdt_per_paxg"] > 0 for trade in trade_refs)
    entry_notional = sum(trade["entry_reference"] for trade in trade_refs)
    net_r_total = sum(trade["net_r_multiple"] for trade in trade_refs)
    return {
        "exit_rule": exit_rule,
        "fee_per_side_percent": fee_per_side * 100,
        "slippage_per_side_percent": slippage_per_side * 100,
        "trade_count": trade_count,
        "skipped_invalid_entries": skipped_entries,
        "unfilled_final_signals": unfilled_signals,
        "win_rate_percent": (100 * winners / trade_count) if trade_count else None,
        "net_pnl_usdt_per_one_paxg_per_trade": net_total,
        "aggregate_entry_notional_usdt": entry_notional,
        "net_return_percent_of_aggregate_entry_notional": (
            100 * net_total / entry_notional if entry_notional else None
        ),
        "expectancy_usdt_per_one_paxg_trade": (net_total / trade_count) if trade_count else None,
        "expectancy_r_multiple": (net_r_total / trade_count) if trade_count else None,
        "max_drawdown_usdt_per_one_paxg_sequence": max_drawdown,
        "exit_reasons": {
            reason: sum(trade["exit_reason"] == reason for trade in trade_refs)
            for reason in sorted({trade["exit_reason"] for trade in trade_refs})
        },
        "trades": trade_refs,
    }


def run(days, end_utc):
    end_ms = (to_milliseconds(end_utc) // INTERVAL_MS) * INTERVAL_MS
    start_ms = end_ms - days * 24 * 60 * 60 * 1000
    fetch_start_ms = start_ms - WARMUP_BARS * INTERVAL_MS
    now_ms = to_milliseconds(datetime.now(timezone.utc))
    if end_ms > now_ms:
        raise ValueError("The test end must not be in the future")

    bars, pages, raw_rows = download_bars(fetch_start_ms, end_ms)
    test_start_index = WARMUP_BARS
    test_end_index = len(bars)
    test_bars = bars[test_start_index:test_end_index]
    if not test_bars or test_bars[-1]["close_ms"] >= now_ms:
        raise RuntimeError("The final candle is not complete as of the request time")

    signal_bars = sum(bullish_signal(bars, index) for index in range(test_start_index, test_end_index))
    signal_episodes = 0
    previous = bullish_signal(bars, test_start_index - 1)
    for index in range(test_start_index, test_end_index):
        current = bullish_signal(bars, index)
        if current and not previous:
            signal_episodes += 1
        previous = current

    scenarios = [
        {"name": "frictionless_reference", "fee": 0.0, "slippage": 0.0},
        {"name": "base_0.10_fee_0.05_slippage_each_side", "fee": 0.001, "slippage": 0.0005},
        {"name": "higher_0.10_fee_0.10_slippage_each_side", "fee": 0.001, "slippage": 0.001},
    ]
    scenario_results = {}
    comparison_results = {}
    for scenario in scenarios:
        existing = simulate(
            bars, test_start_index, test_end_index, scenario["fee"], scenario["slippage"]
        )
        trailing = simulate(
            bars,
            test_start_index,
            test_end_index,
            scenario["fee"],
            scenario["slippage"],
            exit_rule="trail_after_1r",
        )
        scenario_results[scenario["name"]] = existing
        comparison_results[scenario["name"]] = {
            "fee_per_side_percent": scenario["fee"] * 100,
            "slippage_per_side_percent": scenario["slippage"] * 100,
            "existing_exit": existing,
            "trailing_exit": trailing,
        }
        if existing["trade_count"] > signal_episodes or trailing["trade_count"] > signal_episodes:
            raise RuntimeError("Trade count exceeded bullish signal episodes; event gating is inconsistent")

    return {
        "instrument": "PAXGUSDT",
        "instrument_label": "Binance-listed tokenized-gold / USDT proxy; not XAU/USD and not Exness",
        "source": BASE_URL,
        "source_data_endpoint": f"{BASE_URL}?symbol={SYMBOL}&interval=1m",
        "timezone": "UTC",
        "candle_interval": "1 minute",
        "requested_test_start_utc": timestamp_text(start_ms),
        "requested_test_end_exclusive_utc": timestamp_text(end_ms),
        "first_test_candle_open_utc": timestamp_text(test_bars[0]["open_ms"]),
        "last_test_candle_close_utc": timestamp_text(test_bars[-1]["close_ms"]),
        "warmup_bars": WARMUP_BARS,
        "test_candles": len(test_bars),
        "downloaded_candles_including_warmup": len(bars),
        "download_pages": pages,
        "raw_rows_received": raw_rows,
        "missing_candles": 0,
        "bullish_signal_candles": signal_bars,
        "bullish_signal_episodes": signal_episodes,
        "position_unit": "1 PAXG per sequential trade; no account return or leverage inferred",
        "strategy_protocol": {
            "signal_input": "completed one-minute close prices",
            "bullish_signal": "close > max previous 20 closes; SMA9 > SMA21; simple-average RSI14 in [50,70)",
            "entry": "next complete candle open after a false-to-true bullish transition",
            "stop": "lowest low of the 14 candles preceding the signal candle",
            "target": "2R, where 1R = next-candle-open entry reference minus prior-14-candle low",
            "existing_exit": "initial stop or fixed 2R target intrabar; otherwise close when the bullish signal ceases; force close at final complete close",
            "trailing_exit": "same entries and 2R target; after a completed candle first reaches +1R, move stop to breakeven and trail at best favorable price minus 1R; the updated stop applies from the next candle; signal-cease remains an exit",
            "trailing_exit_no_lookahead": "stop updates use only the completed candle high; a new stop is not tested against that same candle's low",
            "exit_precedence": "gap/stop first; if stop and 2R target are both touched in one candle, stop first; target next; signal-cease at close only if neither price exit occurred",
            "same_candle_stop_and_target": "stop first",
            "signal_reentry": "one entry per bullish episode; no re-entry until the signal has ceased and reappears",
            "invalid_entry": "skip if next open is at or below the stop",
            "ohlc_fills": "gap through stop exits at candle open; target/stop touch fills at its level; signal-cease exits at candle close",
        },
        "cost_model": {
            "commission": "assumed 0.10% of filled notional per side; not an account-specific Binance fee quote",
            "spread_slippage": "no historical bid/ask series; modeled as adverse slippage per side, used as combined spread/execution-cost proxy",
            "cost_scenarios": "frictionless reference; 0.10% fee + 0.05% adverse slippage per side; 0.10% fee + 0.10% adverse slippage per side",
        },
        "scenarios": scenario_results,
        "exit_rule_comparison": {
            "entry_rule_unchanged": True,
            "existing_rule": "initial stop + fixed 2R target + signal-cease exit",
            "new_rule": "after +1R, breakeven then 1R trailing stop + fixed 2R target + signal-cease exit",
            "trailing_stop_effective_from": "the candle after the completed candle that raises the stop",
            "same_candle_stop_and_target": "stop first",
            "cost_scenarios": comparison_results,
        },
        "interpretation_limits": [
            "PAXGUSDT is a tokenized-gold/USDT exchange proxy, not XAU/USD spot and not Exness prices.",
            "The live dashboard consumes local point-price observations; this test approximates those with completed one-minute candle closes.",
            "The dashboard's displayed illustrative stop uses recent observation closes; this approved test protocol instead uses the prior 14 candle lows.",
            "One PAXG per sequential trade is a unit normalization; no account balance, compounding, margin, or leverage is modeled.",
            "The test is historical and does not establish predictive power or future profitability.",
        ],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--days", type=int, default=30)
    parser.add_argument("--end-utc", help="Exclusive test end, ISO timestamp with timezone, e.g. 2026-12-29T00:00:00Z")
    parser.add_argument("--include-trades", action="store_true", help="Include every per-trade row in the JSON output")
    args = parser.parse_args()
    if args.days <= 0:
        parser.error("--days must be positive")
    try:
        result = run(args.days, parse_end_utc(args.end_utc))
    except Exception as error:  # noqa: BLE001 - command-line boundary reports exact failure then stops
        print(f"BACKTEST ABORTED: {error}", file=sys.stderr)
        return 2
    if not args.include_trades:
        for scenario in result["scenarios"].values():
            scenario.pop("trades", None)
        for scenario in result["exit_rule_comparison"]["cost_scenarios"].values():
            scenario["existing_exit"].pop("trades", None)
            scenario["trailing_exit"].pop("trades", None)
    print(json.dumps(result, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
