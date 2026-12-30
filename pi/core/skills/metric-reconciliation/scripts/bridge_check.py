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
Exit 0: balanced. Exit 1: an open residual or invalid bridge input.
An invalid bridge is identified by "invalid bridge:" on stderr; an open
residual is reported as UNEXPLAINED on stdout. Usage errors exit 2.

Inputs support at most 1024 coefficient digits and a decimal exponent
between -1024 and 1024. Arithmetic is capped at 4096 digits.
"""

import argparse
import json
import sys
from decimal import Decimal, DecimalException, Inexact, InvalidOperation, Rounded, localcontext

MAX_INPUT_DIGITS = 1024
MAX_INPUT_EXPONENT = 1024
MAX_ARITHMETIC_PRECISION = 4096


def load_bridge(path):
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle, parse_float=Decimal)


def finite_number(value, field):
    if isinstance(value, bool) or value is None:
        raise ValueError(f"{field} must be a number")
    try:
        number = Decimal(str(value))
    except InvalidOperation as error:
        raise ValueError(f"{field} must be a number") from error
    if not number.is_finite():
        raise ValueError(f"{field} must be finite")
    parts = number.as_tuple()
    if len(parts.digits) > MAX_INPUT_DIGITS or abs(parts.exponent) > MAX_INPUT_EXPONENT:
        raise ValueError(f"{field} exceeds supported decimal limits")
    return number


def exact_sum(left, right):
    # Include every input digit and room for a carry instead of rounding to
    # the process-wide Decimal precision during bridge accumulation.
    precision = max(left.adjusted(), right.adjusted()) - min(
        left.as_tuple().exponent, right.as_tuple().exponent
    ) + 2
    if precision > MAX_ARITHMETIC_PRECISION:
        raise ValueError("bridge arithmetic exceeds supported decimal limits")
    with localcontext() as context:
        context.prec = max(28, precision)
        context.Emin = -MAX_ARITHMETIC_PRECISION
        context.Emax = MAX_ARITHMETIC_PRECISION
        context.traps[Inexact] = True
        context.traps[Rounded] = True
        return left + right


def parse_item(index, item):
    if not isinstance(item, dict):
        raise ValueError(f"item {index} must be an object")
    evidence = item.get("evidence")
    if not isinstance(evidence, str) or not evidence.strip():
        raise ValueError(f"item {index} lacks evidence")
    if "amount" not in item:
        raise ValueError(f"item {index} amount is required")
    amount = finite_number(item["amount"], f"item {index} amount")
    return index, str(item.get("item", ""))[:38], amount, evidence


def check(bridge, tolerance_override=None):
    if not isinstance(bridge, dict):
        raise ValueError("bridge must be an object")
    opening = bridge.get("opening") or {}
    closing = bridge.get("closing") or {}
    items = bridge.get("items", [])
    tolerance = bridge.get("tolerance", 0.01)
    if tolerance_override is not None:
        tolerance = tolerance_override

    if not isinstance(opening, dict) or not isinstance(closing, dict):
        raise ValueError("opening and closing must be objects")
    if not isinstance(items, list):
        raise ValueError("items must be an array")
    if "value" not in opening or "value" not in closing:
        raise ValueError("opening and closing values are required")
    opening_value = finite_number(opening["value"], "opening value")
    closing_value = finite_number(closing["value"], "closing value")
    tolerance = finite_number(tolerance, "tolerance")
    if tolerance < 0:
        raise ValueError("tolerance must be nonnegative")

    entries = tuple(parse_item(index, item) for index, item in enumerate(items, start=1))
    running = opening_value
    for _, _, amount, _ in entries:
        running = exact_sum(running, amount)
    residual = exact_sum(running, closing_value.copy_negate())
    balanced = residual.copy_abs() <= tolerance
    status = "BALANCED" if balanced else "UNEXPLAINED - residual open"

    print("{:<8} {:>14}  {}".format("OPENING", str(opening_value), opening.get("system", "")))
    for index, label, amount, evidence in entries:
        print("{:<3} {:<38} {:>12}  {}".format(index, label, str(amount), evidence))
    print("{:<8} {:>14}  {}".format("CLOSING", str(closing_value), closing.get("system", "")))
    print("residual {} (tolerance {}): {}".format(residual, tolerance, status))

    return balanced


def main(argv=None):
    parser = argparse.ArgumentParser(description="Check that a metric reconciliation bridge balances.")
    parser.add_argument("bridge", help="path to the bridge JSON file")
    parser.add_argument("--tolerance", type=lambda value: finite_number(value, "tolerance"),
                        default=None, help="override the bridge tolerance")
    args = parser.parse_args(argv)

    try:
        bridge = load_bridge(args.bridge)
        return 0 if check(bridge, args.tolerance) else 1
    except (OSError, TypeError, ValueError, DecimalException) as error:
        print(f"invalid bridge: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
