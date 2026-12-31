# /// script
# requires-python = ">=3.12"
# dependencies = ["psycopg[binary]"]
# ///
"""Rerun every entry in footguns/python.md on this machine.

Each check sets off one footgun on purpose and then runs its fix. HOLDS means the footgun still
happens and the fix still works. GONE means a version changed it, so python.md needs updating.
The language checks run in this interpreter or in a fresh one with TZ set. The uv and pytest
checks run against throwaway `uv init` projects, the way an agent would. test-db-leaks needs a
local Postgres where you can create a database; it makes a scratch database and drops it.

Run: uv run ~/.claude/skills/tr-spec/footguns/checks/python.py
"""
import concurrent.futures
import copy
import datetime as dt
import json
import os
import random
import re
import secrets
import subprocess
import sys
import tempfile
import textwrap
import time
from datetime import UTC
from decimal import ROUND_HALF_UP, Decimal, getcontext
from enum import Enum, StrEnum
from pathlib import Path

import psycopg

DB = f"footgun_py_{os.getpid()}"
ENV = {k: v for k, v in os.environ.items()
       if k not in ("VIRTUAL_ENV", "PYTHONPATH", "PYTHONHOME", "DATABASE_URL", "UV_ENV_FILE")}
statuses = []


def check(name, fn):
    try:
        holds, seen = fn()
        status = "SKIP " if holds is None else "HOLDS" if holds else "GONE "
    except Exception as e:
        status, seen = "ERROR", f"{type(e).__name__}: {str(e).strip().splitlines()[0][:110]}"
    statuses.append(status)
    print(f"{status}  {name:<22} {seen}")


def py(code, tz="UTC"):
    r = subprocess.run([sys.executable, "-I", "-c", code], capture_output=True, text=True,
                       env={**ENV, "TZ": tz})
    return r.stdout.strip(), r.stderr.strip()


def sh(cwd, *args, env=None):
    return subprocess.run(args, cwd=cwd, capture_output=True, text=True, env={**ENV, **(env or {})})


def uv_project(parent, name):
    d = Path(parent) / name
    d.mkdir()
    sh(d, "uv", "init", "--quiet", "--name", name)
    return d


# ---------- time ----------

def now_local_time():
    code = textwrap.dedent("""
        import datetime as d, json, zoneinfo
        print(json.dumps([d.datetime.now().isoformat(), d.datetime.now(d.UTC).isoformat(),
                          d.date.today().isoformat(),
                          d.datetime.now(zoneinfo.ZoneInfo("America/New_York")).date().isoformat()]))
    """)
    out = {tz: json.loads(py(code, tz)[0]) for tz in
           ("UTC", "America/New_York", "Pacific/Kiritimati", "Pacific/Pago_Pago")}
    naive = lambda tz: dt.datetime.fromisoformat(out[tz][0])
    aware = lambda tz: dt.datetime.fromisoformat(out[tz][1])
    hours = round((naive("America/New_York") - naive("UTC")).total_seconds() / 3600, 1)
    today_hi, today_lo = out["Pacific/Kiritimati"][2], out["Pacific/Pago_Pago"][2]
    aware_gap = abs((aware("America/New_York") - aware("UTC")).total_seconds())
    user_dates = {v[3] for v in out.values()}
    holds = hours != 0 and today_hi != today_lo and aware_gap < 5 and len(user_dates) == 1
    return holds, (f"datetime.now() under TZ=America/New_York vs TZ=UTC differed by {hours} h; "
                   f"date.today() gave {today_hi} under UTC+14 and {today_lo} under UTC-11; "
                   f"now(UTC) gap {aware_gap:.1f} s; now(ZoneInfo).date() same in all 4 zones: {len(user_dates) == 1}")


def utcnow_naive():
    code = textwrap.dedent("""
        import datetime as d, time, warnings
        with warnings.catch_warnings(record=True) as w:
            warnings.simplefilter("always")
            u = d.datetime.utcnow()
        t = time.time()
        print(u.tzinfo is None, any("utcnow" in str(x.message) for x in w),
              round(u.timestamp() - t), round(d.datetime.now(d.UTC).timestamp() - t))
    """)
    naive, warned, off, fixed_off = py(code, "America/New_York")[0].split()
    holds = naive == "True" and warned == "True" and off != "0" and fixed_off == "0"
    return holds, (f"tzinfo is None: {naive}, DeprecationWarning: {warned}, under TZ=America/New_York "
                   f".timestamp() was off by {off} s; now(UTC).timestamp() off by {fixed_off} s")


def naive_aware_compare():
    stored = dt.datetime(2026, 7, 1, 12, tzinfo=UTC)
    naive = dt.datetime(2026, 7, 1, 12)
    equal = naive == stored
    try:
        naive < stored
        lt = "no error"
    except TypeError as e:
        lt = f"TypeError: {e}"
    fixed = naive.replace(tzinfo=UTC) == stored
    return (not equal and lt.startswith("TypeError") and fixed,
            f"same instant naive == aware gave {equal}; < raised {lt}; both aware == gave {fixed}")


def timedelta_seconds():
    created = dt.datetime(2026, 10, 19, 9, 0, tzinfo=UTC)
    now = dt.datetime(2026, 10, 21, 9, 30, tzinfo=UTC)
    age = now - created
    neg = (created - now).seconds
    expired_bug = age.seconds > 3600
    expired_fix = age.total_seconds() > 3600
    return (age.seconds == 1800 and not expired_bug and expired_fix,
            f"token 2 days 30 min old: .seconds={age.seconds}, so expired={expired_bug}; "
            f"negative delta .seconds={neg}; total_seconds()={age.total_seconds():.0f}, expired={expired_fix}")


# ---------- money and numbers ----------

def float_cents():
    cents = int(19.99 * 100)
    r = round(2.675, 2)
    s = 0.1 + 0.2
    fixed_cents = int(Decimal("19.99") * 100)
    fixed_r = Decimal("2.675").quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    return (cents == 1998 and r == 2.67 and fixed_cents == 1999 and fixed_r == Decimal("2.68"),
            f"int(19.99 * 100)={cents}, round(2.675, 2)={r}, 0.1 + 0.2={s}; "
            f"Decimal('19.99') gives {fixed_cents} cents and {fixed_r}")


def round_half_even():
    a, b = round(0.125, 2), round(2.5)
    q = Decimal("0.125").quantize(Decimal("0.01"))
    fixed = Decimal("0.125").quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    old = getcontext().rounding
    getcontext().rounding = ROUND_HALF_UP
    try:
        with concurrent.futures.ThreadPoolExecutor(1) as ex:
            in_thread = ex.submit(lambda: Decimal("0.125").quantize(Decimal("0.01"))).result()
    finally:
        getcontext().rounding = old
    holds = a == 0.12 and b == 2 and q == Decimal("0.12") and fixed == Decimal("0.13")
    return holds, (f"round(0.125, 2)={a}, round(2.5)={b}, Decimal('0.125').quantize(Decimal('0.01'))={q}; "
                   f"with rounding=ROUND_HALF_UP {fixed}; getcontext().rounding set in main thread, "
                   f"ThreadPoolExecutor thread gave {in_thread}")


def decimal_from_float():
    body = '{"amount": 2.675}'
    amount = Decimal(json.loads(body)["amount"])
    bad = amount.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    good = json.loads(body, parse_float=Decimal)["amount"].quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    return (bad == Decimal("2.67") and good == Decimal("2.68"),
            f"Decimal(json.loads(...)['amount'])={amount}, HALF_UP to cents gave {bad}; "
            f"json.loads(..., parse_float=Decimal) gave {good}")


# ---------- values and defaults ----------

def or_default_zero():
    body = {"discount": 0, "limit": 0}
    discount = body.get("discount") or 10
    limit = body.get("limit") or 20
    v = body.get("discount")
    fixed = 10 if v is None else v
    return (discount == 10 and limit == 20 and fixed == 0,
            f'{{"discount": 0}} became discount={discount}, {{"limit": 0}} became limit={limit}; '
            f"an `is None` test kept {fixed}")


def env_bool_string():
    key = "FOOTGUN_DEBUG"
    try:
        os.environ[key] = "false"
        as_bool = bool(os.getenv(key, "false"))
        os.environ[key] = "0"
        truthy = bool(os.getenv(key))
        fixed = os.getenv(key, "").strip().lower() in {"1", "true", "yes", "on"}
    finally:
        os.environ.pop(key, None)
    return (as_bool and truthy and not fixed,
            f"DEBUG=false gave bool(...)={as_bool}; DEBUG=0 gave `if os.getenv(...)` {truthy}; "
            f"explicit parse gave {fixed}")


def str_enum_format():
    class Status(str, Enum):
        DRAFT = "draft"

    class FixedStatus(StrEnum):
        DRAFT = "draft"

    s = Status.DRAFT
    fs, st, js, eq = f"{s}", str(s), json.dumps({"status": s}), s == "draft"
    fixed = (f"{FixedStatus.DRAFT}", str(FixedStatus.DRAFT))
    return (fs == st == "Status.DRAFT" and js == '{"status": "draft"}' and eq and fixed == ("draft", "draft"),
            f"class Status(str, Enum): f-string and str() gave {fs!r}, json.dumps gave {js}, == 'draft' is {eq}; "
            f"StrEnum gave {fixed[0]!r} and {fixed[1]!r}")


def mutable_default_arg():
    def add_tag(tag, tags=[]):
        tags.append(tag)
        return tags

    def stamp(event, at=dt.datetime.now(UTC)):
        return at

    def add_tag_fixed(tag, tags=None):
        tags = [] if tags is None else tags
        tags.append(tag)
        return tags

    def stamp_fixed(event, at=None):
        return dt.datetime.now(UTC) if at is None else at

    add_tag("rush")
    second = add_tag("gift")
    t1 = stamp("a")
    time.sleep(0.01)
    t2 = stamp("b")
    add_tag_fixed("rush")
    fixed = add_tag_fixed("gift")
    f1 = stamp_fixed("a")
    time.sleep(0.01)
    f2 = stamp_fixed("b")
    return (second == ["rush", "gift"] and t1 == t2 and fixed == ["gift"] and f1 != f2,
            f"second call returned {second}; two calls 10 ms apart got the same default time: {t1 == t2}; "
            f"None defaults returned {fixed} and two different times: {f1 != f2}")


def shallow_copy_nested():
    defaults = {"status": "new", "tags": []}

    def new_order(copier):
        o = copier(defaults)
        o["tags"].append("rush")
        return o

    seconds, leaks = [], []
    for copier in (dict.copy, dict, lambda d: {**d}):
        new_order(copier)
        seconds.append(list(new_order(copier)["tags"]))
        leaks.append(list(defaults["tags"]))
        defaults["tags"].clear()
    new_order(copy.deepcopy)
    fixed = new_order(copy.deepcopy)["tags"]
    shared = all(t == ["rush", "rush"] for t in seconds + leaks)
    return (shared and fixed == ["rush"] and defaults["tags"] == [],
            f"second order from .copy(), dict() and {{**d}} had tags={seconds[0]}, and DEFAULTS held "
            f"{leaks[0]} in all 3 cases: {shared}; deepcopy gave {fixed}")


def zip_truncates():
    ids = [101, 102, 103]
    rows = ["alice", "bob"]
    pairs = list(zip(ids, rows))
    try:
        list(zip(ids, rows, strict=True))
        fixed = "no error"
    except ValueError as e:
        fixed = f"ValueError: {e}"
    return (len(pairs) == 2 and fixed.startswith("ValueError"),
            f"zip of 3 ids and 2 rows gave {pairs}, no error; strict=True raised {fixed}")


# ---------- errors and logging ----------

def except_hides_bug():
    def coupon_code(order):
        try:
            return order["coupon"].strp().upper()
        except Exception:
            return None

    def coupon_code_fixed(order):
        try:
            raw = order["coupon"]
        except KeyError:
            return None
        return raw.strp().upper()

    got = coupon_code({"coupon": " save10 "})
    try:
        coupon_code_fixed({"coupon": " save10 "})
        fixed = "no error"
    except AttributeError as e:
        fixed = f"AttributeError: {e}"
    return (got is None and fixed.startswith("AttributeError"),
            f"typo .strp() inside try/except Exception returned {got!r} for every coupon; "
            f"except KeyError raised {fixed[:60]}")


def logging_info_dropped():
    out, err = py("import logging; log = logging.getLogger('app'); "
                  "log.info('charged order 42'); log.warning('card retry')")
    _, fixed = py("import logging; logging.basicConfig(level=logging.INFO); "
                  "logging.getLogger('app').info('charged order 42')")
    return ("charged" not in out + err and "card retry" in err and "charged order 42" in fixed,
            f"stderr without config: {err!r} (the info line is gone); "
            f"with basicConfig(level=INFO): {fixed!r}")


# ---------- untrusted input ----------

def strip_charset():
    header = "Bearer eyJhbGciOiJIUzI1NiJ9"
    bad_tok = header.lstrip("Bearer ")
    bad_name = "version.json".rstrip(".json")
    tok = header.removeprefix("Bearer ")
    name = "version.json".removesuffix(".json")
    return (bad_tok == "yJhbGciOiJIUzI1NiJ9" and bad_name == "versi" and tok.startswith("eyJ") and name == "version",
            f"lstrip('Bearer ') gave {bad_tok!r}; 'version.json'.rstrip('.json') gave {bad_name!r}; "
            f"removeprefix/removesuffix gave {tok!r}, {name!r}")


def re_match_prefix():
    a = bool(re.match(r"[a-z0-9_]+", "bob; rm -rf /"))
    b = bool(re.match(r"^[a-z0-9_]+$", "bob\n"))
    fa = re.fullmatch(r"[a-z0-9_]+", "bob; rm -rf /")
    fb = re.fullmatch(r"[a-z0-9_]+", "bob\n")
    ok = re.fullmatch(r"[a-z0-9_]+", "bob")
    return (a and b and fa is None and fb is None and ok is not None,
            f"re.match accepted 'bob; rm -rf /': {a}; ^...$ accepted 'bob\\n': {b}; "
            f"re.fullmatch rejected both: {fa is None and fb is None}")


def path_join_absolute():
    with tempfile.TemporaryDirectory() as d:
        base = Path(d) / "uploads"
        base.mkdir()
        joined = os.path.join(base, "/etc/passwd")
        slashed = str(base / "/etc/passwd")
        escaped = (base / "../../etc/passwd").resolve()

        def safe(name):
            p = (base / name).resolve()
            return p if p.is_relative_to(base.resolve()) else None

        fixed = [safe("/etc/passwd"), safe("../../etc/passwd"), safe("avatar.png")]
        outside = not escaped.is_relative_to(base.resolve())
    return (joined == slashed == "/etc/passwd" and outside and fixed[0] is None and fixed[1] is None
            and fixed[2] is not None,
            f"os.path.join(UPLOAD_DIR, '/etc/passwd') gave {joined!r}, UPLOAD_DIR / it gave {slashed!r}; "
            f"'../../etc/passwd' resolved outside: "
            f"{outside}; resolve + is_relative_to rejected both, kept avatar.png: {fixed[2] is not None}")


def _untemper(y):
    y ^= y >> 18
    y ^= (y << 15) & 0xEFC60000
    t = y
    for _ in range(5):
        t = y ^ ((t << 7) & 0x9D2C5680)
    y = t & 0xFFFFFFFF
    t = y
    for _ in range(3):
        t = y ^ (t >> 11)
    return t & 0xFFFFFFFF


def _predict_next(tokens):
    words = []
    for t in tokens:
        v = int(t, 16)
        words += [(v >> (32 * i)) & 0xFFFFFFFF for i in range(4)]
    clone = random.Random()
    clone.setstate((3, tuple(_untemper(w) for w in words[-624:]) + (624,), None))
    return f"{clone.getrandbits(128):032x}"


def random_token():
    def reset_token():
        return f"{random.getrandbits(128):032x}"

    seen = [reset_token() for _ in range(156)]
    guess, actual = _predict_next(seen), reset_token()
    s_seen = [secrets.token_hex(16) for _ in range(156)]
    s_guess, s_actual = _predict_next(s_seen), secrets.token_hex(16)
    return (guess == actual and s_guess != s_actual,
            f"after 156 observed tokens the next random token was predicted exactly: {guess == actual}; "
            f"same attack on secrets.token_hex: {s_guess == s_actual}")


# ---------- uv ----------

def pytest_path(work):
    d = uv_project(work, "pathcheck")
    (d / "app").mkdir()
    (d / "app" / "__init__.py").write_text("")
    (d / "app" / "main.py").write_text("x = 1\n")
    (d / "tests").mkdir()
    (d / "tests" / "test_main.py").write_text("from app.main import x\n\ndef test_x():\n    assert x == 1\n")
    before = sh(d, "uv", "run", "--with", "pytest", "pytest", "-q")
    with open(d / "pyproject.toml", "a") as f:
        f.write('\n[tool.pytest.ini_options]\npythonpath = ["."]\n')
    after = sh(d, "uv", "run", "--with", "pytest", "pytest", "-q")
    failed = "No module named 'app'" in before.stdout + before.stderr
    fixed = after.returncode == 0
    return failed and fixed, (f"without pythonpath: {'ModuleNotFoundError' if failed else 'passed'}; "
                              f"with it: {'passed' if fixed else 'failed'}")


def uv_pip_drift(work):
    d = uv_project(work, "drift")
    sh(d, "uv", "sync", "--quiet")
    sh(d, "uv", "pip", "install", "--quiet", "six")
    before = sh(d, "uv", "run", "python", "-c", "import six").returncode == 0
    sh(d, "uv", "sync", "--locked", "--quiet")
    after = sh(d, "uv", "run", "python", "-c", "import six")
    gone = "No module named 'six'" in after.stderr
    sh(d, "uv", "add", "--quiet", "six")
    sh(d, "uv", "sync", "--locked", "--quiet")
    fixed = sh(d, "uv", "run", "python", "-c", "import six").returncode == 0
    return (before and gone and fixed,
            f"after uv pip install six, import worked: {before}; after uv sync --locked: "
            f"{'ModuleNotFoundError' if gone else 'still there'}; with uv add six it survived the sync: {fixed}")


def uv_run_no_dotenv(work):
    d = uv_project(work, "dotenv")
    (d / ".env").write_text("DATABASE_URL=postgresql:///app_test\n")
    code = "import os; print(os.getenv('DATABASE_URL', 'postgresql:///app_dev'))"
    plain = sh(d, "uv", "run", "python", "-c", code).stdout.strip()
    fixed = sh(d, "uv", "run", "--env-file", ".env", "python", "-c", code).stdout.strip()
    return (plain.endswith("app_dev") and fixed.endswith("app_test"),
            f".env says app_test; uv run gave {plain}; uv run --env-file .env gave {fixed}")


def dev_group_import(work):
    d = uv_project(work, "devgroup")
    (d / "main.py").write_text("import httpx\nprint('started')\n")
    sh(d, "uv", "add", "--dev", "--quiet", "httpx")
    dev = sh(d, "uv", "run", "python", "main.py").stdout.strip()
    sh(d, "uv", "sync", "--locked", "--no-dev", "--quiet")
    prod = sh(d, d / ".venv" / "bin" / "python", "main.py")
    broke = "No module named 'httpx'" in prod.stderr
    sh(d, "uv", "remove", "--dev", "--quiet", "httpx")
    sh(d, "uv", "add", "--quiet", "httpx")
    sh(d, "uv", "sync", "--locked", "--no-dev", "--quiet")
    fixed = sh(d, d / ".venv" / "bin" / "python", "main.py").stdout.strip()
    return (dev == "started" and broke and fixed == "started",
            f"uv run printed {dev!r}; after uv sync --no-dev: {'ModuleNotFoundError' if broke else 'started'}; "
            f"as a main dependency: {fixed!r}")


def sync_frozen_stale(work):
    d = uv_project(work, "frozen")
    sh(d, "uv", "lock", "--quiet")
    lock = (d / "uv.lock").read_text()
    pp = d / "pyproject.toml"
    pp.write_text(pp.read_text().replace("dependencies = []", 'dependencies = ["attrs"]'))
    frozen = sh(d, "uv", "sync", "--frozen")
    missing = "No module named 'attrs'" in sh(d, d / ".venv" / "bin" / "python", "-c", "import attrs").stderr
    locked = sh(d, "uv", "sync", "--locked")
    caught = locked.returncode != 0 and "needs to be updated" in locked.stderr
    unchanged = (d / "uv.lock").read_text() == lock
    sh(d, "uv", "sync", "--quiet")
    relocked = (d / "uv.lock").read_text() != lock
    return (frozen.returncode == 0 and missing and caught and unchanged and relocked,
            f"uv sync --frozen exit {frozen.returncode} with attrs missing: {missing}; "
            f"uv sync --locked exit {locked.returncode} 'needs to be updated'; plain uv sync rewrote uv.lock: {relocked}")


# ---------- pytest and mock ----------

APP = {
    "app/__init__.py": "",
    "app/parse.py": "def parse_qty(s):\n    return int(s.strip())\n\n\ndef parse_qty_typo(s):\n    return int(s.strp())\n",
    "app/email.py": "SENT = []\n\n\ndef send(to):\n    SENT.append(to)\n",
    "app/orders.py": "from app.email import send\n\n\ndef place(to):\n    send(to)\n",
    "app/config.py": "import os\n\nDATABASE_URL = os.getenv('DATABASE_URL', 'postgresql:///app_dev')\n",
    "app/db.py": "from app.config import DATABASE_URL\n\n\ndef url():\n    return DATABASE_URL\n",
    "app/settings.py": "import os\n\n\ndef database_url():\n    return os.getenv('DATABASE_URL', 'postgresql:///app_dev')\n",
}


def make_shared(work):
    d = uv_project(work, "svc")
    sh(d, "uv", "add", "--quiet", "sqlalchemy", "psycopg[binary]")
    sh(d, "uv", "add", "--dev", "--quiet", "pytest")
    with open(d / "pyproject.toml", "a") as f:
        f.write('\n[tool.pytest.ini_options]\npythonpath = ["."]\n')
    for rel, text in APP.items():
        (d / rel).parent.mkdir(exist_ok=True)
        (d / rel).write_text(text)
    return d


def run_tests(proj, folder, files, *args, env=None):
    t = proj / folder
    t.mkdir(exist_ok=True)
    for name, text in files.items():
        (t / name).write_text(textwrap.dedent(text))
    r = sh(proj, "uv", "run", "pytest", "-q", "-s", "-p", "no:cacheprovider", folder, *args, env=env)
    return r.returncode, r.stdout + r.stderr


def summary(out):
    lines = [ln for ln in out.splitlines() if re.search(r"\d+ (passed|failed|error)|no tests ran", ln)]
    return lines[-1].strip("= ").split(" in ")[0] if lines else "no summary"


LEAKY = """
    import os
    import pytest
    from sqlalchemy import create_engine
    from sqlalchemy.orm import Session

    engine = create_engine(os.environ["FOOTGUN_DB_URL"])

    @pytest.fixture
    def db():
        with Session(engine) as s:
            yield s
"""

ISOLATED = """
    import os
    import pytest
    from sqlalchemy import create_engine
    from sqlalchemy.orm import Session

    engine = create_engine(os.environ["FOOTGUN_DB_URL"])

    @pytest.fixture
    def db():
        conn = engine.connect()
        trans = conn.begin()
        s = Session(bind=conn, join_transaction_mode="create_savepoint")
        yield s
        s.close()
        trans.rollback()
        conn.close()
"""

DB_TESTS = """
    from sqlalchemy import text

    def create_user(db, email):
        db.execute(text("insert into users (email) values (:e)"), {"e": email})
        db.commit()

    def count_users(db):
        return db.execute(text("select count(*) from users")).scalar()

    def test_signup(db):
        create_user(db, "a@x.com")
        assert count_users(db) == 1

    def test_list_starts_empty(db):
        assert count_users(db) == 0
"""


def db_leaks(proj):
    with psycopg.connect("dbname=postgres", autocommit=True) as admin:
        admin.execute(f"create database {DB}")
    with psycopg.connect(dbname=DB, autocommit=True) as c:
        c.execute("create table users (email text)")
    env = {"FOOTGUN_DB_URL": f"postgresql+psycopg:///{DB}"}
    _, both = run_tests(proj, "tests_db_leaky", {"conftest.py": LEAKY, "test_users.py": DB_TESTS}, env=env)
    with psycopg.connect(dbname=DB, autocommit=True) as c:
        c.execute("truncate users")
    _, alone = run_tests(proj, "tests_db_leaky", {}, "-k", "starts_empty", env=env)
    with psycopg.connect(dbname=DB, autocommit=True) as c:
        c.execute("truncate users")
    _, fixed1 = run_tests(proj, "tests_db_iso", {"conftest.py": ISOLATED, "test_users.py": DB_TESTS}, env=env)
    _, fixed2 = run_tests(proj, "tests_db_iso", {}, env=env)
    with psycopg.connect(dbname=DB, autocommit=True) as c:
        left = c.execute("select count(*) from users").fetchone()[0]
    holds = (summary(both) == "1 failed, 1 passed" and summary(alone).startswith("1 passed")
             and summary(fixed1) == summary(fixed2) == "2 passed" and left == 0)
    return holds, (f"full suite: {summary(both)}; test_list_starts_empty alone: {summary(alone)}; "
                   f"savepoint fixture, two runs: {summary(fixed1)}, {summary(fixed2)}, rows left {left}")


def mock_patch_target(proj):
    tests = """
        from unittest import mock
        from app import email
        from app.orders import place

        def test_order_emails_defined():
            email.SENT.clear()
            with mock.patch("app.email.send") as m:
                place("a@b.c")
            print(f"DEFINED mock={m.call_count} real={len(email.SENT)}")

        def test_order_emails_looked_up():
            email.SENT.clear()
            with mock.patch("app.orders.send") as m:
                place("a@b.c")
            print(f"LOOKEDUP mock={m.call_count} real={len(email.SENT)}")
    """
    _, out = run_tests(proj, "tests_mock", {"test_mock.py": tests})
    bad = re.search(r"DEFINED mock=(\d+) real=(\d+)", out)
    good = re.search(r"LOOKEDUP mock=(\d+) real=(\d+)", out)
    holds = bad and good and bad.groups() == ("0", "1") and good.groups() == ("1", "0") and "2 passed" in out
    return holds, (f"patch('app.email.send'): mock calls {bad and bad[1]}, real sends {bad and bad[2]}, test passed; "
                   f"patch('app.orders.send'): mock calls {good and good[1]}, real sends {good and good[2]}")


def setenv_after_import(proj):
    tests = """
        from app.db import url
        from app.settings import database_url

        def test_constant(monkeypatch):
            monkeypatch.setenv("DATABASE_URL", "postgresql:///app_test")
            print("CONSTANT", url())

        def test_function(monkeypatch):
            monkeypatch.setenv("DATABASE_URL", "postgresql:///app_test")
            print("FUNCTION", database_url())
    """
    early = """
        import os

        os.environ["DATABASE_URL"] = "postgresql:///app_test"
    """
    later = """
        from app.db import url

        def test_constant():
            print("CONFTEST", url())
    """
    _, out = run_tests(proj, "tests_env", {"test_env.py": tests})
    _, out2 = run_tests(proj, "tests_env_conftest", {"conftest.py": early, "test_env2.py": later})
    const = re.search(r"CONSTANT (\S+)", out)
    func = re.search(r"FUNCTION (\S+)", out)
    conf = re.search(r"CONFTEST (\S+)", out2)
    holds = (const and func and conf and const[1].endswith("app_dev") and func[1].endswith("app_test")
             and conf[1].endswith("app_test") and "2 passed" in out)
    return holds, (f"monkeypatch.setenv after import: module constant used {const and const[1]}; "
                   f"read inside a function: {func and func[1]}; set at top of conftest.py: {conf and conf[1]}")


def raises_too_broad(proj):
    broad = """
        import pytest
        from app.parse import parse_qty_typo

        def test_rejects_letters():
            with pytest.raises(Exception):
                parse_qty_typo("x")
    """
    narrow = """
        import pytest
        from app.parse import parse_qty_typo

        def test_rejects_letters():
            with pytest.raises(ValueError, match="invalid literal"):
                parse_qty_typo("x")
    """
    _, a = run_tests(proj, "tests_broad", {"test_broad.py": broad})
    _, b = run_tests(proj, "tests_narrow", {"test_narrow.py": narrow})
    holds = summary(a) == "1 passed" and summary(b) == "1 failed" and "AttributeError" in b
    return holds, (f"pytest.raises(Exception) around a .strp() typo: {summary(a)}; "
                   f"raises(ValueError, match=...): {summary(b)} with AttributeError")


def code_after_raise(proj):
    inside = """
        import pytest
        from app.parse import parse_qty

        def test_qty():
            with pytest.raises(ValueError):
                parse_qty("x")
                assert parse_qty("2") == 3
    """
    outside = """
        import pytest
        from app.parse import parse_qty

        def test_qty():
            with pytest.raises(ValueError):
                parse_qty("x")
            assert parse_qty("2") == 3
    """
    _, a = run_tests(proj, "tests_inside", {"test_inside.py": inside})
    _, b = run_tests(proj, "tests_outside", {"test_outside.py": outside})
    return (summary(a) == "1 passed" and summary(b) == "1 failed",
            f"assert 2 == 3 inside the raises block: {summary(a)}; moved after the block: {summary(b)}")


def pytest_not_strict(proj):
    tests = """
        import pytest
        from app.parse import parse_qty

        @pytest.mark.skip_if(True, reason="flaky on CI")
        def test_marked():
            assert parse_qty("1") == 1

        @pytest.mark.xfail(reason="bug 12, qty with spaces")
        def test_known_bug():
            assert parse_qty(" 2 ") == 2
    """
    code, out = run_tests(proj, "tests_strict", {"test_strict.py": tests}, "-rA")
    ran = "PASSED tests_strict/test_strict.py::test_marked" in out
    xpass = "XPASS" in out
    pp = proj / "pyproject.toml"
    original = pp.read_text()
    pp.write_text(original.replace('pythonpath = ["."]\n', 'pythonpath = ["."]\nstrict = true\n'))
    try:
        code2, out2 = run_tests(proj, "tests_strict", {})
        tests_no_typo = tests.replace("skip_if(True,", "skipif(True,")
        code3, out3 = run_tests(proj, "tests_strict", {"test_strict.py": tests_no_typo})
    finally:
        pp.write_text(original)
    typo_caught = "'skip_if' not found in `markers`" in out2 and code2 != 0
    xpass_fails = "XPASS(strict)" in out3 and code3 != 0
    return (code == 0 and ran and xpass and typo_caught and xpass_fails,
            f"default: exit {code}, @pytest.mark.skip_if ran the test, passing xfail was XPASS; "
            f"strict = true: typo is a collection error (exit {code2}), XPASS(strict) fails (exit {code3})")


def uncollected_tests(proj):
    files = {
        "test_totals.py": """
            def test_ok():
                assert True

            def check_total_includes_tax():
                assert False
        """,
        "users_tests.py": """
            def test_user_email_unique():
                assert False
        """,
    }
    _, out = run_tests(proj, "tests_names", files)
    _, count = run_tests(proj, "tests_names", {}, "--collect-only")
    t = proj / "tests_names"
    (t / "users_tests.py").rename(t / "test_users.py")
    (t / "test_totals.py").write_text((t / "test_totals.py").read_text().replace("def check_", "def test_"))
    _, out2 = run_tests(proj, "tests_names", {})
    _, count2 = run_tests(proj, "tests_names", {}, "--collect-only")
    n1 = re.search(r"(\d+) tests? collected", count)
    n2 = re.search(r"(\d+) tests? collected", count2)
    return (summary(out) == "1 passed" and summary(out2) == "2 failed, 1 passed"
            and n1 and n2 and (n1[1], n2[1]) == ("1", "3"),
            f"with check_* and users_tests.py: {summary(out)}, --collect-only counted {n1 and n1[1]}; "
            f"renamed test_*: {summary(out2)}, counted {n2 and n2[1]}")


# ---------- run ----------

with tempfile.TemporaryDirectory() as work:
    try:
        shared = make_shared(work)
        uv_v = subprocess.run(["uv", "--version"], capture_output=True, text=True).stdout.split()[1]
        vers = sh(shared, "uv", "run", "python", "-c",
                  "import importlib.metadata as m; print(m.version('pytest'), m.version('sqlalchemy'), "
                  "m.version('psycopg'))").stdout.split()
        layout_dir = uv_project(work, "layout")
        flat = (layout_dir / "main.py").exists() and "[build-system]" not in (layout_dir / "pyproject.toml").read_text()
        with psycopg.connect("dbname=postgres") as c:
            pg = c.execute("show server_version").fetchone()[0].split()[0]
        pt, sa, pg3 = vers if len(vers) == 3 else ("?", "?", "?")
        print(f"Python {sys.version.split()[0]} | uv {uv_v} (uv init layout: "
              f"{'flat main.py, no build system' if flat else 'packaged src/ with build system'}) | "
              f"pytest {pt} | sqlalchemy {sa} | psycopg {pg3} | Postgres {pg}")

        check("now-local-time", now_local_time)
        check("utcnow-naive", utcnow_naive)
        check("naive-aware-compare", naive_aware_compare)
        check("timedelta-seconds", timedelta_seconds)
        check("float-cents", float_cents)
        check("round-half-even", round_half_even)
        check("decimal-from-float", decimal_from_float)
        check("get-or-default", or_default_zero)
        check("env-bool-string", env_bool_string)
        check("str-enum-format", str_enum_format)
        check("mutable-default-arg", mutable_default_arg)
        check("shallow-copy-nested", shallow_copy_nested)
        check("zip-truncates", zip_truncates)
        check("except-hides-bug", except_hides_bug)
        check("logging-info-dropped", logging_info_dropped)
        check("strip-charset", strip_charset)
        check("re-match-prefix", re_match_prefix)
        check("path-join-absolute", path_join_absolute)
        check("random-token", random_token)
        check("pytest-path", lambda: pytest_path(work))
        check("uv-pip-drift", lambda: uv_pip_drift(work))
        check("uv-run-no-dotenv", lambda: uv_run_no_dotenv(work))
        check("dev-group-import", lambda: dev_group_import(work))
        check("sync-frozen-stale", lambda: sync_frozen_stale(work))
        check("test-db-leaks", lambda: db_leaks(shared))
        check("mock-patch-target", lambda: mock_patch_target(shared))
        check("setenv-after-import", lambda: setenv_after_import(shared))
        check("raises-too-broad", lambda: raises_too_broad(shared))
        check("code-after-raise", lambda: code_after_raise(shared))
        check("pytest-not-strict", lambda: pytest_not_strict(shared))
        check("uncollected-tests", lambda: uncollected_tests(shared))
    finally:
        with psycopg.connect("dbname=postgres", autocommit=True) as admin:
            admin.execute(f"drop database if exists {DB} with (force)")

held = statuses.count("HOLDS")
print(f"\n{held} of {len(statuses)} footguns still hold. Temp projects deleted, scratch database dropped.")
sys.exit(0 if all(s in ("HOLDS", "SKIP ") for s in statuses) else 1)
