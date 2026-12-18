#!/usr/bin/env python3
"""Check that a metric reconciliation bridge balances.

Reads a bridge JSON file:

    {
      "metric": "revenue",
      "period": "2026-11",
      "opening": {"system": "stripe", "value": 48210.00},
      "closing": {"system": "quickbooks", "value": 46905.00},
      "items": [
        {"item": "refunds included in stripe only", "amount": -1105.00,
         "evidence": "status filter includes refunded"}
      ],
      "tolerance": 0.01
    }

The bridge balances when opening + sum(items) == closing within tolerance.
Exit 0: balanced. Exit 1: residual is open and must be reported.
"""

import argparse
import json
import math
import sys


def load_bridge(path):
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


def finite_number(value, field):
    number = float(value)
    if not math.isfinite(number):
        raise ValueError(f"{field} must be finite")
    return number


def check(bridge, tolerance_override=None):
    opening = bridge.get("opening") or {}
    closing = bridge.get("closing") or {}
    items = bridge.get("items") or []
    tolerance = bridge.get("tolerance", 0.01)
    if tolerance_override is not None:
        tolerance = tolerance_override

    if "value" not in opening or "value" not in closing:
        raise ValueError("opening and closing values are required")
    opening_value = finite_number(opening["value"], "opening value")
    closing_value = finite_number(closing["value"], "closing value")
    tolerance = finite_number(tolerance, "tolerance")
    if tolerance < 0:
        raise ValueError("tolerance must be nonnegative")

    running = opening_value
    print("{:<8} {:>14}  {}".format("OPENING", "{:.2f}".format(opening_value), opening.get("system", "")))
    for index, item in enumerate(items, start=1):
        if not str(item.get("evidence", "")).strip():
            raise ValueError(f"item {index} lacks evidence")
        amount = finite_number(item.get("amount", 0), f"item {index} amount")
        running += amount
        label = str(item.get("item", ""))
        evidence = str(item.get("evidence", ""))
        print("{:<3} {:<38} {:>12}  {}".format(index, label[:38], "{:.2f}".format(amount), evidence))
    print("{:<8} {:>14}  {}".format("CLOSING", "{:.2f}".format(closing_value), closing.get("system", "")))

    residual = running - closing_value
    balanced = abs(residual) <= tolerance
    status = "BALANCED" if balanced else "UNEXPLAINED - residual open"
    print("residual {:.2f} (tolerance {:.2f}): {}".format(residual, tolerance, status))

    return balanced


def main(argv=None):
    parser = argparse.ArgumentParser(description="Check that a metric reconciliation bridge balances.")
    parser.add_argument("bridge", help="path to the bridge JSON file")
    parser.add_argument("--tolerance", type=float, default=None, help="override the bridge tolerance")
    args = parser.parse_args(argv)

    bridge = load_bridge(args.bridge)
    try:
        return 0 if check(bridge, args.tolerance) else 1
    except (TypeError, ValueError) as error:
        print(f"invalid bridge: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
