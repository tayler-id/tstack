"""Rules for rows in footguns/fastapi-pydantic.md."""

import ast
import re

from project import Project, SourceFile, dotted, is_const, kw, last_name, unwrap_annotated, walk_no_nested
from registry import rule

URL_FIELD = re.compile(r"(url|dsn|secret|password|token|api_key)$", re.I)
CURL_DATA = re.compile(r"\s(-d|--data(-raw|-binary)?)[\s'\"=]")
FASTAPI_HTTPEXCEPTION_MODULES = ("fastapi", "fastapi.exceptions")
PARAM_MARKERS = {"Query", "Path", "Header", "Cookie", "Depends", "Security", "Form", "File"}


def is_fixture(func) -> bool:
    return any(dotted(d).split("(")[0].endswith("fixture") for d in func.decorator_list)


def settings_fields(p: Project) -> dict[str, list[tuple[str, bool]]]:
    """Settings class name to (field name, has default) pairs."""
    fields = {}
    for name, (_, node) in p.settings_classes().items():
        fields[name] = [
            (stmt.target.id, stmt.value is not None)
            for stmt in node.body
            if isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name)
        ]
    return fields


@rule("dotenv-cwd-only", "fastapi-pydantic")
def dotenv_cwd_only(p: Project):
    for source in p.app_files:
        for call in source.calls():
            env_file = kw(call, "env_file")
            if isinstance(env_file, ast.Constant) and isinstance(env_file.value, str) and not env_file.value.startswith("/"):
                yield source.rel, call.lineno, f"`env_file=\"{env_file.value}\"` is read from the working directory, not the project"
            elif last_name(call) == "load_dotenv" and (not call.args or isinstance(call.args[0], ast.Constant)):
                yield source.rel, call.lineno, "`load_dotenv()` searches from the working directory"
    for name, (source, node) in p.settings_classes().items():
        for stmt in node.body:
            if isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name) and stmt.value is not None and URL_FIELD.search(stmt.target.id):
                yield source.rel, stmt.lineno, f"`{stmt.target.id}` has a default, so a missing .env quietly uses it"


@rule("shell-env-beats-dotenv", "fastapi-pydantic")
def shell_env_beats_dotenv(p: Project):
    required = {
        name: [f for f, has_default in fields if not has_default and URL_FIELD.search(f)]
        for name, fields in settings_fields(p).items()
    }
    for source in p.test_files:
        for call in source.calls():
            env_file = kw(call, "_env_file")
            if last_name(call) == "load_dotenv":
                yield source.rel, call.lineno, "tests load a .env file, and an exported shell variable still wins"
            elif isinstance(env_file, ast.Constant) and isinstance(env_file.value, str):
                yield source.rel, call.lineno, f"tests read `{env_file.value}`, and an exported shell variable still wins"
            elif last_name(call) in required:
                func = source.enclosing_function(call)
                # A test that deletes the variable first is checking what happens without it.
                deleted = {
                    str(n.args[0].value).lower()
                    for n in ast.walk(func or source.tree)
                    if isinstance(n, ast.Call) and last_name(n) == "delenv" and n.args and isinstance(n.args[0], ast.Constant)
                }
                missing = [f for f in required[last_name(call)] if kw(call, f) is None and f.lower() not in deleted]
                if missing:
                    yield source.rel, call.lineno, f"tests build `{last_name(call)}` without passing `{missing[0]}` in code, so the shell decides which database they hit"


@rule("lru-settings-stale", "fastapi-pydantic")
def lru_settings_stale(p: Project):
    classes = set(p.settings_classes())
    getters = set()
    for source in p.app_files:
        for func in source.functions():
            cached = any(last_name(d) in ("lru_cache", "cache") for d in func.decorator_list)
            if cached and any(isinstance(n, ast.Call) and last_name(n) in classes for n in ast.walk(func)):
                getters.add(func.name)
    if not getters:
        return
    keys = {f.upper() for fields in settings_fields(p).values() for f, _ in fields}
    for source in p.test_files:
        if "cache_clear" in source.text:
            continue
        for node in ast.walk(source.tree):
            key = None
            if isinstance(node, ast.Call) and last_name(node) == "setenv" and node.args and isinstance(node.args[0], ast.Constant):
                key = node.args[0].value
            elif isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Subscript) and dotted(node.targets[0].value).endswith("environ"):
                sub = node.targets[0].slice
                key = sub.value if isinstance(sub, ast.Constant) else None
            if isinstance(key, str) and key.upper() in keys:
                yield source.rel, node.lineno, f"a test changes `{key}` but never calls `{sorted(getters)[0]}.cache_clear()`, so the cached settings win"


@rule("override-key-mismatch", "fastapi-pydantic")
def override_key_mismatch(p: Project):
    depended = set()
    for source in p.app_files:
        for call in source.calls():
            if last_name(call) in ("Depends", "Security") and call.args:
                depended.add(last_name(call.args[0]))
    for source in p.test_files:
        for node in ast.walk(source.tree):
            if isinstance(node, ast.Assign):
                target = node.targets[0]
                if isinstance(target, ast.Subscript) and dotted(target.value).endswith("dependency_overrides"):
                    key = last_name(target.slice)
                    if key and key not in depended:
                        yield source.rel, node.lineno, f"the override is keyed on `{key}`, which no `Depends(...)` uses, so it never applies"


@rule("commit-after-yield", "fastapi-pydantic")
def commit_after_yield(p: Project):
    for source in p.app_files:
        for func in source.functions():
            yields = [n.lineno for n in walk_no_nested(func) if isinstance(n, ast.Yield)]
            if not yields:
                continue
            for node in walk_no_nested(func):
                if isinstance(node, ast.Call) and last_name(node) == "commit" and node.lineno > min(yields):
                    yield source.rel, node.lineno, "the dependency commits after `yield`, which runs after the response is sent"


@rule("async-blocking", "fastapi-pydantic")
def async_blocking(p: Project):
    if any(last_name(c) in ("create_async_engine", "AsyncSession", "async_sessionmaker") for f in p.app_files for c in f.calls()):
        return
    for source, func, deco, method in p.routes():
        if isinstance(func, ast.AsyncFunctionDef):
            yield source.rel, func.lineno, f"`async def {func.name}` runs on the event loop, so sync database calls block every request"


@rule("on-event-ignored", "fastapi-pydantic")
def on_event_ignored(p: Project):
    for source in p.app_files:
        for func in source.functions():
            for deco in func.decorator_list:
                if isinstance(deco, ast.Call) and last_name(deco) == "on_event":
                    yield source.rel, deco.lineno, "`@app.on_event` is skipped when the app has a lifespan"
        for call in source.calls():
            if last_name(call) == "add_event_handler":
                yield source.rel, call.lineno, "`add_event_handler` is skipped when the app has a lifespan"


def in_with(call: ast.Call) -> bool:
    parent = getattr(call, "parent", None)
    return isinstance(parent, ast.withitem) and parent.context_expr is call


@rule("lifespan-skipped-in-tests", "fastapi-pydantic")
def lifespan_skipped_in_tests(p: Project):
    for source in p.test_files:
        for call in source.calls():
            if last_name(call) == "TestClient" and not in_with(call):
                yield source.rel, call.lineno, "`TestClient(app)` outside `with` never runs the lifespan"
            elif last_name(call) == "ASGITransport":
                yield source.rel, call.lineno, "`ASGITransport` never runs the lifespan"


@rule("overrides-leak", "fastapi-pydantic")
def overrides_leak(p: Project):
    for source in p.test_files:
        for node in ast.walk(source.tree):
            if not isinstance(node, ast.Assign):
                continue
            target = node.targets[0]
            if not (isinstance(target, ast.Subscript) and dotted(target.value).endswith("dependency_overrides")):
                continue
            func = source.enclosing_function(node)
            cleared = func is not None and is_fixture(func) and any(
                isinstance(n, ast.Call) and last_name(n) in ("clear", "pop") and dotted(n.func).endswith("dependency_overrides." + last_name(n))
                for n in ast.walk(func)
            )
            if not cleared:
                yield source.rel, node.lineno, "a dependency override is set outside a fixture that clears it, so it leaks into later tests"


@rule("slash-redirect-307", "fastapi-pydantic")
def slash_redirect_307(p: Project):
    for source in p.app_files:
        for call in source.calls():
            if last_name(call) == "FastAPI" and not is_const(kw(call, "redirect_slashes"), False):
                yield source.rel, call.lineno, "`FastAPI()` redirects a wrong trailing slash with a 307 instead of a 404"
    for source in p.py_files:
        for call in source.calls():
            if last_name(call) == "TestClient" and not is_const(kw(call, "follow_redirects"), False):
                yield source.rel, call.lineno, "`TestClient` follows redirects by default, so a 307 looks like success"


def joined_commands(source: SourceFile):
    """Lines with backslash continuations joined, each with its first line number."""
    start, parts = None, []
    for number, line in enumerate(source.lines, 1):
        if start is None:
            start = number
        if line.rstrip().endswith("\\"):
            parts.append(line.rstrip()[:-1])
            continue
        parts.append(line)
        yield start, " ".join(parts)
        start, parts = None, []


@rule("content-type-422", "fastapi-pydantic")
def content_type_422(p: Project):
    for source in p.py_files:
        for call in source.calls():
            if last_name(call) in ("post", "put", "patch") and isinstance(call.func, ast.Attribute):
                body = kw(call, "content") or kw(call, "data")
                if body is not None and kw(call, "headers") is None:
                    yield source.rel, call.lineno, "a body sent with `content=` or `data=` and no headers has no JSON content type"
    for source in p.text_files:
        if source.tree is not None:
            continue
        for number, line in joined_commands(source):
            if "curl" in line and CURL_DATA.search(line + " ") and not re.search(r"content-type:\s*application/json", line, re.I):
                yield source.rel, number, "`curl -d` sends form encoding unless the command sets `Content-Type: application/json`"


def fastapi_httpexception_names(source: SourceFile) -> set[str]:
    names = set()
    for node in ast.walk(source.tree):
        if isinstance(node, ast.ImportFrom) and node.module in FASTAPI_HTTPEXCEPTION_MODULES:
            for alias in node.names:
                if alias.name == "HTTPException":
                    names.add(alias.asname or alias.name)
    return names


@rule("handler-wrong-httpexception", "fastapi-pydantic")
def handler_wrong_httpexception(p: Project):
    for source in p.app_files:
        local = fastapi_httpexception_names(source)
        for call in source.calls():
            if last_name(call) not in ("exception_handler", "add_exception_handler") or not call.args:
                continue
            target = dotted(call.args[0])
            if target in local or target in ("fastapi.HTTPException", "fastapi.exceptions.HTTPException"):
                yield source.rel, call.lineno, "the handler is registered on FastAPI's `HTTPException`, so 404s for unknown paths and 405s skip it"


@rule("broad-except-500", "fastapi-pydantic")
def broad_except_500(p: Project):
    route_funcs = {id(func) for _, func, _, _ in p.routes()}
    for source in p.app_files:
        for node in ast.walk(source.tree):
            if not isinstance(node, ast.Try):
                continue
            passed_http = False
            for handler in node.handlers:
                caught = dotted(handler.type) if handler.type is not None else ""
                if caught.endswith("HTTPException"):
                    passed_http = True
                if caught not in ("", "Exception", "BaseException"):
                    continue
                raises_http = any(
                    isinstance(n, ast.Raise) and isinstance(n.exc, ast.Call) and last_name(n.exc) == "HTTPException"
                    for n in ast.walk(handler)
                )
                func = source.enclosing_function(node)
                if raises_http and not passed_http:
                    yield source.rel, handler.lineno, "a broad `except` turns every `HTTPException`, including 404s, into a 500"
                elif func is not None and id(func) in route_funcs:
                    yield source.rel, handler.lineno, "a route catches every exception, which is the 500 handler's job"


def request_models(p: Project):
    """(model name, used as body) for models that routes take as input."""
    models = p.model_classes()
    found = {}
    for source, func, deco, method in p.routes():
        for arg in [*func.args.args, *func.args.kwonlyargs]:
            if arg.annotation is None:
                continue
            base, extra = unwrap_annotated(arg.annotation)
            name = last_name(base)
            if name in models:
                is_body = not any(last_name(e) in PARAM_MARKERS for e in extra)
                found[name] = found.get(name, False) or is_body
    return models, found


def model_config(models, name: str, seen=None) -> dict[str, ast.AST]:
    """The model_config keywords for a model, merged with its local bases."""
    seen = seen or set()
    if name in seen or name not in models:
        return {}
    seen.add(name)
    source, node = models[name]
    merged = {}
    for base in node.bases:
        merged.update(model_config(models, last_name(base), seen))
    for stmt in node.body:
        if isinstance(stmt, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "model_config" for t in stmt.targets):
            value = stmt.value
            if isinstance(value, ast.Call):
                merged.update({k.arg: k.value for k in value.keywords if k.arg})
            elif isinstance(value, ast.Dict):
                merged.update({k.value: v for k, v in zip(value.keys, value.values) if isinstance(k, ast.Constant)})
    return merged


def model_fields(models, name: str):
    source, node = models[name]
    for stmt in node.body:
        if isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name) and stmt.target.id != "model_config":
            yield source, stmt


def annotation_text(p: Project, source: SourceFile, annotation: ast.AST) -> str:
    """The annotation's source, with a module-level alias such as `PatientId` expanded once."""
    base, _ = unwrap_annotated(annotation)
    if isinstance(base, ast.Name):
        alias = p.module_alias(base.id)
        if alias:
            return source.segment(annotation) + " " + alias[0].segment(alias[1])
    return source.segment(annotation)


@rule("extra-ignored", "fastapi-pydantic")
def extra_ignored(p: Project):
    models, used = request_models(p)
    for name in sorted(used):
        extra = model_config(models, name).get("extra")
        if not (isinstance(extra, ast.Constant) and extra.value == "forbid"):
            source, node = models[name]
            yield source.rel, node.lineno, f"`{name}` drops unknown fields without an error"


@rule("blank-string", "fastapi-pydantic")
def blank_string(p: Project):
    models, used = request_models(p)
    for name in sorted(used):
        source, node = models[name]
        config = model_config(models, name)
        if not is_const(config.get("str_strip_whitespace"), True):
            yield source.rel, node.lineno, f"`{name}` doesn't strip whitespace, so `\"   \"` passes as a value"
        for field_source, stmt in model_fields(models, name):
            text = annotation_text(p, field_source, stmt.annotation)
            base, _ = unwrap_annotated(stmt.annotation)
            alias = p.module_alias(base.id) if isinstance(base, ast.Name) else None
            is_str = last_name(base) == "str" or (alias is not None and "str" in alias[0].segment(alias[1]))
            optional = "None" in text or "Optional" in text
            default = field_source.segment(stmt.value) if stmt.value is not None else ""
            if is_str and not optional and "min_length" not in text + default:
                yield field_source.rel, stmt.lineno, f"`{name}.{stmt.target.id}` accepts an empty string"


@rule("lax-coercion", "fastapi-pydantic")
def lax_coercion(p: Project):
    models, used = request_models(p)
    for name in sorted(n for n, is_body in used.items() if is_body):
        if is_const(model_config(models, name).get("strict"), True):
            continue
        for source, stmt in model_fields(models, name):
            base, extra = unwrap_annotated(stmt.annotation)
            strict_field = any("strict=True" in source.segment(e) for e in extra) or (
                stmt.value is not None and "strict=True" in source.segment(stmt.value)
            )
            if last_name(base) in ("int", "bool", "float") and not strict_field:
                yield source.rel, stmt.lineno, f"`{name}.{stmt.target.id}: {last_name(base)}` coerces `\"5\"` and `true` instead of rejecting them"


@rule("post-200", "fastapi-pydantic")
def post_200(p: Project):
    for source, func, deco, method in p.routes():
        if method == "post" and kw(deco, "status_code") is None:
            yield source.rel, deco.lineno, f"POST route `{func.name}` has no `status_code`, so it returns 200. Write 201 for a create, or 200 to mark an action"


@rule("no-response-model", "fastapi-pydantic")
def no_response_model(p: Project):
    for source, func, deco, method in p.routes():
        if func.returns is None and kw(deco, "response_model") is None:
            yield source.rel, func.lineno, f"route `{func.name}` has no return type or `response_model`, so whatever it returns is sent"
