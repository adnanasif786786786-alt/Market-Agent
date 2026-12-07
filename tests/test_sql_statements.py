"""Statically validates every SQL statement embedded in the Python code against the real schema.

Each string literal that starts with SELECT/INSERT/UPDATE/DELETE/WITH is converted from SQLAlchemy ``:name``
binds to ``$n`` and PREPAREd in PostgreSQL — this catches typos in table/column names, type errors and syntax
errors without needing the application stack. Skipped when PostgreSQL is not reachable.
"""
from __future__ import annotations

import ast
import re
import subprocess
import uuid

import pytest

from tests.test_schema_postgres import PSQL, ROOT, _psql, _server_up

pytestmark = pytest.mark.skipif(not _server_up(), reason="PostgreSQL not reachable")
BIND = re.compile(r"(?<![:\w]):([A-Za-z_]\w*)")


def _statements() -> list[tuple[str, int, str]]:
    out = []
    for py in sorted((ROOT / "marketmind").rglob("*.py")):
        tree = ast.parse(py.read_text())
        in_fstring = {id(c) for j in ast.walk(tree) if isinstance(j, ast.JoinedStr) for c in ast.walk(j)}
        for node in ast.walk(tree):
            if isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in in_fstring:
                s = node.value.strip()
                if re.match(r"(?is)^(SELECT|INSERT|UPDATE|DELETE|WITH)\s", s) and len(s) > 12 and " " in s:
                    out.append((str(py.relative_to(ROOT)), node.lineno, s))
    return out


STATEMENTS = _statements()


def _to_positional(sql: str) -> str:
    names: list[str] = []

    def sub(m):
        if m.group(1) not in names:
            names.append(m.group(1))
        return f"${names.index(m.group(1)) + 1}"
    return BIND.sub(sub, sql)


@pytest.fixture(scope="module")
def db():
    name = f"mm_sql_{uuid.uuid4().hex[:8]}"
    _psql("postgres", f"CREATE DATABASE {name}")
    for f in sorted((ROOT / "migrations/sql").glob("*.sql")):     # every migration, in order
        subprocess.run([PSQL, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-d", name, "-f", str(f)], check=True, capture_output=True)
    yield name
    _psql("postgres", f"DROP DATABASE {name} WITH (FORCE)")


def test_found_statements():
    assert len(STATEMENTS) > 60


@pytest.mark.parametrize("where,line,sql", STATEMENTS, ids=[f"{w}:{l}" for w, l, _ in STATEMENTS])
def test_statement_prepares(db, where, line, sql):
    stmt = _to_positional(sql).rstrip().rstrip(";")
    r = subprocess.run([PSQL, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-d", db, "-c", f"PREPARE s AS {stmt}"], capture_output=True, text=True)
    assert r.returncode == 0, f"{where}:{line}\n{r.stderr}\n{stmt}"
