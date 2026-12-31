"""Loads a project for the scanner: its files, parsed Python, pyproject, stack and plan.

Rules get a Project and read from it. Nothing here knows about any one footgun.
"""

import ast
import configparser
import os
import re
import tomllib
from dataclasses import dataclass, field
from pathlib import Path

SKIP_DIRS = {
    ".git", ".venv", "venv", "node_modules", "__pycache__", ".pytest_cache", ".mypy_cache",
    ".ruff_cache", "dist", "build", ".verify", ".tox",
}
# Dot directories are skipped except these, which hold skills and CI that agents follow.
KEEP_DOT_DIRS = {".claude", ".github"}
TEXT_SUFFIXES = {".md", ".txt", ".sh", ".toml", ".ini", ".cfg", ".yml", ".yaml", ".env", ".py", ".sql"}
TEXT_NAMES = {"Makefile", "Procfile"}

LAYERS = ("python", "fastapi-pydantic", "sqlalchemy-alembic", "postgres")
LAYER_DEPS = {
    "fastapi-pydantic": {"fastapi", "pydantic", "pydantic-settings", "sqlmodel"},
    "sqlalchemy-alembic": {"sqlalchemy", "alembic", "psycopg", "psycopg2", "psycopg2-binary", "sqlmodel"},
    "postgres": {"psycopg", "psycopg2", "psycopg2-binary", "asyncpg"},
}
HTTP_METHODS = {"get", "post", "put", "patch", "delete", "head", "options", "api_route"}


def normalize(dist: str) -> str:
    return re.split(r"[\s<>=!~\[;@(]", dist.strip(), maxsplit=1)[0].lower().replace("_", "-")


def dotted(node: ast.AST | None) -> str:
    """`a.b.c` for a Name/Attribute chain, with `()` where a call sits in the chain."""
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        base = dotted(node.value)
        return f"{base}.{node.attr}" if base else node.attr
    if isinstance(node, ast.Call):
        base = dotted(node.func)
        return f"{base}()" if base else ""
    return ""


def last_name(node: ast.AST | None) -> str:
    if isinstance(node, ast.Call):
        node = node.func
    if isinstance(node, ast.Attribute):
        return node.attr
    if isinstance(node, ast.Name):
        return node.id
    return ""


def kw(call: ast.Call, name: str) -> ast.expr | None:
    for keyword in call.keywords:
        if keyword.arg == name:
            return keyword.value
    return None


def is_const(node: ast.AST | None, value) -> bool:
    return isinstance(node, ast.Constant) and node.value is value


def chain(node: ast.AST) -> list[ast.Call]:
    """The calls in a method chain such as `select(X).where(...).order_by(...)`, outermost first."""
    calls = []
    while True:
        if isinstance(node, ast.Call):
            calls.append(node)
            node = node.func
        elif isinstance(node, ast.Attribute):
            node = node.value
        else:
            return calls


def chain_names(node: ast.AST) -> list[str]:
    return [last_name(call) for call in chain(node)]


def walk_no_nested(node: ast.AST):
    """ast.walk that stays out of nested functions, lambdas and classes."""
    stack = list(ast.iter_child_nodes(node))
    while stack:
        child = stack.pop()
        yield child
        if not isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)):
            stack.extend(ast.iter_child_nodes(child))


def unwrap_annotated(node: ast.AST) -> tuple[ast.AST, list[ast.AST]]:
    """`Annotated[int, Query()]` gives (`int`, [`Query()`]). Anything else comes back as is."""
    if isinstance(node, ast.Subscript) and last_name(node.value) == "Annotated" and isinstance(node.slice, ast.Tuple):
        first, *extra = node.slice.elts
        return first, extra
    return node, []


@dataclass
class SourceFile:
    rel: str
    text: str
    lines: list[str]
    tree: ast.Module | None = None
    is_test: bool = False
    is_migration: bool = False
    is_script: bool = False

    @property
    def is_app(self) -> bool:
        return self.tree is not None and not (self.is_test or self.is_migration)

    def segment(self, node: ast.AST) -> str:
        return ast.get_source_segment(self.text, node) or ""

    def functions(self):
        for node in ast.walk(self.tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                yield node

    def calls(self):
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Call):
                yield node

    def enclosing_function(self, target: ast.AST):
        for func in self.functions():
            if func.lineno <= target.lineno <= (func.end_lineno or func.lineno):
                best = func
                for inner in self.functions():
                    if inner is not func and func.lineno <= inner.lineno and best.lineno < inner.lineno <= target.lineno <= (inner.end_lineno or inner.lineno):
                        best = inner
                return best
        return None

    def resolve_local(self, name: str, at: ast.AST) -> ast.AST | None:
        """The value last assigned to `name` before `at`, in the same function or at module level."""
        scope = self.enclosing_function(at) or self.tree
        found = None
        for node in ast.walk(scope):
            if isinstance(node, ast.Assign) and node.lineno < at.lineno:
                if any(isinstance(t, ast.Name) and t.id == name for t in node.targets):
                    if found is None or node.lineno > found.lineno:
                        found = node
        return found.value if found else None


@dataclass
class PlanRow:
    ids: list[str]
    rule: str
    task: str


@dataclass
class Plan:
    path: str
    rows: list[PlanRow] = field(default_factory=list)
    handled: set[str] = field(default_factory=set)

    @property
    def table_ids(self) -> set[str]:
        return {i for row in self.rows for i in row.ids}

    def row_for(self, footgun_id: str) -> PlanRow | None:
        return next((row for row in self.rows if footgun_id in row.ids), None)


PLAN_CANDIDATES = ("docs/plan.md", "plan.md", "PLAN.md", "docs/spec.md", "spec.md", "SPEC.md")


def parse_plan(path: Path, rel: str) -> Plan | None:
    text = path.read_text(encoding="utf-8")
    match = re.search(r"^## Footguns\s*$(.*?)(?=^## |\Z)", text, re.M | re.S)
    if not match:
        return None
    plan = Plan(rel)
    for line in match.group(1).splitlines():
        if line.startswith("| `"):
            cells = [c.strip() for c in line.strip().strip("|").split("|")]
            if len(cells) >= 3:
                plan.rows.append(PlanRow(re.findall(r"`([a-z0-9-]+)`", cells[0]), cells[1], cells[-1]))
        elif line.startswith("Already handled"):
            plan.handled |= set(re.findall(r"`([a-z0-9-]+)`", re.sub(r"\([^)]*\)", "", line)))
    return plan


class Project:
    def __init__(self, root: Path, plan_path: str | None = None, all_layers: bool = False):
        self.root = root
        self.files: dict[str, SourceFile] = {}
        self.parse_errors: list[tuple[str, int, str]] = []
        self._load()
        self.pyproject_rel = "pyproject.toml"
        self.pyproject: dict = {}
        if (root / "pyproject.toml").is_file():
            self.pyproject = tomllib.loads((root / "pyproject.toml").read_text(encoding="utf-8"))
        self.main_deps, self.dev_deps = self._deps()
        self.stack = set(LAYERS) if all_layers else self._stack()
        self.plan = self._plan(plan_path)

    # -- loading

    def _load(self):
        for dirpath, dirnames, filenames in os.walk(self.root):
            rel_dir = Path(dirpath).relative_to(self.root)
            dirnames[:] = sorted(
                d for d in dirnames
                if d not in SKIP_DIRS
                and (not d.startswith(".") or d in KEEP_DOT_DIRS)
                and not (Path(dirpath) / d).is_symlink()
            )
            for name in sorted(filenames):
                path = Path(dirpath) / name
                if path.is_symlink():
                    continue
                suffix = path.suffix
                if not (suffix in TEXT_SUFFIXES or name in TEXT_NAMES or name.startswith((".env", "Dockerfile"))):
                    continue
                rel = str(rel_dir / name) if str(rel_dir) != "." else name
                try:
                    text = path.read_text(encoding="utf-8")
                except (UnicodeDecodeError, OSError):
                    continue
                source = SourceFile(rel, text, text.splitlines())
                if suffix == ".py":
                    parts = Path(rel).parts
                    source.is_test = "tests" in parts or "test" in parts or name.startswith("test_") or name == "conftest.py" or name.endswith("_test.py")
                    source.is_migration = parts[0] in ("migrations", "alembic")
                    source.is_script = parts[0] == "scripts"
                    try:
                        source.tree = ast.parse(text, filename=rel)
                        for node in ast.walk(source.tree):
                            for child in ast.iter_child_nodes(node):
                                child.parent = node  # type: ignore[attr-defined]
                    except SyntaxError as error:
                        self.parse_errors.append((rel, error.lineno or 1, error.msg))
                self.files[rel] = source

    def _deps(self) -> tuple[set[str], set[str]]:
        project = self.pyproject.get("project", {})
        main = {normalize(d) for d in project.get("dependencies", [])}
        for extra in project.get("optional-dependencies", {}).values():
            main |= {normalize(d) for d in extra}
        dev = set()
        for group in self.pyproject.get("dependency-groups", {}).values():
            dev |= {normalize(d) for d in group if isinstance(d, str)}
        req = self.root / "requirements.txt"
        if req.is_file():
            main |= {normalize(l) for l in req.read_text().splitlines() if l.strip() and not l.startswith(("#", "-"))}
        return main, dev

    def _stack(self) -> set[str]:
        deps = self.main_deps | self.dev_deps
        stack = {"python"} if self.py_files else set()
        for layer, names in LAYER_DEPS.items():
            if deps & names:
                stack.add(layer)
        return stack

    def _plan(self, plan_path: str | None) -> Plan | None:
        candidates = [plan_path] if plan_path else PLAN_CANDIDATES
        for rel in candidates:
            path = self.root / rel
            if path.is_file():
                plan = parse_plan(path, rel)
                if plan or plan_path:
                    return plan
        return None

    # -- views

    @property
    def py_files(self) -> list[SourceFile]:
        return [f for f in self.files.values() if f.tree is not None]

    @property
    def app_files(self) -> list[SourceFile]:
        return [f for f in self.py_files if f.is_app]

    @property
    def test_files(self) -> list[SourceFile]:
        return [f for f in self.py_files if f.is_test]

    @property
    def text_files(self) -> list[SourceFile]:
        return list(self.files.values())

    def toml_line(self, header: str) -> int:
        source = self.files.get(self.pyproject_rel)
        if source:
            for number, line in enumerate(source.lines, 1):
                if line.split("#")[0].strip() == f"[{header}]":
                    return number
        return 1

    def pytest_options(self) -> tuple[dict | None, str, int]:
        """pytest settings with the file and line to point a finding at."""
        options = self.pyproject.get("tool", {}).get("pytest", {}).get("ini_options")
        if options is not None:
            return options, self.pyproject_rel, self.toml_line("tool.pytest.ini_options")
        ini = self.root / "pytest.ini"
        if ini.is_file():
            parser = configparser.ConfigParser()
            parser.read(ini)
            if parser.has_section("pytest"):
                return dict(parser.items("pytest")), "pytest.ini", 1
        return None, self.pyproject_rel, 1

    def local_packages(self) -> set[str]:
        names = set()
        for base in (self.root, self.root / "src"):
            if base.is_dir():
                for child in base.iterdir():
                    if (child / "__init__.py").is_file() and child.name != "tests":
                        names.add(child.name)
        return names

    def routes(self):
        """(file, function, decorator call, method) for every FastAPI route."""
        for source in self.app_files:
            for func in source.functions():
                for deco in func.decorator_list:
                    if isinstance(deco, ast.Call) and isinstance(deco.func, ast.Attribute) and deco.func.attr in HTTP_METHODS:
                        yield source, func, deco, deco.func.attr

    def model_classes(self) -> dict[str, tuple[SourceFile, ast.ClassDef]]:
        """Pydantic models defined in app code, by class name."""
        classes = {}
        for source in self.app_files:
            for node in ast.walk(source.tree):
                if isinstance(node, ast.ClassDef):
                    classes[node.name] = (source, node)
        models, changed = {}, True
        while changed:
            changed = False
            for name, (source, node) in classes.items():
                if name in models:
                    continue
                bases = {last_name(b) for b in node.bases}
                if "BaseModel" in bases or bases & models.keys():
                    models[name] = (source, node)
                    changed = True
        return models

    def settings_classes(self) -> dict[str, tuple[SourceFile, ast.ClassDef]]:
        found = {}
        for source in self.app_files:
            for node in ast.walk(source.tree):
                if isinstance(node, ast.ClassDef) and any(last_name(b) == "BaseSettings" for b in node.bases):
                    found[node.name] = (source, node)
        return found

    def module_alias(self, name: str) -> tuple[SourceFile, ast.AST] | None:
        """A module-level `Name = <annotation>` in app code, such as `PatientId = Annotated[str, ...]`."""
        for source in self.app_files:
            for node in source.tree.body:
                if isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id == name for t in node.targets):
                    return source, node.value
        return None
