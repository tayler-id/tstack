"""Rules for rows in footguns/postgres.md."""

import ast
import re

from project import Project, chain, dotted, kw, last_name
from registry import rule
from rules.sqlalchemy_alembic import engine_calls, resolve_statement

INSERT_WITH_ID = re.compile(r"INSERT\s+INTO\s+\S+\s*\(\s*\"?id\"?\s*,", re.I)


@rule("no-timeouts", "postgres")
def no_timeouts(p: Project):
    if any("statement_timeout" in f.text and "ALTER ROLE" in f.text.upper() for f in p.text_files):
        return
    for source in p.app_files:
        for call in engine_calls(source):
            args = kw(call, "connect_args")
            if args is None or "statement_timeout" not in source.segment(args):
                yield source.rel, call.lineno, "no `statement_timeout`, so one stuck query holds a connection forever"


@rule("explicit-id-sequence", "postgres")
def explicit_id_sequence(p: Project):
    for source in p.py_files:
        if source.is_test or "setval" in source.text:
            continue
        seeds = "seed" in source.rel.lower() or source.is_migration
        if not seeds:
            continue
        for call in source.calls():
            name = last_name(call)
            if kw(call, "id") is not None and (name[:1].isupper() or name == "values"):
                yield source.rel, call.lineno, "seed data sets `id` by hand, so the identity sequence still starts at 1"
        for node in ast.walk(source.tree):
            if isinstance(node, ast.Dict) and any(isinstance(k, ast.Constant) and k.value == "id" for k in node.keys):
                yield source.rel, node.lineno, "seed rows carry an `id`, so the identity sequence still starts at 1"
            elif isinstance(node, ast.Constant) and isinstance(node.value, str) and INSERT_WITH_ID.search(node.value):
                yield source.rel, node.lineno, "an INSERT sets `id` by hand, so the identity sequence still starts at 1"


def order_key(node: ast.AST) -> ast.AST:
    if isinstance(node, ast.Call) and last_name(node) in ("desc", "asc", "nulls_last", "nulls_first") and isinstance(node.func, ast.Attribute):
        return node.func.value
    if isinstance(node, ast.Call) and last_name(node) in ("desc", "asc") and node.args:
        return node.args[0]
    return node


@rule("no-order-by", "postgres")
def no_order_by(p: Project):
    for source in p.app_files:
        for call in source.calls():
            if last_name(call) not in ("all", "fetchall") or not isinstance(call.func, ast.Attribute) or call.args:
                continue
            receiver = call.func.value
            if not (isinstance(receiver, ast.Call) and last_name(receiver) in ("scalars", "execute") and receiver.args):
                continue
            stmt = resolve_statement(source, receiver.args[0])
            if stmt is None:
                continue
            if isinstance(stmt, ast.Call) and last_name(stmt) == "text" and stmt.args and isinstance(stmt.args[0], ast.Constant):
                if "order by" not in str(stmt.args[0].value).lower():
                    yield source.rel, call.lineno, "a list query has no ORDER BY, so rows come back in whatever order Postgres finds them"
                continue
            calls = chain(stmt)
            names = [last_name(c) for c in calls]
            if "select" not in names:
                continue
            order_calls = [c for c in calls if last_name(c) == "order_by"]
            if not order_calls:
                yield source.rel, call.lineno, "a list query has no `.order_by(...)`, so rows come back in whatever order Postgres finds them"
                continue
            keys = order_calls[0].args  # outermost order_by is the last one applied
            last = order_key(keys[-1]) if keys else None
            if last is None or not (dotted(last) == "id" or dotted(last).endswith(".id")):
                yield source.rel, call.lineno, "the last ORDER BY key isn't an id, so rows that tie come back in any order"
