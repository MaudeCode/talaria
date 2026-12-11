#!/usr/bin/env python3
"""Print the Nous picker row from a supported Hermes Agent release's source checkout.

Write it to nous-window-plan-<release>.json. Run with that checkout on PYTHONPATH and a disposable HOME. The account
snapshot and prices are synthetic. Hermes builds the picker wire payload.
"""

import json
from unittest.mock import patch

from hermes_cli import inventory, model_picker_usage, models, models_pricing


def main():
    usage = model_picker_usage.PickerUsage(
        plan="Pro", featured_model_ids=("included",), credits_pay=True,
        gauges=(
            model_picker_usage.UsageGauge("week", 0, 1900000000000, "all", "Weekly"),
            model_picker_usage.UsageGauge("top_tier", 0, None, "top_tier", "Large"),
        ),
    )
    prices = {
        "included": {"prompt": "0.000001", "completion": "0.000001", "usage_multiplier": 1},
        "without-multiplier": {"prompt": "0.000002", "completion": "0.000002"},
        "free": {"prompt": "0", "completion": "0"},
        "subscribed": {"billing_mode": "subscription"},
    }
    row = {"slug": "nous", "models": list(prices)}
    with (
        patch.object(model_picker_usage, "nous_picker_usage", return_value=usage),
        patch.object(models, "get_cached_nous_free_tier", return_value=False),
        patch.object(models_pricing, "get_pricing_for_provider", return_value=prices),
        patch.object(models_pricing, "nous_usage_basis", return_value={"model_id": "included", "name": "Included"}),
    ):
        inventory._apply_pricing([row], cached_only=True)
    print(json.dumps(row, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
