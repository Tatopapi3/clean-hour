"""Unit tests for the pure analysis functions in analyze.py (stdlib unittest,
so CI needs nothing beyond Python)."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import analyze  # noqa: E402


class AvgByHour(unittest.TestCase):
    def test_averages_per_hour_and_ignores_bad_hours(self):
        records = [
            {"hour": 1, "carbon_intensity": 100},
            {"hour": 1, "carbon_intensity": 200},
            {"hour": 2, "carbon_intensity": 50},
            {"hour": 24, "carbon_intensity": 999},  # out of range
            {"carbon_intensity": 999},  # no hour
        ]
        self.assertEqual(analyze.avg_by_hour(records), {1: 150.0, 2: 50.0})


class Marginal(unittest.TestCase):
    def test_only_fuels_that_increased_count(self):
        prev = {"NG": 100, "SUN": 500}
        curr = {"NG": 200, "SUN": 400}  # gas rose, solar fell: gas served the load
        self.assertEqual(analyze.marginal_for_pair(prev, curr), analyze.CARBON_FACTORS["NG"])

    def test_weighted_by_size_of_increase(self):
        prev = {"NG": 0, "WND": 0}
        curr = {"NG": 100, "WND": 300}
        expected = (100 * analyze.CARBON_FACTORS["NG"] + 300 * analyze.CARBON_FACTORS["WND"]) / 400
        self.assertAlmostEqual(analyze.marginal_for_pair(prev, curr), expected)

    def test_flat_or_falling_demand_has_no_signal(self):
        self.assertIsNone(analyze.marginal_for_pair({"NG": 100}, {"NG": 100}))
        self.assertIsNone(analyze.marginal_for_pair({"NG": 100}, {"NG": 50}))

    def test_unknown_fuel_uses_default_factor(self):
        self.assertEqual(analyze.marginal_for_pair({}, {"MYSTERY": 10}), 300)


class Verdict(unittest.TestCase):
    def test_thresholds(self):
        flat = {h: 100 for h in range(24)}
        self.assertEqual(analyze.compute_verdict(flat)[0], "skip")
        moderate = {**flat, 0: 80}  # 20% swing
        self.assertEqual(analyze.compute_verdict(moderate)[0], "moderate")
        big = {**flat, 0: 50}  # 50% swing
        verdict, swing, label, _reason = analyze.compute_verdict(big)
        self.assertEqual((verdict, swing, label), ("worth_it", 50.0, "Worth it"))

    def test_empty_data_returns_the_same_shape_as_real_data(self):
        # Regression: this used to return a 3-tuple, so callers unpacking four
        # values crashed on a region with no data.
        verdict, swing, label, reason = analyze.compute_verdict({})
        self.assertEqual((verdict, swing), ("unknown", 0))
        self.assertTrue(label and reason)


class NextCleanWindow(unittest.TestCase):
    def test_finds_the_next_low_hour_and_wraps_past_midnight(self):
        avg = {h: 300 for h in range(24)}
        for h in range(2, 11):  # nine low hours: the "clean" cutoff is the bottom third
            avg[h] = 100
        window = analyze.find_next_clean_window(avg, current_hour=22)
        self.assertEqual(window, {"hour": 2, "avg_intensity": 100, "in_hours": 4})

    def test_no_data(self):
        self.assertIsNone(analyze.find_next_clean_window({}, 5))


class CombinedVerdict(unittest.TestCase):
    def test_no_price_data_skips_gracefully(self):
        self.assertIsNone(analyze.compute_combined_verdict({1: 100}, None))
        self.assertIsNone(analyze.compute_combined_verdict({1: 100}, {}))
        self.assertIsNone(analyze.compute_combined_verdict({1: 100}, {2: 5}))  # no overlapping hours

    def test_clean_and_cheap_vs_dirty_and_expensive(self):
        carbon = {h: 100 + h * 10 for h in range(24)}  # gets dirtier through the day
        price = {h: 10 + h for h in range(24)}  # and pricier: they agree
        result = analyze.compute_combined_verdict(carbon, price)
        quadrants = {row["hour"]: row["quadrant"] for row in result["hourly_quadrant"]}
        self.assertEqual(quadrants[0], "both_worth_it")
        self.assertEqual(quadrants[23], "both_skip")
        self.assertEqual(result["divergence_pct"], 0.0)

    def test_opposed_signals_count_as_divergence(self):
        carbon = {h: 100 + h * 10 for h in range(24)}
        price = {h: 100 - h for h in range(24)}  # cleanest hours are priciest
        result = analyze.compute_combined_verdict(carbon, price)
        self.assertGreater(result["divergence_pct"], 50)


class Windows(unittest.TestCase):
    def test_formats_12_hour_labels(self):
        avg = {h: 200 for h in range(24)}
        avg[13] = 50
        avg[0] = 400
        cleanest_hour, dirtiest_hour, cleanest_window, dirtiest_window = analyze.find_windows(avg)
        self.assertEqual((cleanest_hour, dirtiest_hour), (13, 0))
        self.assertTrue(cleanest_window.startswith("1pm"))
        self.assertTrue(dirtiest_window.startswith("12am"))


class ShippedData(unittest.TestCase):
    """The committed insight files are what the live app falls back to."""

    def test_every_insight_file_has_24_hours_and_a_verdict(self):
        import json
        import pathlib

        files = sorted(pathlib.Path(__file__).resolve().parent.parent.glob("data/*_insight.json"))
        self.assertTrue(files)
        for f in files:
            raw = json.loads(f.read_text())
            hours = {row["hour"] for row in raw["hourly_avg"]}
            self.assertEqual(hours, set(range(24)), f.name)
            self.assertIn("min_intensity", raw, f.name)


if __name__ == "__main__":
    unittest.main()
