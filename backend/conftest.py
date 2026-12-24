"""Optional sharding, so CI can run the suite on several machines at once.

KNOWGAP_TEST_SHARD="2/4" keeps the second of four groups. Groups are built from whatever pytest collected, so a
new test file always lands in exactly one of them. Whole files stay together, and each file goes to the group that
has the fewest tests so far. Without the variable nothing changes.
"""

from collections import Counter
import os

import pytest


def pytest_collection_modifyitems(config, items):
    value = os.environ.get("KNOWGAP_TEST_SHARD", "").strip()
    if not value:
        return
    try:
        number, total = (int(part) for part in value.split("/"))
    except ValueError:
        number = total = 0
    if not 1 <= number <= total:
        raise pytest.UsageError(f"KNOWGAP_TEST_SHARD must look like 2/4, got {value!r}")
    sizes = Counter(item.nodeid.split("::")[0] for item in items)
    loads, group = [0] * total, {}
    for file, size in sorted(sizes.items(), key=lambda entry: (-entry[1], entry[0])):
        group[file] = loads.index(min(loads)) + 1
        loads[group[file] - 1] += size
    keep = [item for item in items if group[item.nodeid.split("::")[0]] == number]
    config.hook.pytest_deselected(items=[item for item in items if group[item.nodeid.split("::")[0]] != number])
    items[:] = keep
