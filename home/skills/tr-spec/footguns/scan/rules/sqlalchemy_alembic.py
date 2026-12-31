"""Rules for rows in footguns/sqlalchemy-alembic.md."""

import ast
import re

from project import Project, SourceFile, chain, chain_names, dotted, is_const, kw, last_name
from registry import rule

URL_NO_DRIVER = re.compile(r"\bpostgres(?:ql)?://")
SESSION_FACTORY_NAME = re.compile(r"(?i)^(session_?local|session_?factory|session_?maker|async_?session_?local)$")


def engine_calls(source: SourceFile):
    for call in source.calls():
        if last_name(call) in ("create_engine", "create_async_engine"):
            yield call


def makes_session(call: ast.Call) -> bool:
    """True when the call returns a session, not a factory."""
    func = call.func
    if isinstance(func, ast.Call):  # sessionmaker(engine)()
        return True
    if isinstance(func, ast.Name):
        return func.id in ("Session", "AsyncSession") or (func.id != "sessionmaker" and bool(SESSION_FACTORY_NAME.match(func.id)))
    if isinstance(func, ast.Attribute):  # request.app.state.sessionmaker()
        return func.attr in ("Session", "AsyncSession") or bool(SESSION_FACTORY_NAME.match(func.attr))
    return False


def outer_chain(node: ast.AST) -> ast.AST:
    """Climb from a call inside `a.b().c()` to the whole expression."""
    while True:
        parent = getattr(node, "parent", None)
        if isinstance(parent, ast.Attribute) and parent.value is node:
            node = parent
        elif isinstance(parent, ast.Call) and parent.func is node:
            node = parent
        else:
            return node


def statement_of(node: ast.AST) -> ast.AST:
    while not isinstance(node, ast.stmt) and getattr(node, "parent", None) is not None:
        node = node.parent
    return node


def raises_lines(source: SourceFile) -> set[int]:
    """Lines inside `with pytest.raises(...)` blocks, where a bad value is the input under test."""
    lines = set()
    if source.tree is not None and source.is_test:
        for node in ast.walk(source.tree):
            if isinstance(node, ast.With) and any(
                isinstance(i.context_expr, ast.Call) and dotted(i.context_expr.func) in ("pytest.raises", "raises") for i in node.items
            ):
                for stmt in node.body:
                    lines |= set(range(stmt.lineno, (stmt.end_lineno or stmt.lineno) + 1))
    return lines


@rule("url-driver", "sqlalchemy-alembic")
def url_driver(p: Project):
    for source in p.text_files:
        expected_failures = raises_lines(source)
        for number, line in enumerate(source.lines, 1):
            if URL_NO_DRIVER.search(line) and number not in expected_failures:
                yield source.rel, number, "a `postgresql://` URL has no driver, so SQLAlchemy picks psycopg2 instead of psycopg 3"


@rule("timestamptz-session-zone", "sqlalchemy-alembic")
def timestamptz_session_zone(p: Project):
    if "postgres" not in p.stack:
        return
    for source in p.py_files:
        if source.is_test:
            continue
        for call in engine_calls(source):
            args = kw(call, "connect_args")
            if args is None or "timezone" not in source.segment(args).lower():
                yield source.rel, call.lineno, "the engine doesn't pin the session zone, so timestamptz values come back in the server's zone"


@rule("no-pre-ping", "sqlalchemy-alembic")
def no_pre_ping(p: Project):
    for source in p.app_files:
        for call in engine_calls(source):
            if not is_const(kw(call, "pool_pre_ping"), True) and kw(call, "poolclass") is None:
                yield source.rel, call.lineno, "the pool has no `pool_pre_ping=True`, so the first request after a database restart fails"


@rule("shared-session", "sqlalchemy-alembic")
def shared_session(p: Project):
    for source in p.app_files:
        for node in source.tree.body:
            if isinstance(node, (ast.Assign, ast.AnnAssign)) and isinstance(node.value, ast.Call) and makes_session(node.value):
                yield source.rel, node.lineno, "one module-level session is shared by every request"


@rule("leaked-session", "sqlalchemy-alembic")
def leaked_session(p: Project):
    for source in p.app_files:
        for node in ast.walk(source.tree):
            if isinstance(node, (ast.Return, ast.Yield)) and isinstance(node.value, ast.Call) and makes_session(node.value):
                verb = "returns" if isinstance(node, ast.Return) else "yields"
                yield source.rel, node.lineno, f"a function {verb} a new session outside `with`, so nothing closes it"


@rule("autoflush-off", "sqlalchemy-alembic")
def autoflush_off(p: Project):
    for source in p.py_files:
        for call in source.calls():
            if is_const(kw(call, "autoflush"), False):
                yield source.rel, call.lineno, "`autoflush=False` hides rows added earlier in the same session from later queries"


@rule("detached", "sqlalchemy-alembic", opinionated=True)
def detached(p: Project):
    for source in p.app_files:
        for call in source.calls():
            if isinstance(call.func, ast.Name) and call.func.id in ("sessionmaker", "Session") and not is_const(kw(call, "expire_on_commit"), False):
                yield source.rel, call.lineno, f"`{call.func.id}(...)` expires rows on commit, so reading one after the session closes raises"


@rule("alembic-unnamed-constraint", "sqlalchemy-alembic")
def alembic_unnamed_constraint(p: Project):
    named = False
    bare = []
    bases = []
    for source in p.app_files:
        for call in source.calls():
            if last_name(call) == "MetaData":
                if kw(call, "naming_convention") is not None:
                    named = True
                else:
                    bare.append((source.rel, call.lineno))
            elif last_name(call) == "declarative_base":
                bases.append((source.rel, call.lineno))
        for node in ast.walk(source.tree):
            if isinstance(node, ast.ClassDef) and any(last_name(b) == "DeclarativeBase" for b in node.bases):
                bases.append((source.rel, node.lineno))
    for rel, line in bare:
        yield rel, line, "`MetaData()` has no `naming_convention`, so autogenerate can't name or drop constraints"
    if not named and not bare:
        for rel, line in bases:
            yield rel, line, "the declarative base has no `MetaData(naming_convention=...)`"


@rule("alembic-server-default", "sqlalchemy-alembic")
def alembic_server_default(p: Project):
    for source in p.py_files:
        if not source.rel.endswith("env.py"):
            continue
        for call in source.calls():
            if dotted(call.func) == "context.configure" and not is_const(kw(call, "compare_server_default"), True):
                yield source.rel, call.lineno, "`context.configure` lacks `compare_server_default=True`, so autogenerate ignores changed defaults"


@rule("naive-into-timestamptz", "sqlalchemy-alembic")
def naive_into_timestamptz(p: Project):
    for source in p.py_files:
        for call in source.calls():
            name = dotted(call.func)
            if name.endswith(("datetime.utcnow", "datetime.utcfromtimestamp")):
                yield source.rel, call.lineno, f"`{name}()` returns a naive datetime"
            elif name.endswith("datetime.fromtimestamp") and len(call.args) == 1 and kw(call, "tz") is None:
                yield source.rel, call.lineno, "`datetime.fromtimestamp(x)` without `tz` returns local naive time"


def filter_calls(source: SourceFile):
    for call in source.calls():
        if isinstance(call.func, ast.Attribute) and call.func.attr in ("where", "filter", "having"):
            yield call
        elif last_name(call) in ("and_", "or_") and isinstance(call.func, ast.Name):
            yield call


def filter_nodes(source: SourceFile):
    """Nodes inside filter arguments, each once even when filters nest."""
    seen = set()
    for call in filter_calls(source):
        for arg in [*call.args, *(k.value for k in call.keywords)]:
            for node in ast.walk(arg):
                if id(node) not in seen:
                    seen.add(id(node))
                    yield node


@rule("where-is-none", "sqlalchemy-alembic")
def where_is_none(p: Project):
    for source in p.py_files:
        for node in filter_nodes(source):
            if isinstance(node, ast.Compare) and isinstance(node.left, ast.Attribute):
                for op in node.ops:
                    if isinstance(op, (ast.Is, ast.IsNot, ast.In, ast.NotIn)):
                        word = {ast.Is: "is", ast.IsNot: "is not", ast.In: "in", ast.NotIn: "not in"}[type(op)]
                        yield source.rel, node.lineno, f"Python `{word}` in a filter runs before SQLAlchemy sees it and compiles to a constant"
                        break


@rule("where-and-or", "sqlalchemy-alembic")
def where_and_or(p: Project):
    for source in p.py_files:
        for node in filter_nodes(source):
            if isinstance(node, ast.BoolOp):
                word = "and" if isinstance(node.op, ast.And) else "or"
                yield source.rel, node.lineno, f"Python `{word}` in a filter keeps only one side"


def resolve_statement(source: SourceFile, node: ast.AST) -> ast.AST | None:
    if isinstance(node, ast.Name):
        return source.resolve_local(node.id, node)
    return node


def is_aggregate(select_call: ast.Call) -> bool:
    return bool(select_call.args) and dotted(select_call.args[0]).startswith("func.")


@rule("scalar-picks-one", "sqlalchemy-alembic")
def scalar_picks_one(p: Project):
    for source in p.app_files:
        for call in source.calls():
            name = last_name(call)
            if name == "scalar" and isinstance(call.func, ast.Attribute) and len(call.args) == 1:
                stmt = resolve_statement(source, call.args[0])
                if stmt is None:
                    continue
                calls = chain(stmt)
                names = [last_name(c) for c in calls]
                if "select" not in names or "limit" in names or is_aggregate(calls[-1]):
                    continue
                yield source.rel, call.lineno, "`.scalar(select(...))` returns one of several matching rows and raises nothing"
            elif name == "first" and isinstance(call.func, ast.Attribute) and not call.args:
                names = chain_names(call.func.value)
                for inner in chain(call.func.value):
                    if last_name(inner) in ("execute", "scalars") and inner.args:
                        names += chain_names(inner.args[0])
                if "limit" not in names and {"execute", "scalars", "query", "select"} & set(names):
                    yield source.rel, call.lineno, "`.first()` fetches every match and silently returns one"


@rule("for-update-stale", "sqlalchemy-alembic")
def for_update_stale(p: Project):
    for source in p.app_files:
        for call in source.calls():
            if last_name(call) != "with_for_update" or not isinstance(call.func, ast.Attribute):
                continue
            if "populate_existing" not in source.segment(statement_of(outer_chain(call))):
                yield source.rel, call.lineno, "the locking select lacks `populate_existing=True`, so a row already in the session keeps its stale values"
