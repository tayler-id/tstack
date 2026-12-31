"""Rules for rows in footguns/python.md."""

import ast
import re

from project import Project, SourceFile, dotted, is_const, kw, last_name, normalize, walk_no_nested
from registry import rule

NEGATION = re.compile(r"\b(never|don't|do not|avoid|instead of|not)\b", re.I)
SECRET_KEY = re.compile(r"URL|DSN|SECRET|PASSWORD|TOKEN|KEY|DATABASE", re.I)
BROAD_EXCEPTIONS = {"Exception", "BaseException", "ValueError", "OSError", "IOError", "EnvironmentError", "socket.error"}


def imports(tree: ast.Module):
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                yield alias.name, node.lineno
        elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
            yield node.module, node.lineno


def is_env_read(node: ast.AST) -> bool:
    if isinstance(node, ast.Call) and dotted(node.func) in ("os.getenv", "os.environ.get", "getenv", "environ.get"):
        return True
    return isinstance(node, ast.Subscript) and dotted(node.value) in ("os.environ", "environ")


def command_lines(source: SourceFile):
    """Lines that could be commands an agent copies, skipping ones that warn against them."""
    for number, line in enumerate(source.lines, 1):
        if not NEGATION.search(line):
            yield number, line


@rule("pytest-path", "python")
def pytest_path(p: Project):
    if not p.test_files:
        return
    options, rel, line = p.pytest_options()
    pythonpath = (options or {}).get("pythonpath") or []
    if isinstance(pythonpath, str):
        pythonpath = pythonpath.split()
    if any(entry in (".", "src") for entry in pythonpath) or "build-system" in p.pyproject:
        return
    local = p.local_packages()
    for source in p.test_files:
        for module, _ in imports(source.tree):
            if module.split(".")[0] in local:
                yield rel, line, f"tests import `{module}`, but pytest has no `pythonpath` and the project has no build system"
                return


@rule("pytest-not-strict", "python")
def pytest_not_strict(p: Project):
    if not p.test_files:
        return
    options, rel, line = p.pytest_options()
    strict = (options or {}).get("strict")
    if strict is not True and str(strict).lower() != "true":
        yield rel, line, "pytest runs without `strict = true`, so a typo'd mark or an XPASS passes"


@rule("dev-group-import", "python")
def dev_group_import(p: Project):
    dev_only = p.dev_deps - p.main_deps
    for source in p.app_files:
        if source.is_script:
            continue
        for module, line in imports(source.tree):
            name = normalize(module.split(".")[0])
            if name in dev_only:
                yield source.rel, line, f"app code imports `{module}`, which is only in a dev dependency group"


@rule("uv-pip-drift", "python")
def uv_pip_drift(p: Project):
    for source in p.text_files:
        for number, line in command_lines(source):
            if "uv pip install" in line:
                yield source.rel, number, "`uv pip install` puts a package in .venv that uv.lock doesn't know about"


@rule("sync-frozen-stale", "python")
def sync_frozen_stale(p: Project):
    for source in p.text_files:
        for number, line in command_lines(source):
            if re.search(r"\buv sync\b", line) and "--locked" not in line:
                yield source.rel, number, "`uv sync` without `--locked` installs from a lockfile that may be stale"


@rule("uv-run-no-dotenv", "python")
def uv_run_no_dotenv(p: Project):
    for source in p.app_files:
        for call in source.calls():
            if is_env_read(call) and len(call.args) >= 2 and isinstance(call.args[0], ast.Constant):
                key = str(call.args[0].value)
                if SECRET_KEY.search(key):
                    yield source.rel, call.lineno, f"`{key}` falls back to a default, so a .env that `uv run` never loaded goes unnoticed"


@rule("setenv-after-import", "python")
def setenv_after_import(p: Project):
    settings = set(p.settings_classes())
    for source in p.app_files:
        for node in source.tree.body:
            if not isinstance(node, (ast.Assign, ast.AnnAssign)) or node.value is None:
                continue
            for inner in ast.walk(node.value):
                if is_env_read(inner):
                    yield source.rel, node.lineno, "an environment variable is read at import time, before a test can set it"
                    break
                if isinstance(inner, ast.Call) and (last_name(inner) in settings or last_name(inner) == "get_settings"):
                    yield source.rel, node.lineno, "settings are built at import time, before a test can change them"
                    break


@rule("now-local-time", "python")
def now_local_time(p: Project):
    for source in p.py_files:
        for call in source.calls():
            name = dotted(call.func)
            if (name.endswith("datetime.now") and not call.args and kw(call, "tz") is None) or name.endswith(
                ("datetime.today", "date.today")
            ):
                yield source.rel, call.lineno, f"`{name}()` uses the server's local zone"


@rule("naive-aware-compare", "python")
def naive_aware_compare(p: Project):
    for source in p.py_files:
        for call in source.calls():
            name = dotted(call.func)
            if (name == "datetime" or name.endswith(".datetime")) and 3 <= len(call.args) < 8 and kw(call, "tzinfo") is None:
                yield source.rel, call.lineno, "`datetime(...)` without `tzinfo` is naive, and comparing it with an aware value raises"
            elif name.endswith("datetime.combine") and len(call.args) == 2 and kw(call, "tzinfo") is None:
                yield source.rel, call.lineno, "`datetime.combine(...)` without `tzinfo` is naive"
            elif last_name(call) == "replace" and is_const(kw(call, "tzinfo"), None) and kw(call, "tzinfo") is not None:
                yield source.rel, call.lineno, "`.replace(tzinfo=None)` strips the zone"


@rule("str-enum-format", "python")
def str_enum_format(p: Project):
    for source in p.py_files:
        for node in ast.walk(source.tree):
            if not isinstance(node, ast.ClassDef):
                continue
            bases = [last_name(b) for b in node.bases]
            enum_base = any(b in ("Enum",) for b in bases)
            if not enum_base:
                continue
            values = [
                stmt.value for stmt in node.body
                if isinstance(stmt, ast.Assign) and isinstance(stmt.value, ast.Constant)
            ]
            if "str" in bases or (values and all(isinstance(v.value, str) for v in values)):
                yield source.rel, node.lineno, f"`{node.name}` has string values but isn't a `StrEnum`, so f-strings print `{node.name}.MEMBER`"


@rule("except-hides-bug", "python")
def except_hides_bug(p: Project):
    for source in p.py_files:
        if source.is_test:
            continue
        for node in ast.walk(source.tree):
            if not isinstance(node, ast.ExceptHandler):
                continue
            caught = node.type
            names = [dotted(e) for e in caught.elts] if isinstance(caught, ast.Tuple) else [dotted(caught)] if caught else [""]
            if not any(n in ("", "Exception", "BaseException") for n in names):
                continue
            if any(isinstance(inner, ast.Raise) for stmt in node.body for inner in [stmt, *walk_no_nested(stmt)]):
                continue
            label = "bare `except:`" if caught is None else f"`except {source.segment(caught)}`"
            yield source.rel, node.lineno, f"{label} swallows every error, including bugs, and never re-raises"


@rule("uncollected-tests", "python")
def uncollected_tests(p: Project):
    for source in p.test_files:
        name = source.rel.rsplit("/", 1)[-1]
        collected = name.startswith("test_") or name.endswith("_test.py")
        for node in source.tree.body:
            if not isinstance(node, ast.FunctionDef):
                continue
            if node.name.startswith("test_") and not collected and name != "conftest.py":
                yield source.rel, node.lineno, f"`{node.name}` is in `{name}`, which pytest doesn't collect"
            elif collected and not node.name.startswith("test_") and not node.decorator_list:
                has_assert = any(isinstance(n, ast.Assert) for n in ast.walk(node))
                used = any(isinstance(n, ast.Name) and n.id == node.name for n in ast.walk(source.tree))
                if has_assert and not used:
                    yield source.rel, node.lineno, f"`{node.name}` asserts but isn't named `test_*` and nothing calls it"


def raises_items(source: SourceFile):
    for node in ast.walk(source.tree):
        if isinstance(node, ast.With):
            for item in node.items:
                if isinstance(item.context_expr, ast.Call) and dotted(item.context_expr.func) in ("pytest.raises", "raises"):
                    yield node, item


@rule("raises-too-broad", "python")
def raises_too_broad(p: Project):
    for source in p.test_files:
        for with_node, item in raises_items(source):
            call = item.context_expr
            if kw(call, "match") is not None or not call.args:
                continue
            expected = dotted(call.args[0])
            if expected in BROAD_EXCEPTIONS:
                yield source.rel, call.lineno, f"`pytest.raises({expected})` without `match=` passes for any {expected}"
            elif item.optional_vars is None:
                yield source.rel, call.lineno, f"`pytest.raises({expected})` has no `match=` and the error is never inspected"


@rule("code-after-raise", "python")
def code_after_raise(p: Project):
    compound = (ast.For, ast.While, ast.If, ast.With, ast.Try, ast.AsyncFor, ast.AsyncWith)
    for source in p.test_files:
        seen = set()
        for with_node, item in raises_items(source):
            if id(with_node) in seen:
                continue
            seen.add(id(with_node))
            if len(with_node.body) > 1 or isinstance(with_node.body[0], compound):
                yield source.rel, with_node.lineno, "the `pytest.raises` block holds more than the one call that raises, so lines after it never run"


@rule("test-db-leaks", "python")
def test_db_leaks(p: Project):
    if not any(last_name(c) == "commit" for f in p.app_files for c in f.calls()):
        return
    for source in p.test_files:
        for func in source.functions():
            if not any(dotted(d).split("(")[0].endswith("fixture") for d in func.decorator_list):
                continue
            sessions = {}
            for node in ast.walk(func):
                if isinstance(node, ast.withitem) and isinstance(node.optional_vars, ast.Name) and isinstance(node.context_expr, ast.Call):
                    sessions[node.optional_vars.id] = node.context_expr
                elif isinstance(node, ast.Assign) and isinstance(node.value, ast.Call) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
                    sessions[node.targets[0].id] = node.value
            for node in ast.walk(func):
                if not isinstance(node, (ast.Yield, ast.Return)) or node.value is None:
                    continue
                made = sessions.get(node.value.id) if isinstance(node.value, ast.Name) else node.value
                if isinstance(made, ast.Call) and last_name(made) in ("Session", "AsyncSession") and kw(made, "join_transaction_mode") is None:
                    yield source.rel, made.lineno, "the test session isn't joined to an outer transaction, so app commits stay in the database"
