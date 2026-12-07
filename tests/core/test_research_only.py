"""Acceptance test 14: the application has no real-money trading execution capability.

Scans all application source for broker order/trade/position endpoints, order-placing HTTP verbs against
broker hosts, and execution-style method names. Fails the build if any appear.
"""
import ast
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2] / "marketmind"

# Broker execution endpoints (OANDA v20 and generic). "/backtests/{id}/trades" lists *simulated* trades and is allowed.
FORBIDDEN_URL_PARTS = [r"/v3/accounts/[^\"']*/(orders|trades|positions|transactions)", r"/orders\b", r"/positions/close",
                       r"marketOrder", r"limitOrder", r"(fxtrade|fxpractice)[^\"']*/(orders|trades)"]
FORBIDDEN_NAMES = re.compile(r"^(place|submit|send|create|execute|close)_?(market_)?(order|trade|position)s?$|^buy$|^sell$", re.I)


def _sources():
    return [p for p in ROOT.rglob("*") if p.suffix in (".py", ".js", ".html")]


def test_no_broker_order_endpoints():
    for p in _sources():
        text = p.read_text()
        for pat in FORBIDDEN_URL_PARTS:
            assert not re.search(pat, text), f"{p}: forbidden order/trade endpoint pattern {pat!r}"


def test_no_execution_function_names():
    for p in ROOT.rglob("*.py"):
        for node in ast.walk(ast.parse(p.read_text())):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                assert not FORBIDDEN_NAMES.match(node.name), f"{p}:{node.lineno} execution-style function {node.name}"


def test_market_providers_only_use_get_for_broker_hosts():
    src = (ROOT / "providers" / "market_data.py").read_text()
    assert ".post(" not in src and ".put(" not in src and ".delete(" not in src and ".patch(" not in src
