# Python footguns

A footgun is a default, or the obvious way to write something, that quietly does the wrong
thing. Each row was set off on purpose on 2026-10-21 with Python 3.14.5, uv 0.11.18, pytest
9.1.1, SQLAlchemy 2.1.5, psycopg 3.3.6 and Postgres 18.4, and its fix was run too unless the
row says "fix not run". After any upgrade, rerun the checks. HOLDS means the row still
applies. GONE means a version changed it, so fix the row.

On uv 0.11.18, `uv init` makes a flat app. It writes `main.py` at the root and a
`pyproject.toml` with no `[build-system]`, so the project itself is never installed. uv 0.12.0
changed the default to a packaged `src/<name>/` layout with a `uv_build` build system, and
`uv init --no-package` brings the flat layout back
([uv 0.12.0 release notes](https://github.com/astral-sh/uv/releases/tag/0.12.0)). The check
prints which layout it got.

    uv run ~/.claude/skills/tr-spec/footguns/checks/python.py

Start here. These ten bite most often: `pytest-path`, `test-db-leaks`, `now-local-time`, `naive-aware-compare`, `float-cents`, `round-half-even`, `env-bool-string`, `get-or-default`, `except-hides-bug`, `uv-pip-drift`.

## Time

| Check | Agent writes | What happens | Do this instead | Source |
|---|---|---|---|---|
| now-local-time | `datetime.now()` and `date.today()` for "now" and "today" | Both return naive server-local values. `datetime.now()` under TZ=America/New_York read 4.0 h behind TZ=UTC, and at one moment `date.today()` gave 2026-10-22 under UTC+14 and 2026-10-21 under UTC-11. | `datetime.now(UTC)`, which matched across zones. For a user's today, `datetime.now(ZoneInfo(user_tz)).date()` gave one date under all four server zones. | [datetime.now](https://docs.python.org/3.14/library/datetime.html#datetime.datetime.now), [date.today](https://docs.python.org/3.14/library/datetime.html#datetime.date.today) |
| utcnow-naive | `datetime.utcnow()` | A naive value plus a DeprecationWarning. Methods treat naive values as local time, so under TZ=America/New_York its `.timestamp()` was off by 14400 s. | `datetime.now(UTC)`, whose `.timestamp()` was off by 0 s | [datetime.utcnow](https://docs.python.org/3.14/library/datetime.html#datetime.datetime.utcnow) |
| naive-aware-compare | `if token.expires_at < datetime.now():` with `expires_at` loaded aware from the database | For the same instant, `naive == aware` returned False with no error. `<` raised `TypeError: can't compare offset-naive and offset-aware datetimes`, far from where the naive value was made. | Keep every value aware with `datetime.now(UTC)`. Two aware values for the same instant compared equal. | [datetime objects](https://docs.python.org/3.14/library/datetime.html#datetime-objects) |
| timedelta-seconds | `if (now - created).seconds > 3600:` for token expiry | `.seconds` drops whole days. A token 2 days 30 min old gave 1800, so it never expired, and a negative delta gave 84600. | `(now - created).total_seconds()`, which gave 174600 | [timedelta.seconds](https://docs.python.org/3.14/library/datetime.html#datetime.timedelta.seconds) |

## Money

| Check | Agent writes | What happens | Do this instead | Source |
|---|---|---|---|---|
| float-cents | `cents = int(price * 100)` or `round(total, 2)` on floats | `int(19.99 * 100)` gave 1998, `round(2.675, 2)` gave 2.67, and `0.1 + 0.2` gave 0.30000000000000004. | Build money as `Decimal` from strings. `int(Decimal("19.99") * 100)` gave 1999 and `Decimal("2.675").quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)` gave 2.68. | [round()](https://docs.python.org/3.14/builtins/functions.html#round), [Floating-point arithmetic](https://docs.python.org/3.14/tutorial/floatingpoint.html#tut-fp-issues) |
| round-half-even | `round(x, 2)`, or `amount.quantize(Decimal("0.01"))` with no `rounding=` | Both round a tie to the even neighbor. `round(0.125, 2)` gave 0.12, `round(2.5)` gave 2, and the quantize gave 0.12. | Pass `rounding=ROUND_HALF_UP`, or the mode the business rule names, to every `quantize`, which gave 0.13. A `getcontext().rounding` set at startup did not reach a `ThreadPoolExecutor` thread, which still gave 0.12. | [round()](https://docs.python.org/3.14/builtins/functions.html#round), [DefaultContext](https://docs.python.org/3.14/library/decimal.html#decimal.DefaultContext), [Working with threads](https://docs.python.org/3.14/library/decimal.html#working-with-threads) |
| decimal-from-float | `Decimal(json.loads(body)["amount"])` | `json.loads` returns a float and `Decimal` keeps its binary error, so 2.675 became 2.67499999999999982236431605997495353221893310546875 and rounded HALF_UP to 2.67. | `json.loads(body, parse_float=Decimal)`, which rounded to 2.68 | [Decimal quick-start](https://docs.python.org/3.14/library/decimal.html#quick-start-tutorial), [json.loads](https://docs.python.org/3.14/library/json.html#json.loads) |

## Values, defaults and config

| Check | Agent writes | What happens | Do this instead | Source |
|---|---|---|---|---|
| get-or-default | `discount = body.get("discount") or 10` | 0 is falsy, so `{"discount": 0}` became 10 and `{"limit": 0}` became 20. | `v = body.get("discount")`, then `10 if v is None else v`, which kept 0 | [Boolean operations](https://docs.python.org/3.14/builtins/stdtypes.html#boolean-operations-and-or-not), [Truth value testing](https://docs.python.org/3.14/builtins/stdtypes.html#truth-value-testing) |
| env-bool-string | `DEBUG = bool(os.getenv("DEBUG", "false"))` or `if os.getenv("DEBUG"):` | Env values are strings, and any non-empty string is true. `DEBUG=false` gave True and `DEBUG=0` passed the `if`. | `os.getenv("DEBUG", "").strip().lower() in {"1", "true", "yes", "on"}`, which gave False | [os.getenv](https://docs.python.org/3.14/library/os.html#os.getenv), [Truth value testing](https://docs.python.org/3.14/builtins/stdtypes.html#truth-value-testing) |
| str-enum-format | `class Status(str, Enum)`, then `f"{status}"` or `str(status)` in a log line, URL, cache key or text column | Since 3.11 these give the class and member name. They gave `Status.DRAFT`, while `json.dumps` gave `"draft"` and `status == "draft"` was True. | `class Status(StrEnum)`, which gave `draft` from both | [What's New in 3.11, enum](https://docs.python.org/3.14/whatsnew/3.11.html#whatsnew311-enum), [StrEnum](https://docs.python.org/3.14/library/enum.html#enum.StrEnum) |
| mutable-default-arg | `def add_tag(tag, tags=[])` or `def log_event(name, at=datetime.now(UTC))` | Defaults are built once, when `def` runs. The second `add_tag` call returned `['rush', 'gift']`, and two `log_event` calls 10 ms apart got the same time. | Default to `None` and build the value in the body. That returned `['gift']` and two different times. | [Default argument values](https://docs.python.org/3.14/tutorial/controlflow.html#default-argument-values), [Programming FAQ](https://docs.python.org/3.14/faq/programming.html#why-are-default-values-shared-between-objects) |
| shallow-copy-nested | `order = DEFAULTS.copy()`, `dict(DEFAULTS)` or `{**DEFAULTS}`, then `order["tags"].append("rush")` | Each copy shares the nested list. The second order had tags `['rush', 'rush']` and the module-level `DEFAULTS` held both, so every later order starts with them. | `copy.deepcopy(DEFAULTS)`, which gave `['rush']` | [copy](https://docs.python.org/3.14/library/copy.html#module-copy), [dict.copy](https://docs.python.org/3.14/builtins/stdtypes.html#dict.copy) |
| zip-truncates | `for user_id, row in zip(ids, rows):` | It stops at the shorter list with no error. 3 ids and 2 rows gave 2 pairs, and id 103 was skipped. | `zip(ids, rows, strict=True)`, which raised `ValueError: zip() argument 2 is shorter than argument 1` | [zip()](https://docs.python.org/3.14/builtins/functions.html#zip) |

## Errors and logging

| Check | Agent writes | What happens | Do this instead | Source |
|---|---|---|---|---|
| except-hides-bug | `try: ... except Exception: return None` around a lookup | Every bug inside becomes the fallback. A `.strp()` typo returned None for every coupon. | Catch only what you expect, such as `except KeyError:`, around only the line that raises it. The typo then raised `AttributeError`. | [Handling exceptions](https://docs.python.org/3.14/tutorial/errors.html#handling-exceptions) |
| logging-info-dropped | `log = logging.getLogger(__name__)` and `log.info(...)` with no logging setup | The default level is WARNING. `log.info("charged order 42")` printed nothing while `log.warning` printed. | Call `logging.basicConfig(level=logging.INFO)` once at startup, which printed `INFO:app:charged order 42` | [Logging HOWTO](https://docs.python.org/3.14/howto/logging.html#when-to-use-logging) |

## Untrusted input and tokens

| Check | Agent writes | What happens | Do this instead | Source |
|---|---|---|---|---|
| strip-charset | `token = header.lstrip("Bearer ")` or `name.rstrip(".json")` | The argument is a set of characters, not a prefix. The JWT lost its leading `e` (`yJhbGci...`) and `"version.json"` became `"versi"`. | `header.removeprefix("Bearer ")` and `name.removesuffix(".json")` | [str.lstrip](https://docs.python.org/3.14/builtins/stdtypes.html#str.lstrip) |
| re-match-prefix | `if re.match(r"^[a-z0-9_]+$", username):` to validate input | `re.match` anchors only at the start, and `$` also matches before a final newline. `re.match(r"[a-z0-9_]+", "bob; rm -rf /")` matched and `"bob\n"` passed the `^...$` pattern. | `re.fullmatch(r"[a-z0-9_]+", username)`, which rejected both | [search() vs. match()](https://docs.python.org/3.14/library/re.html#search-vs-match), [re.fullmatch](https://docs.python.org/3.14/library/re.html#re.fullmatch) |
| path-join-absolute | `os.path.join(UPLOAD_DIR, filename)` or `UPLOAD_DIR / filename` with a client-supplied name | An absolute name replaces the base, so both gave `/etc/passwd`, and `../../etc/passwd` resolved outside the folder. | `p = (UPLOAD_DIR / name).resolve()` and reject unless `p.is_relative_to(UPLOAD_DIR.resolve())`. Both bad names were rejected and `avatar.png` was kept. | [os.path.join](https://docs.python.org/3.14/library/os.path.html#os.path.join), [pathlib operators](https://docs.python.org/3.14/library/pathlib.html#operators) |
| random-token | `f"{random.getrandbits(128):032x}"`, `random.choices(...)` or `random.randint(...)` for a reset token or code | The `random` generator is predictable. From 156 observed `getrandbits(128)` tokens the check rebuilt its state and predicted the next token exactly. | `secrets.token_hex(16)` or `secrets.token_urlsafe(32)`. The same attack on `secrets.token_hex` failed. | [random](https://docs.python.org/3.14/library/random.html#module-random), [secrets](https://docs.python.org/3.14/library/secrets.html#secrets.token_urlsafe) |

## uv

| Check | Agent writes | What happens | Do this instead | Source |
|---|---|---|---|---|
| pytest-path | A flat `uv init` project with an `app/` package and `from app.main import app` in tests, run with `uv run pytest` | Collection fails with `ModuleNotFoundError: No module named 'app'`. The project has no build system, so it is not installed, and the `pytest` command does not add the current folder to `sys.path`. | `pythonpath = ["."]` under `[tool.pytest.ini_options]` in pyproject.toml | [pytest vs. python -m pytest](https://docs.pytest.org/en/stable/explanation/pythonpath.html#invoking-pytest-versus-python-m-pytest), [uv editable installation](https://docs.astral.sh/uv/concepts/projects/sync/#editable-installation) |
| uv-pip-drift | `uv pip install six` to fix a missing import | The import worked under `uv run`, then `uv sync --locked` removed six and it failed. A CI or Docker build never has it. | `uv add six`, which survived `uv sync --locked` | [Handling of extraneous packages](https://docs.astral.sh/uv/concepts/projects/sync/#handling-of-extraneous-packages) |
| uv-run-no-dotenv | A `.env` file read with `os.getenv("DATABASE_URL", "postgresql:///app_dev")`, started with `uv run` | `uv run` does not load `.env`. With `.env` set to `app_test`, the code used `postgresql:///app_dev` and raised nothing. | `uv run --env-file .env ...`, which gave `postgresql:///app_test` | [Environment variable files](https://docs.astral.sh/uv/concepts/configuration-files/#environment-variable-files) |
| dev-group-import | `uv add --dev httpx`, then `import httpx` in app code | It works under `uv run`. After `uv sync --locked --no-dev`, as a production image runs it, startup failed with `ModuleNotFoundError: No module named 'httpx'`. | `uv add httpx` for anything app code imports. It then started under `--no-dev`. | [Default groups](https://docs.astral.sh/uv/concepts/projects/dependencies/#default-groups) |
| sync-frozen-stale | `RUN uv sync --frozen`, or plain `uv sync`, in Docker or CI after a hand edit to `pyproject.toml` | `--frozen` exited 0 and installed nothing for the new `attrs`. Plain `uv sync` rewrote `uv.lock` instead of failing. | `uv sync --locked`, which exited 1 with "The lockfile at `uv.lock` needs to be updated" | [Automatic lock and sync](https://docs.astral.sh/uv/concepts/projects/sync/#automatic-lock-and-sync) |

## pytest and mock

| Check | Agent writes | What happens | Do this instead | Source |
|---|---|---|---|---|
| test-db-leaks | A `db` fixture that yields `Session(engine)` per test, with app code that calls `commit()` | Committed rows outlive the test. The suite gave `1 failed, 1 passed`, and the failing test passed alone, so the report blamed the wrong test. | Bind the session to an outer transaction with `Session(bind=conn, join_transaction_mode="create_savepoint")` and roll it back in teardown. Two runs gave `2 passed` and left 0 rows. | [Joining a Session into an external transaction](https://docs.sqlalchemy.org/en/21/orm/session_transaction.html#joining-a-session-into-an-external-transaction-such-as-for-test-suites) |
| mock-patch-target | `mock.patch("app.email.send")` while `app/orders.py` did `from app.email import send` | The mock got 0 calls, the real `send` ran, and the test passed. | Patch where the name is looked up. `mock.patch("app.orders.send")` got 1 call and 0 real sends. | [Where to patch](https://docs.python.org/3.14/library/unittest.mock.html#where-to-patch) |
| setenv-after-import | `monkeypatch.setenv("DATABASE_URL", ...)` in a test, with `DATABASE_URL = os.getenv(...)` at module level in `app/config.py` | The module read the variable at import, before the test ran, so the code used `postgresql:///app_dev`, the dev database, and the test passed. | Read the setting inside a function at use time, or set test variables at the top of `tests/conftest.py`. Both gave `postgresql:///app_test`. | [More on modules](https://docs.python.org/3.14/tutorial/modules.html#more-on-modules) |
| raises-too-broad | `with pytest.raises(Exception):` | It passes on any error. Around a `.strp()` typo the test gave `1 passed`. | Name the type and message, `pytest.raises(ValueError, match="invalid literal")`, which gave `1 failed` and showed the `AttributeError` | [pytest.raises](https://docs.pytest.org/en/stable/reference/reference.html#pytest.raises) |
| code-after-raise | More asserts inside `with pytest.raises(...)`, after the call that raises | Lines after the raise never run. `assert parse_qty("2") == 3` inside the block gave `1 passed`. | Keep only the raising call in the block and assert after it. The same assert then gave `1 failed`. | [pytest.raises](https://docs.pytest.org/en/stable/reference/reference.html#pytest.raises) |
| pytest-not-strict | The default pytest config | A misspelled mark (`@pytest.mark.skip_if`) only warned and the test ran, and an `xfail` test that passed was XPASS with exit 0. | `strict = true` under `[tool.pytest.ini_options]` (pytest 9.0 and later). The typo became a collection error (exit 2) and the XPASS failed the run (exit 1). | [Strict mode](https://docs.pytest.org/en/stable/explanation/goodpractices.html#strict-mode), [strict](https://docs.pytest.org/en/stable/reference/reference.html#confval-strict) |
| uncollected-tests | A test named `check_total_includes_tax`, or a file named `users_tests.py` | pytest collects only `test_*` functions in `test_*.py` or `*_test.py` files. Two failing tests never ran and the run reported `1 passed`. | Name them `test_*` and compare `pytest --collect-only -q` with the count you expect. Renamed, it collected 3 and reported `2 failed, 1 passed`. | [Test discovery](https://docs.pytest.org/en/stable/explanation/goodpractices.html#test-discovery) |
