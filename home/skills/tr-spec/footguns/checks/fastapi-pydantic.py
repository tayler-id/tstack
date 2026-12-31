# /// script
# requires-python = ">=3.12"
# dependencies = ["fastapi", "httpx", "python-multipart", "pydantic-settings", "sqlalchemy", "psycopg[binary]"]
# ///
"""Rerun every entry in footguns/fastapi-pydantic.md on this machine.

Each check builds a small FastAPI app, sets off one footgun through TestClient or
httpx.ASGITransport the way a test suite would, then runs the fix. HOLDS means the footgun
still happens and the fix still works. GONE means a version changed it, so the row needs
updating. Needs a local Postgres where you can create a database; it makes a scratch database
and drops it at the end.

Run: uv run fastapi-pydantic.py
"""
import asyncio
import hmac
import importlib.metadata as md
import os
import sys
import tempfile
import time
import warnings
from contextlib import asynccontextmanager, contextmanager
from datetime import UTC, datetime
from decimal import Decimal
from functools import lru_cache
from pathlib import Path
from typing import Annotated, Optional
from uuid import UUID, uuid4

warnings.filterwarnings("ignore", message=".*httpx2.*")

import httpx
import psycopg
from anyio import to_thread
from fastapi import (BackgroundTasks, Depends, FastAPI, HTTPException, Query, Request, Response,
                     UploadFile)
from fastapi.exceptions import RequestValidationError
from fastapi.encoders import jsonable_encoder
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.security import OAuth2PasswordBearer
from fastapi.testclient import TestClient
from pydantic import (AnyHttpUrl, AwareDatetime, BaseModel, ConfigDict, Field, StrictBool, StrictInt,
                      ValidationError)
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy import String, create_engine, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, sessionmaker
from sqlalchemy.orm import Session as OrmSession
from starlette.exceptions import HTTPException as StarletteHTTPException

DB = f"footgun_fastapi_{os.getpid()}"
URL = f"postgresql+psycopg:///{DB}"
statuses = []


def check(name, fn):
    try:
        holds, seen = fn()
        status = "SKIP " if holds is None else "HOLDS" if holds else "GONE "
    except Exception as e:
        status, seen = "ERROR", f"{type(e).__name__}: {str(e).strip().splitlines()[0][:110]}"
    statuses.append(status)
    print(f"{status}  {name:<28} {seen}")


def client(app, **kw):
    return TestClient(app, raise_server_exceptions=False, **kw)


def asgi(app, fn):
    async def run():
        transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
        async with httpx.AsyncClient(transport=transport, base_url="http://t", timeout=60) as c:
            return await fn(c)
    return asyncio.run(run())


class Base(DeclarativeBase):
    pass


class Account(Base):
    __tablename__ = "account"
    id: Mapped[int] = mapped_column(primary_key=True)
    email: Mapped[str] = mapped_column(String, unique=True)


class Ledger(Base):
    __tablename__ = "ledger"
    id: Mapped[int] = mapped_column(primary_key=True)
    amount: Mapped[int]
    tag: Mapped[str]


class User(Base):
    __tablename__ = "app_user"
    id: Mapped[int] = mapped_column(primary_key=True)
    email: Mapped[str]
    password_hash: Mapped[str]


class UserOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    email: str


def scalar(sql):
    with engine.connect() as c:
        return c.execute(text(sql)).scalar()


# ---------- database sessions and dependencies ----------

def commit_after_yield():
    with Session() as s:
        s.add(Account(email="taken@x"))
        s.commit()

    def get_db():
        db = Session()
        try:
            yield db
            db.commit()
        finally:
            db.close()

    def get_db_fixed():
        with Session() as db:
            yield db

    app = FastAPI()

    @app.post("/accounts", status_code=201)
    def create(email: str, db: Annotated[OrmSession, Depends(get_db)]):
        db.add(Account(email=email))
        return {"email": email}

    @app.post("/scoped", status_code=201)
    def create_scoped(email: str, db: Annotated[OrmSession, Depends(get_db, scope="function")]):
        db.add(Account(email=email))
        return {"email": email}

    @app.post("/fixed", status_code=201)
    def create_fixed(email: str, db: Annotated[OrmSession, Depends(get_db_fixed)]):
        db.add(Account(email=email))
        try:
            db.commit()
        except IntegrityError:
            db.rollback()
            raise HTTPException(409, "email taken")
        return {"email": email}

    c = client(app)
    bad = c.post("/accounts", params={"email": "taken@x"})
    rows = scalar("select count(*) from account")
    try:
        TestClient(app).post("/accounts", params={"email": "taken@x"})
        reraised = "nothing"
    except IntegrityError:
        reraised = "IntegrityError"
    scoped = c.post("/scoped", params={"email": "taken@x"}).status_code
    fixed = c.post("/fixed", params={"email": "taken@x"}).status_code
    return bad.status_code == 201 and rows == 1 and reraised == "IntegrityError" and fixed == 409 and scoped == 500, (
        f"duplicate email: client got {bad.status_code} {bad.text}, table still has {rows} row, default TestClient "
        f"raised {reraised}; commit in the route gave {fixed}; scope=\"function\" gave {scoped}")


def returned_error_commits():
    def get_db():
        db = Session()
        try:
            yield db
            db.commit()
        except Exception:
            db.rollback()
            raise
        finally:
            db.close()

    app = FastAPI()

    @app.post("/debit-return")
    def debit_return(db: Annotated[OrmSession, Depends(get_db)]):
        db.add(Ledger(amount=-30, tag="return"))
        return JSONResponse({"detail": "insufficient funds"}, status_code=409)

    @app.post("/debit-raise")
    def debit_raise(db: Annotated[OrmSession, Depends(get_db)]):
        db.add(Ledger(amount=-30, tag="raise"))
        raise HTTPException(409, "insufficient funds")

    c = client(app)
    a = c.post("/debit-return").status_code
    b = c.post("/debit-raise").status_code
    saved_return = scalar("select count(*) from ledger where tag='return'")
    saved_raise = scalar("select count(*) from ledger where tag='raise'")
    return a == 409 and saved_return == 1 and b == 409 and saved_raise == 0, (
        f"returned JSONResponse {a}: debit rows saved {saved_return}; raised HTTPException {b}: saved {saved_raise}")


def async_blocking():
    app = FastAPI()

    @app.get("/async")
    async def slow_async():
        with Session() as s:
            s.execute(text("select pg_sleep(0.5)"))
        return {}

    @app.get("/sync")
    def slow_sync():
        with Session() as s:
            s.execute(text("select pg_sleep(0.5)"))
        return {}

    async def four(c, path):
        t0 = time.perf_counter()
        await asyncio.gather(*[c.get(path) for _ in range(4)])
        return time.perf_counter() - t0

    a = asgi(app, lambda c: four(c, "/async"))
    s = asgi(app, lambda c: four(c, "/sync"))
    return a > 1.8 and s < 1.2, f"four requests running pg_sleep(0.5) at once: async def {a:.1f}s, def {s:.1f}s"


def threadpool_exceeds_pool():
    eng = create_engine(URL, pool_timeout=1)
    S = sessionmaker(eng)

    def get_db():
        with S() as db:
            yield db

    app = FastAPI()

    @app.exception_handler(Exception)
    async def report(request, exc):
        return JSONResponse({"error": f"{type(exc).__name__}: {str(exc)[:45]}"}, status_code=500)

    @app.get("/slow")
    def slow(db: Annotated[OrmSession, Depends(get_db)]):
        db.execute(text("select pg_sleep(1.5)"))
        return {}

    async def burst(c, threads=None):
        limiter = to_thread.current_default_thread_limiter()
        default = limiter.total_tokens
        if threads:
            limiter.total_tokens = threads
        rs = await asyncio.gather(*[c.get("/slow") for _ in range(20)])
        return default, [r.status_code for r in rs], next((r.json()["error"] for r in rs if r.status_code == 500), "")

    try:
        default, bad, err = asgi(app, burst)
        _, good, _ = asgi(app, lambda c: burst(c, threads=15))
    finally:
        eng.dispose()
    return bad.count(500) == 5 and good.count(200) == 20, (
        f"{default} threads, default pool 5+10, 20 slow requests: {bad.count(200)} got 200, {bad.count(500)} got 500 "
        f"({err}); threads capped at 15: {good.count(200)} got 200")


# ---------- status codes and errors ----------

def post_200():
    app = FastAPI()

    class ItemIn(BaseModel):
        name: str

    @app.post("/items")
    def create(item: ItemIn):
        return item

    @app.post("/fixed", status_code=201)
    def create_fixed(item: ItemIn):
        return item

    c = client(app)
    a = c.post("/items", json={"name": "a"}).status_code
    b = c.post("/fixed", json={"name": "a"}).status_code
    return a == 200 and b == 201, f"POST with no status_code returned {a}; status_code=201 returned {b}"


def return_httpexception():
    app = FastAPI()

    @app.get("/returned/{i}")
    def returned(i: int):
        return HTTPException(status_code=404, detail="nope")

    @app.get("/raised/{i}")
    def raised(i: int):
        raise HTTPException(status_code=404, detail="nope")

    c = client(app)
    a, b = c.get("/returned/1"), c.get("/raised/1")
    return a.status_code == 200 and b.status_code == 404, (
        f"return HTTPException gave {a.status_code} {a.text}; raise gave {b.status_code}")


def broad_except_500():
    def find(i):
        raise HTTPException(404, "no such item")

    app = FastAPI()

    @app.get("/broad/{i}")
    def broad(i: int):
        try:
            return find(i)
        except Exception:
            raise HTTPException(500, "internal")

    @app.get("/fixed/{i}")
    def fixed(i: int):
        try:
            return find(i)
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(500, "internal")

    c = client(app)
    a, b = c.get("/broad/1"), c.get("/fixed/1")
    return a.status_code == 500 and b.status_code == 404, (
        f"a 404 inside except Exception came back {a.status_code} {a.text}; with except HTTPException: raise first, {b.status_code}")


def optional_return_null():
    class ItemOut(BaseModel):
        name: str

    items = {1: ItemOut(name="pen")}
    app = FastAPI()

    @app.get("/opt/{i}")
    def opt(i: int) -> ItemOut | None:
        return items.get(i)

    @app.get("/fixed/{i}")
    def fixed(i: int) -> ItemOut:
        item = items.get(i)
        if item is None:
            raise HTTPException(404, "item not found")
        return item

    c = client(app)
    a, b = c.get("/opt/99"), c.get("/fixed/99")
    return a.status_code == 200 and a.text == "null" and b.status_code == 404, (
        f"missing item with -> ItemOut | None gave {a.status_code} {a.text}; -> ItemOut plus raise gave {b.status_code}")


def handler_wrong_httpexception():
    def build(exc_class):
        app = FastAPI()

        @app.exception_handler(exc_class)
        async def envelope(request, exc):
            return JSONResponse({"error": {"code": exc.status_code}}, status_code=exc.status_code)

        @app.get("/items/{i}")
        def item(i: int):
            raise HTTPException(404)

        return client(app)

    bad, good = build(HTTPException), build(StarletteHTTPException)
    route, unknown, fixed = bad.get("/items/1").json(), bad.get("/nope").json(), good.get("/nope").json()
    return "error" in route and unknown == {"detail": "Not Found"} and "error" in fixed, (
        f"handler on fastapi.HTTPException: route 404 {route}, unknown path {unknown}; "
        f"on starlette's: unknown path {fixed}")


def content_type_422():
    class Item(BaseModel):
        name: str

    app = FastAPI()

    @app.post("/items")
    def create(item: Item):
        return item

    c = client(app)
    a = c.post("/items", content='{"name": "a"}')
    curl = c.post("/items", content='{"name": "a"}', headers={"Content-Type": "application/x-www-form-urlencoded"})
    b = c.post("/items", json={"name": "a"})
    msg = a.json()["detail"][0]["msg"] if a.status_code == 422 else ""
    return a.status_code == 422 and curl.status_code == 422 and b.status_code == 200, (
        f"valid JSON with no Content-Type: {a.status_code} \"{msg}\"; as curl -d sends it: {curl.status_code}; "
        f"with application/json: {b.status_code}")


# ---------- routing and parameters ----------

def route_order():
    def build(me_first):
        app = FastAPI()

        def by_name(username: str):
            return {"route": "by-name", "username": username}

        def me():
            return {"route": "me"}

        routes = [("/users/me", me), ("/users/{username}", by_name)]
        for path, fn in routes if me_first else reversed(routes):
            app.get(path)(fn)
        return client(app)

    a = build(False).get("/users/me").json()
    b = build(True).get("/users/me").json()
    return a["route"] == "by-name" and b["route"] == "me", f"GET /users/me with the param route first: {a}; me first: {b}"


def list_query_body():
    app = FastAPI()

    @app.get("/plain")
    def plain(tags: list[str] | None = None):
        return {"tags": tags}

    @app.get("/query")
    def query(tags: Annotated[list[str] | None, Query()] = None):
        return {"tags": tags}

    c = client(app)
    a = c.get("/plain", params=[("tags", "a"), ("tags", "b")])
    b = c.get("/query", params=[("tags", "a"), ("tags", "b")])
    return a.json() == {"tags": None} and b.json() == {"tags": ["a", "b"]}, (
        f"?tags=a&tags=b with list[str] | None = None: {a.status_code} {a.text}; with Query(): {b.text}")


def slash_redirect_307():
    app = FastAPI()

    @app.post("/items/", status_code=201)
    def create():
        return {"ok": True}

    tc = client(app).post("/items")
    raw = asgi(app, lambda c: c.post("/items"))
    fixed_app = FastAPI(redirect_slashes=False)

    @fixed_app.post("/items", status_code=201)
    def create_fixed():
        return {"ok": True}

    fc = client(fixed_app, follow_redirects=False)
    a, b = fc.post("/items").status_code, fc.post("/items/").status_code
    return (tc.status_code == 201 and [h.status_code for h in tc.history] == [307] and raw.status_code == 307
            and a == 201 and b == 404), (
        f"TestClient: {tc.status_code} after following {[h.status_code for h in tc.history]}; "
        f"httpx default: {raw.status_code} to {raw.headers.get('location')}; redirect_slashes=False: /items {a}, /items/ {b}")


# ---------- response models and leaks ----------

def no_response_model():
    app = FastAPI()

    def load():
        return User(id=1, email="a@b.c", password_hash="$2b$12$secret")

    @app.get("/plain/{i}")
    def plain(i: int):
        return load()

    @app.get("/typed/{i}")
    def typed(i: int) -> UserOut:
        return load()

    c = client(app)
    a, b = c.get("/plain/1").text, c.get("/typed/1").text
    return "password_hash" in a and "password_hash" not in b, f"ORM row with no return type: {a}; with -> UserOut: {b}"


def response_bypasses_model():
    app = FastAPI()
    row = {"id": 1, "email": "a@b.c", "password_hash": "$2b$12$secret"}

    @app.get("/direct", response_model=UserOut)
    def direct():
        return JSONResponse(row, headers={"x-request-id": "1"})

    @app.get("/fixed", response_model=UserOut)
    def fixed(response: Response):
        response.headers["x-request-id"] = "1"
        return row

    c = client(app)
    a, b = c.get("/direct"), c.get("/fixed")
    return "password_hash" in a.text and "password_hash" not in b.text and b.headers.get("x-request-id") == "1", (
        f"response_model=UserOut but returned JSONResponse: {a.text}; returned the dict, header on response: {b.text}")


def validation_echoes_input():
    class Login(BaseModel):
        username: str
        password: str
        otp: str

    def build(fixed):
        app = FastAPI()
        if fixed:
            @app.exception_handler(RequestValidationError)
            async def no_input(request, exc):
                errors = [{k: v for k, v in e.items() if k not in ("input", "ctx")} for e in exc.errors()]
                return JSONResponse({"detail": jsonable_encoder(errors)}, status_code=422)

        @app.post("/login")
        def login(body: Login):
            return {}

        return client(app).post("/login", json={"username": "bob", "password": "hunter2"})

    a, b = build(False), build(True)
    echoed = a.json()["detail"][0].get("input") if a.status_code == 422 else None
    return a.status_code == 422 and "hunter2" in a.text and b.status_code == 422 and "hunter2" not in b.text, (
        f"login missing otp got {a.status_code} with input {echoed}; handler that drops input: {b.text}")


def decimal_wire_float():
    class Price(BaseModel):
        amount: Decimal
        big: Decimal

    values = {"amount": Decimal("10.10"), "big": Decimal("12345678901234567.89")}
    app = FastAPI()

    @app.get("/dict")
    def as_dict():
        return values

    @app.get("/model")
    def as_model() -> Price:
        return Price(**values)

    c = client(app)
    a, b = c.get("/dict").text, c.get("/model").text
    return a == '{"amount":10.1,"big":1.2345678901234568e+16}' and b == '{"amount":"10.10","big":"12345678901234567.89"}', (
        f"dict of Decimals: {a}; through a model: {b}")


# ---------- request validation ----------

def extra_ignored():
    class Member(BaseModel):
        name: str
        tier: str = "employee"

    class StrictMember(Member):
        model_config = ConfigDict(extra="forbid")

    app = FastAPI()

    @app.post("/loose")
    def loose(m: Member):
        return m

    @app.post("/strict")
    def strict(m: StrictMember):
        return m

    c = client(app)
    body = {"name": "a", "teir": "family"}
    a, b = c.post("/loose", json=body), c.post("/strict", json=body)
    kind = b.json()["detail"][0]["type"] if b.status_code == 422 else ""
    return a.status_code == 200 and a.json()["tier"] == "employee" and b.status_code == 422, (
        f"{{\"teir\": \"family\"}} gave {a.status_code} with tier {a.json()['tier']!r}; extra=\"forbid\" gave {b.status_code} {kind}")


def blank_string():
    class Loose(BaseModel):
        name: str

    class Tight(BaseModel):
        model_config = ConfigDict(str_strip_whitespace=True)
        name: str = Field(min_length=1)

    app = FastAPI()

    @app.post("/loose")
    def loose(b: Loose):
        return b

    @app.post("/tight")
    def tight(b: Tight):
        return b

    c = client(app)
    a = [c.post("/loose", json={"name": v}).status_code for v in ("", "   ")]
    b = [c.post("/tight", json={"name": v}).status_code for v in ("", "   ")]
    return a == [200, 200] and b == [422, 422], f"name \"\" and \"   \": {a}; with strip plus min_length=1: {b}"


def optional_required():
    class A(BaseModel):
        name: str
        nickname: Optional[str]

    class B(BaseModel):
        name: str
        nickname: Optional[str] = None

    app = FastAPI()

    @app.post("/a")
    def a(m: A):
        return m

    @app.post("/b")
    def b(m: B):
        return m

    c = client(app)
    ra, rb = c.post("/a", json={"name": "x"}), c.post("/b", json={"name": "x"})
    kind = ra.json()["detail"][0]["type"] if ra.status_code == 422 else ""
    return ra.status_code == 422 and rb.status_code == 200, (
        f"leaving out an Optional[str] field gave {ra.status_code} {kind}; with = None, {rb.status_code}")


def lax_coercion():
    class Order(BaseModel):
        qty: int
        gift: bool
        ship_at: datetime

    class FieldStrict(BaseModel):
        qty: StrictInt
        gift: StrictBool
        ship_at: datetime

    class ModelStrict(Order):
        model_config = ConfigDict(strict=True)

    app = FastAPI()
    for path, model in (("/lax", Order), ("/field", FieldStrict), ("/model", ModelStrict)):
        def endpoint(o: model):
            return o
        app.post(path)(endpoint)

    c = client(app)
    sloppy = {"qty": "1_000", "gift": "off", "ship_at": "2026-10-21T10:00:00Z"}
    clean = {"qty": 1000, "gift": False, "ship_at": "2026-10-21T10:00:00Z"}
    lax = c.post("/lax", json=sloppy)
    field_bad, field_ok = c.post("/field", json=sloppy), c.post("/field", json=clean)
    model_ok = c.post("/model", json=clean)
    bad_fields = [e["loc"][-1] for e in field_bad.json()["detail"]] if field_bad.status_code == 422 else []
    model_err = [e["loc"][-1] for e in model_ok.json()["detail"]] if model_ok.status_code == 422 else []
    return (lax.status_code == 200 and lax.json()["qty"] == 1000 and lax.json()["gift"] is False
            and bad_fields == ["qty", "gift"] and field_ok.status_code == 200 and model_err == ["ship_at"]), (
        f"\"1_000\" and \"off\" became {lax.json()['qty']} and {lax.json()['gift']}; StrictInt/StrictBool: 422 on {bad_fields}, "
        f"clean body {field_ok.status_code}; strict=True on the model rejected a valid ISO time: 422 on {model_err}")


def naive_datetime_input():
    class Event(BaseModel):
        at: datetime

    class EventFixed(BaseModel):
        at: AwareDatetime

    app = FastAPI()

    @app.post("/events")
    def create(e: Event):
        return {"late": e.at < datetime.now(UTC)}

    @app.post("/fixed")
    def create_fixed(e: EventFixed):
        return {"late": e.at < datetime.now(UTC)}

    aware = client(app).post("/events", json={"at": "2026-01-01T10:00:00Z"}).status_code
    try:
        TestClient(app).post("/events", json={"at": "2026-01-01T10:00:00"})
        err = "no error"
    except TypeError as e:
        err = f"TypeError: {e}"
    fixed = client(app).post("/fixed", json={"at": "2026-01-01T10:00:00"})
    kind = fixed.json()["detail"][0]["type"] if fixed.status_code == 422 else ""
    return aware == 200 and err.startswith("TypeError") and fixed.status_code == 422, (
        f"aware input {aware}; naive input passed validation, then the comparison raised {err}; AwareDatetime: {fixed.status_code} {kind}")


def alias_drops_name():
    class Profile(BaseModel):
        display_name: str | None = Field(None, alias="displayName")

    class ProfileFixed(Profile):
        model_config = ConfigDict(validate_by_name=True)

    app = FastAPI()

    @app.post("/a")
    def a(p: Profile) -> Profile:
        return p

    @app.post("/b")
    def b(p: ProfileFixed) -> ProfileFixed:
        return p

    c = client(app)
    ra, rb = c.post("/a", json={"display_name": "Bo"}), c.post("/b", json={"display_name": "Bo"})
    return ra.status_code == 200 and ra.json() == {"displayName": None} and rb.json() == {"displayName": "Bo"}, (
        f"sent display_name, got {ra.status_code} {ra.text}; validate_by_name=True: {rb.text}")


# ---------- Pydantic models in code ----------

def field_default_once():
    class Item(BaseModel):
        name: str
        id: UUID = uuid4()
        created_at: datetime = datetime.now(UTC)

    class ItemFixed(BaseModel):
        name: str
        id: UUID = Field(default_factory=uuid4)
        created_at: datetime = Field(default_factory=lambda: datetime.now(UTC))

    class ItemIn(BaseModel):
        name: str

    app = FastAPI()

    @app.post("/items", status_code=201)
    def create(b: ItemIn) -> Item:
        return Item(name=b.name)

    @app.post("/fixed", status_code=201)
    def create_fixed(b: ItemIn) -> ItemFixed:
        return ItemFixed(name=b.name)

    c = client(app)
    a1, a2 = c.post("/items", json={"name": "a"}).json(), c.post("/items", json={"name": "b"}).json()
    b1, b2 = c.post("/fixed", json={"name": "a"}).json(), c.post("/fixed", json={"name": "b"}).json()
    return a1["id"] == a2["id"] and a1["created_at"] == a2["created_at"] and b1["id"] != b2["id"], (
        f"two creates got id {a1['id'][:8]} and {a2['id'][:8]}; default_factory gave {b1['id'][:8]} and {b2['id'][:8]}")


def patch_wipes_fields():
    class Patch(BaseModel):
        name: str | None = None
        nickname: str | None = None

    rows = {1: {"name": "Ann", "nickname": "A"}, 2: {"name": "Ann", "nickname": "A"}}
    app = FastAPI()

    @app.patch("/a/{i}")
    def a(i: int, p: Patch):
        rows[i].update(p.model_dump())
        return rows[i]

    @app.patch("/b/{i}")
    def b(i: int, p: Patch):
        rows[i].update(p.model_dump(exclude_unset=True))
        return rows[i]

    c = client(app)
    ra, rb = c.patch("/a/1", json={"nickname": None}).json(), c.patch("/b/2", json={"nickname": None}).json()
    return ra == {"name": None, "nickname": None} and rb == {"name": "Ann", "nickname": None}, (
        f"PATCH {{\"nickname\": null}} with model_dump(): {ra}; with exclude_unset=True: {rb}")


def model_copy_unvalidated():
    class Item(BaseModel):
        name: str
        price: float

    class ItemPatch(BaseModel):
        name: str | None = None
        price: float | None = None

    stored = {1: Item(name="pen", price=2.5), 2: Item(name="pen", price=2.5)}
    app = FastAPI()

    @app.patch("/a/{i}")
    def a(i: int, p: ItemPatch) -> Item:
        stored[i] = stored[i].model_copy(update=p.model_dump(exclude_unset=True))
        return stored[i]

    @app.patch("/b/{i}")
    def b(i: int, p: ItemPatch) -> Item:
        try:
            stored[i] = Item.model_validate(stored[i].model_dump() | p.model_dump(exclude_unset=True))
        except ValidationError as e:
            raise RequestValidationError(e.errors(include_url=False))
        return stored[i]

    c = client(app)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        ra = c.patch("/a/1", json={"price": None})
    rb = c.patch("/b/2", json={"price": None})
    return ra.status_code == 200 and stored[1].price is None and rb.status_code == 422 and stored[2].price == 2.5, (
        f"model_copy(update=) with price null: {ra.status_code} {ra.text}, stored price {stored[1].price}; "
        f"model_validate of the merge: {rb.status_code}, stored price {stored[2].price}")


# ---------- security, CORS and cookies ----------

def cors_wildcard_credentials():
    def build(origins):
        app = FastAPI()
        app.add_middleware(CORSMiddleware, allow_origins=origins, allow_credentials=True,
                           allow_methods=["*"], allow_headers=["*"])

        @app.get("/me")
        def me():
            return {}

        return client(app)

    evil = {"Origin": "https://evil.example"}
    pre = {**evil, "Access-Control-Request-Method": "GET"}
    bad, good = build(["*"]), build(["https://app.example"])
    a, p = bad.get("/me", headers=evil).headers, bad.options("/me", headers=pre).headers
    b = good.get("/me", headers=evil).headers
    ok = good.get("/me", headers={"Origin": "https://app.example"}).headers.get("access-control-allow-origin")
    return (a.get("access-control-allow-origin") == "https://evil.example" and a.get("access-control-allow-credentials") == "true"
            and p.get("access-control-allow-origin") == "https://evil.example"
            and b.get("access-control-allow-origin") is None and ok == "https://app.example"), (
        f"Origin evil.example got allow-origin {a.get('access-control-allow-origin')} with credentials "
        f"{a.get('access-control-allow-credentials')} (preflight too); explicit list: evil got {b.get('access-control-allow-origin')}, app got {ok}")


def cors_500_no_header():
    origin = {"Origin": "http://localhost:3000"}

    def build(kind):
        app = FastAPI()
        if kind == "handler":
            @app.exception_handler(Exception)
            async def h(request, exc):
                return JSONResponse({"detail": "internal"}, status_code=500)
        if kind == "middleware":
            @app.middleware("http")
            async def catch(request, call_next):
                try:
                    return await call_next(request)
                except Exception:
                    return JSONResponse({"detail": "internal"}, status_code=500)

        @app.get("/boom")
        def boom():
            raise ValueError("bug")

        @app.get("/missing")
        def missing():
            raise HTTPException(404)

        app.add_middleware(CORSMiddleware, allow_origins=["http://localhost:3000"])
        return client(app)

    plain, handler, mw = build(None), build("handler"), build("middleware")
    a = plain.get("/boom", headers=origin)
    n = plain.get("/missing", headers=origin)
    h = handler.get("/boom", headers=origin)
    m = mw.get("/boom", headers=origin)
    hdr = "access-control-allow-origin"
    return (a.status_code == 500 and a.headers.get(hdr) is None and n.headers.get(hdr) is not None
            and h.headers.get(hdr) is None and m.status_code == 500 and m.headers.get(hdr) is not None), (
        f"unhandled error: {a.status_code} with allow-origin {a.headers.get(hdr)}; 404: {n.headers.get(hdr)}; "
        f"exception_handler(Exception): {h.headers.get(hdr)}; catch-all middleware added before CORS: {m.headers.get(hdr)}")


def bearer_not_verified():
    secret = b"test-only-key"
    oauth2 = OAuth2PasswordBearer(tokenUrl="token")

    def sign(user):
        return f"{user}.{hmac.new(secret, user.encode(), 'sha256').hexdigest()}"

    def current_user(token: Annotated[str, Depends(oauth2)]):
        user, _, sig = token.partition(".")
        if not hmac.compare_digest(sig, hmac.new(secret, user.encode(), "sha256").hexdigest()):
            raise HTTPException(401, "invalid token", headers={"WWW-Authenticate": "Bearer"})
        return user

    app = FastAPI()

    @app.get("/me")
    def me(token: Annotated[str, Depends(oauth2)]):
        return {"ok": True}

    @app.get("/fixed")
    def fixed(user: Annotated[str, Depends(current_user)]):
        return {"user": user}

    c = client(app)
    forged = {"Authorization": "Bearer literally-anything"}
    a, b = c.get("/me", headers=forged).status_code, c.get("/fixed", headers=forged).status_code
    good = c.get("/fixed", headers={"Authorization": f"Bearer {sign('ann')}"}).status_code
    return a == 200 and b == 401 and good == 200, (
        f"Bearer literally-anything got {a}; verifying the token: forged {b}, signed {good}")


def set_cookie_insecure():
    app = FastAPI()

    @app.post("/login")
    def login(response: Response):
        response.set_cookie("session", "tok")
        return {"ok": True}

    @app.post("/fixed")
    def fixed(response: Response):
        response.set_cookie("session", "tok", httponly=True, secure=True)
        return {"ok": True}

    c = client(app)
    a, b = c.post("/login").headers.get("set-cookie"), c.post("/fixed").headers.get("set-cookie")
    return "HttpOnly" not in a and "Secure" not in a and "HttpOnly" in b and "Secure" in b, (
        f"set_cookie defaults: {a}; with httponly and secure: {b}")


def cookie_lost_on_return():
    app = FastAPI()

    @app.post("/lost")
    def lost(response: Response):
        response.set_cookie("session", "tok", httponly=True, secure=True)
        return JSONResponse({"ok": True})

    @app.post("/kept")
    def kept():
        r = JSONResponse({"ok": True})
        r.set_cookie("session", "tok", httponly=True, secure=True)
        return r

    c = client(app)
    a, b = c.post("/lost").headers.get("set-cookie"), c.post("/kept").headers.get("set-cookie")
    return a is None and b is not None and "session=tok" in b, (
        f"cookie on the injected Response, then return JSONResponse: set-cookie {a}; set on the returned JSONResponse: {b.split(';')[0] if b else b}")


# ---------- testing with TestClient ----------

def overrides_leak():
    def get_user():
        return "real-user"

    app = FastAPI()

    @app.get("/who")
    def who(user: Annotated[str, Depends(get_user)]):
        return {"user": user}

    tc = client(app)

    def test_admin_page():
        app.dependency_overrides[get_user] = lambda: "fake-admin"
        assert tc.get("/who").json() == {"user": "fake-admin"}

    def test_normal_page():
        return tc.get("/who").json()["user"]

    @contextmanager
    def fixture():
        try:
            yield
        finally:
            app.dependency_overrides.clear()

    test_admin_page()
    leaked = test_normal_page()
    app.dependency_overrides.clear()
    with fixture():
        test_admin_page()
    with fixture():
        clean = test_normal_page()
    return leaked == "fake-admin" and clean == "real-user", (
        f"the test after an override, with none of its own, saw {leaked!r}; with a fixture that clears overrides, {clean!r}")


def override_key_mismatch():
    def _load_settings():
        return {"db": "prod"}

    get_settings = lru_cache(_load_settings)
    app = FastAPI()

    @app.get("/db")
    def db(s: Annotated[dict, Depends(get_settings)]):
        return s

    tc = client(app)
    app.dependency_overrides[_load_settings] = lambda: {"db": "test"}
    a = tc.get("/db").json()
    app.dependency_overrides.clear()
    app.dependency_overrides[get_settings] = lambda: {"db": "test"}
    b = tc.get("/db").json()
    app.dependency_overrides.clear()
    return a == {"db": "prod"} and b == {"db": "test"}, (
        f"override keyed on the undecorated function served {a}; keyed on the object in Depends(), {b}")


def lifespan_skipped_in_tests():
    runs = []

    @asynccontextmanager
    async def lifespan(app):
        runs.append(1)
        app.state.pool = "ready"
        yield

    app = FastAPI(lifespan=lifespan)

    @app.get("/")
    def root(request: Request):
        return {"pool": getattr(request.app.state, "pool", None)}

    plain = client(app).get("/").json()
    a = len(runs)
    asgi(app, lambda c: c.get("/"))
    b = len(runs)
    with TestClient(app) as tc:
        inside = tc.get("/").json()
    return a == 0 and b == 0 and len(runs) == 1 and inside == {"pool": "ready"}, (
        f"lifespan runs: plain TestClient(app) {a}, httpx.ASGITransport {b - a}, with TestClient(app) {len(runs) - b}; "
        f"app.state.pool was {plain['pool']} then {inside['pool']}")


def on_event_ignored():
    calls = []

    @asynccontextmanager
    async def lifespan(app):
        calls.append("lifespan")
        yield

    with warnings.catch_warnings(record=True) as w:
        warnings.simplefilter("always")
        app = FastAPI(lifespan=lifespan)

        @app.on_event("startup")
        def startup():
            calls.append("on_event")

    @asynccontextmanager
    async def lifespan_fixed(app):
        calls.append("lifespan_fixed")
        calls.append("startup_work")
        yield

    fixed = FastAPI(lifespan=lifespan_fixed)
    with TestClient(app):
        pass
    with TestClient(fixed):
        pass
    warned = sorted({x.category.__name__ for x in w})
    return "on_event" not in calls and "startup_work" in calls, (
        f"with lifespan= set, @app.on_event('startup') ran {calls.count('on_event')} times, only signal {warned}; "
        f"the same work inside lifespan ran {calls.count('startup_work')} time")


# ---------- background work and files ----------

def background_fails_after_200():
    jobs = {}

    def send_email():
        raise RuntimeError("SMTP down")

    def run_job(job_id):
        try:
            send_email()
            jobs[job_id] = "sent"
        except Exception as e:
            jobs[job_id] = f"failed: {e}"

    app = FastAPI()

    @app.post("/signup")
    def signup(tasks: BackgroundTasks):
        tasks.add_task(send_email)
        return {"status": "email sent"}

    @app.post("/fixed", status_code=202)
    def signup_fixed(tasks: BackgroundTasks):
        job_id = str(uuid4())
        jobs[job_id] = "queued"
        tasks.add_task(run_job, job_id)
        return {"job": job_id}

    @app.get("/jobs/{job_id}")
    def job(job_id: str):
        return {"status": jobs[job_id]}

    c = client(app)
    a = c.post("/signup")
    b = c.post("/fixed")
    status = c.get(f"/jobs/{b.json()['job']}").json()["status"]
    return a.status_code == 200 and b.status_code == 202 and status.startswith("failed"), (
        f"task raised RuntimeError, client got {a.status_code} {a.text}; 202 plus job record: {b.status_code}, job {status!r}")


def upload_read_twice():
    app = FastAPI()

    @app.post("/twice")
    async def twice(file: UploadFile):
        checked = await file.read()
        saved = await file.read()
        return {"checked": len(checked), "saved": len(saved)}

    @app.post("/seek")
    async def seek(file: UploadFile):
        checked = await file.read()
        await file.seek(0)
        saved = await file.read()
        return {"checked": len(checked), "saved": len(saved)}

    c = client(app)
    files = {"file": ("a.txt", b"hello world")}
    a, b = c.post("/twice", files=files).json(), c.post("/seek", files=files).json()
    return a == {"checked": 11, "saved": 0} and b == {"checked": 11, "saved": 11}, (
        f"read() twice: {a}; seek(0) between: {b}")


# ---------- settings ----------

def dotenv_cwd_only():
    with tempfile.TemporaryDirectory() as d:
        root = Path(d)
        (root / ".env").write_text("DATABASE_URL=postgresql:///from_dotenv\n")
        (root / "app").mkdir()

        class Settings(BaseSettings):
            model_config = SettingsConfigDict(env_file=".env")
            database_url: str = "postgresql:///dev"

        class Fixed(BaseSettings):
            model_config = SettingsConfigDict(env_file=root / ".env")
            database_url: str

        class FixedNoFile(BaseSettings):
            model_config = SettingsConfigDict(env_file=root / "missing.env")
            database_url: str

        here = os.getcwd()
        try:
            os.chdir(root / "app")
            a, b = Settings().database_url, Fixed().database_url
            try:
                FixedNoFile()
                loud = "no error"
            except ValidationError as e:
                loud = e.errors()[0]["type"]
        finally:
            os.chdir(here)
    return a == "postgresql:///dev" and b == "postgresql:///from_dotenv" and loud == "missing", (
        f"started one folder down: env_file=\".env\" gave {a}; path from the settings file gave {b}; no default and no value: {loud}")


def shell_env_beats_dotenv():
    with tempfile.TemporaryDirectory() as d:
        env_test = Path(d) / ".env.test"
        env_test.write_text("DATABASE_URL=postgresql:///app_test\n")

        class Settings(BaseSettings):
            database_url: str

        os.environ["DATABASE_URL"] = "postgresql:///app_dev"
        try:
            a = Settings(_env_file=env_test).database_url
            b = Settings(_env_file=env_test, database_url="postgresql:///app_test").database_url
        finally:
            del os.environ["DATABASE_URL"]
    return a == "postgresql:///app_dev" and b.endswith("_test"), (
        f"DATABASE_URL exported in the shell plus _env_file=.env.test gave {a}; passing it in code gave {b}")


def lru_settings_stale():
    class Settings(BaseSettings):
        database_url: str = "postgresql:///dev"

    @lru_cache
    def get_settings():
        return Settings()

    app = FastAPI()

    @app.get("/db")
    def db(s: Annotated[Settings, Depends(get_settings)]):
        return {"url": s.database_url}

    c = client(app)
    try:
        first = c.get("/db").json()["url"]
        os.environ["DATABASE_URL"] = "postgresql:///app_test"
        second = c.get("/db").json()["url"]
        get_settings.cache_clear()
        third = c.get("/db").json()["url"]
    finally:
        os.environ.pop("DATABASE_URL", None)
    return first == second == "postgresql:///dev" and third == "postgresql:///app_test", (
        f"set DATABASE_URL after the first request: still {second}; after get_settings.cache_clear(): {third}")


def url_trailing_slash():
    class Settings(BaseSettings):
        cors_origins: list[AnyHttpUrl] = []

    os.environ["CORS_ORIGINS"] = '["http://localhost:3000"]'
    try:
        origins = [str(o) for o in Settings().cors_origins]
    finally:
        del os.environ["CORS_ORIGINS"]

    def build(allowed):
        app = FastAPI()
        app.add_middleware(CORSMiddleware, allow_origins=allowed)

        @app.get("/")
        def root():
            return {}

        return client(app).get("/", headers={"Origin": "http://localhost:3000"}).headers.get("access-control-allow-origin")

    a = build(origins)
    b = build([o.rstrip("/") for o in origins])
    return origins == ["http://localhost:3000/"] and a is None and b == "http://localhost:3000", (
        f"CORS_ORIGINS http://localhost:3000 read as {origins}; allow-origin header {a}; after rstrip('/'): {b}")


# ---------- run ----------

saved_env = {k: os.environ.pop(k) for k in ("DATABASE_URL", "CORS_ORIGINS") if k in os.environ}
with psycopg.connect("dbname=postgres", autocommit=True) as admin:
    pg = admin.execute("show server_version").fetchone()[0]
    admin.execute(f"create database {DB}")

print(f"Python {sys.version.split()[0]} | fastapi {md.version('fastapi')} | starlette {md.version('starlette')} | "
      f"pydantic {md.version('pydantic')} | pydantic-settings {md.version('pydantic-settings')} | "
      f"httpx {md.version('httpx')} | sqlalchemy {md.version('sqlalchemy')} | psycopg {md.version('psycopg')} | "
      f"Postgres {pg} (scratch database {DB})")

try:
    engine = create_engine(URL)
    Session = sessionmaker(engine)
    Base.metadata.create_all(engine)

    check("commit-after-yield", commit_after_yield)
    check("returned-error-commits", returned_error_commits)
    check("async-blocking", async_blocking)
    check("threadpool-exceeds-pool", threadpool_exceeds_pool)

    check("post-200", post_200)
    check("broad-except-500", broad_except_500)
    check("return-httpexception", return_httpexception)
    check("optional-return-null", optional_return_null)
    check("handler-wrong-httpexception", handler_wrong_httpexception)
    check("content-type-422", content_type_422)

    check("route-order", route_order)
    check("list-query-body", list_query_body)
    check("slash-redirect-307", slash_redirect_307)

    check("no-response-model", no_response_model)
    check("response-bypasses-model", response_bypasses_model)
    check("validation-echoes-input", validation_echoes_input)
    check("decimal-wire-float", decimal_wire_float)

    check("extra-ignored", extra_ignored)
    check("blank-string", blank_string)
    check("optional-required", optional_required)
    check("lax-coercion", lax_coercion)
    check("naive-datetime-input", naive_datetime_input)
    check("alias-drops-name", alias_drops_name)

    check("patch-wipes-fields", patch_wipes_fields)
    check("field-default-once", field_default_once)
    check("model-copy-unvalidated", model_copy_unvalidated)

    check("cors-wildcard-credentials", cors_wildcard_credentials)
    check("bearer-not-verified", bearer_not_verified)
    check("set-cookie-insecure", set_cookie_insecure)
    check("cors-500-no-header", cors_500_no_header)
    check("cookie-lost-on-return", cookie_lost_on_return)

    check("overrides-leak", overrides_leak)
    check("lifespan-skipped-in-tests", lifespan_skipped_in_tests)
    check("override-key-mismatch", override_key_mismatch)
    check("on-event-ignored", on_event_ignored)

    check("background-fails-after-200", background_fails_after_200)
    check("upload-read-twice", upload_read_twice)

    check("dotenv-cwd-only", dotenv_cwd_only)
    check("shell-env-beats-dotenv", shell_env_beats_dotenv)
    check("lru-settings-stale", lru_settings_stale)
    check("url-trailing-slash", url_trailing_slash)
    engine.dispose()
finally:
    with psycopg.connect("dbname=postgres", autocommit=True) as admin:
        admin.execute(f"drop database if exists {DB} with (force)")
    os.environ.update(saved_env)

print(f"\n{statuses.count('HOLDS')} of {len(statuses)} footguns still hold. Scratch database dropped.")
sys.exit(0 if all(s in ("HOLDS", "SKIP ") for s in statuses) else 1)
