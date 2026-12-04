import os
import sys
import pytest

SERVER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if SERVER_DIR not in sys.path:
    sys.path.insert(0, SERVER_DIR)

import main


@pytest.fixture(autouse=True)
def reset_in_memory_rate_limiter():
    """Isolates per-user sliding-window rate-limit state between test cases."""
    with main._rate_limit_lock:
        main._rate_limit_buckets.clear()
    yield
    with main._rate_limit_lock:
        main._rate_limit_buckets.clear()
