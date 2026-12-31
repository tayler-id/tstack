# /// script
# requires-python = ">=3.12"
# dependencies = ["sqlalchemy", "psycopg[binary]", "alembic"]
# ///
"""Rerun every entry in footguns/sqlalchemy-alembic.md on this machine.

Each check sets off one footgun on purpose and runs its fix. HOLDS means both still behave as
the row says with the versions installed today. GONE means a version changed it, so the row
needs updating. SKIP means the check can't run here. Needs a local Postgres where you can create
a database, and uv on PATH (two checks compare against SQLAlchemy 2.0).

Run: uv run ~/.claude/skills/tr-spec/footguns/checks/sqlalchemy-alembic.py
"""
import datetime as dt
import enum
import importlib.metadata as md
import os
import subprocess
import sys
import threading
import time
import warnings
from decimal import Decimal

import psycopg
from alembic.autogenerate import compare_metadata, produce_migrations, render_python_code
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import (CheckConstraint, Column, Computed, DateTime, Enum, ForeignKey, Integer, MetaData,
                        Numeric, String, Table, Text, UniqueConstraint, and_, create_engine, event, func,
                        insert, or_, select, text, update)
from sqlalchemy.dialects.postgresql import ARRAY, JSONB
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import (CompileError, DataError, IntegrityError, MultipleResultsFound, NotSupportedError,
                            OperationalError, PendingRollbackError, ProgrammingError, TimeoutError as PoolTimeout)
from sqlalchemy.ext.mutable import MutableDict, MutableList
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column, relationship, sessionmaker, validates
from sqlalchemy.orm.exc import DetachedInstanceError
from sqlalchemy.schema import CreateTable

DB = f"footgun_sa_{os.getpid()}"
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


def q(sql, eng=None):
    with (eng or engine).connect() as c:
        return c.execute(text(sql)).scalar()


def rows(sql, eng=None):
    with (eng or engine).connect() as c:
        return [tuple(r) for r in c.execute(text(sql)).all()]


def ddl(sql, eng=None):
    with (eng or engine).begin() as c:
        c.exec_driver_sql(sql)


def raises(fn, error):
    try:
        fn()
        return False
    except error:
        return True


def ops(fn, eng=None):
    with (eng or engine).begin() as c:
        fn(Operations(MigrationContext.configure(c)))


def diffs_for(meta, prefix, **opts):
    with engine.connect() as c:
        found = compare_metadata(MigrationContext.configure(c, opts=opts), meta)
    flat = [d for item in found for d in (item if isinstance(item, list) else [item])]

    def table_of(d):
        if d[0] in ("add_table", "remove_table"):
            return d[1].name
        if d[0] in ("add_column", "remove_column") or d[0].startswith("modify_"):
            return d[2]
        return getattr(getattr(d[1], "table", None), "name", "")
    return [d for d in flat if table_of(d).startswith(prefix)]


def on_sqlalchemy_20(code):
    return subprocess.run(["uv", "run", "--no-project", "--quiet", "--with", "sqlalchemy>=2.0,<2.1",
                           "--with", "psycopg[binary]", "python", "-c", code],
                          capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=180)


class Base(DeclarativeBase):
    pass


class Member(Base):
    __tablename__ = "member"
    id: Mapped[int] = mapped_column(primary_key=True)
    email: Mapped[str] = mapped_column(unique=True)


# ---------- sessions and transactions ----------

def session_no_commit():
    with Session(engine) as s:
        s.add(Member(email="snc1@x"))
    with engine.connect() as c:
        c.execute(insert(Member).values(email="snc2@x"))
    bad = q("select count(*) from member where email like 'snc%'")
    with Session(engine) as s, s.begin():
        s.add(Member(email="snc3@x"))
    with engine.begin() as c:
        c.execute(insert(Member).values(email="snc4@x"))
    good = q("select count(*) from member where email like 'snc%'")
    return bad == 0 and good == 2, (f"Session() and engine.connect() blocks with no commit saved {bad} of 2 rows; "
                                    f"with s.begin() and engine.begin() saved {good} of 2")


def add_no_raise():
    with Session(engine) as s:
        s.add(Member(email="dup@x"))
        s.commit()
        s.add(Member(email="dup@x"))
        try:
            s.commit()
            return False, "duplicate commit succeeded"
        except IntegrityError as e:
            s.rollback()
            code, name = e.orig.sqlstate, e.orig.diag.constraint_name
    return code == "23505" and name == "member_email_key", (
        f"db.add of a duplicate raised nothing; commit raised IntegrityError sqlstate={code} constraint={name}")


def pending_rollback():
    with Session(engine) as s:
        s.add(Member(email="dup@x"))
        try:
            s.commit()
        except IntegrityError:
            pass
        bad = raises(lambda: s.execute(select(Member)).all(), PendingRollbackError)
        s.rollback()
        n = len(s.execute(select(Member).where(Member.email == "dup@x")).all())
    return bad and n == 1, (f"query after a caught IntegrityError {'raised PendingRollbackError' if bad else 'worked'}; "
                            f"after db.rollback() it returned {n} row")


def detached():
    s = Session(engine)
    m = Member(email="det1@x")
    s.add(m)
    s.commit()
    s.close()
    bad = raises(lambda: m.email, DetachedInstanceError)
    s = Session(engine)
    m2 = Member(email="det2@x")
    s.add(m2)
    s.commit()
    s.refresh(m2)
    s.close()
    s = sessionmaker(engine, expire_on_commit=False)()
    m3 = Member(email="det3@x")
    s.add(m3)
    s.commit()
    s.close()
    return bad and m2.email == "det2@x" and m3.email == "det3@x", (
        f"reading a row after commit + close {'raised DetachedInstanceError' if bad else 'worked'}; "
        f"refresh before close read {m2.email!r}; expire_on_commit=False read {m3.email!r}")


def autoflush_off():
    SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    with SessionLocal() as s:
        s.add(Member(email="af@x"))
        bad = s.scalar(select(Member).where(Member.email == "af@x"))
    with Session(engine) as s:
        s.add(Member(email="af@x"))
        good = s.scalar(select(Member).where(Member.email == "af@x"))
    return bad is None and good is not None, (f"lookup of a just-added email with autoflush=False found {bad}; "
                                              f"with the default it found {'the row' if good else None}")


def refresh_discards():
    with Session(engine) as s:
        m = Member(email="rd1@x")
        s.add(m)
        s.commit()
        m.email = "rd2@x"
        s.refresh(m)
        after = m.email
        s.commit()
        mid = m.id
    stored = q(f"select email from member where id = {mid}")
    with Session(engine) as s:
        m = s.get(Member, mid)
        m.email = "rd3@x"
        s.commit()
        s.refresh(m)
        fixed = m.email
    return after == "rd1@x" and stored == "rd1@x" and fixed == "rd3@x", (
        f"set email to rd2, refresh, commit: object read {after!r}, table holds {stored!r}; "
        f"commit then refresh kept {fixed!r}")


def text_autoflush():
    code = (f"import sqlalchemy as sa\n"
            f"from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, Session\n"
            f"class B(DeclarativeBase): pass\n"
            f"class M(B):\n"
            f"    __tablename__ = 'member'\n"
            f"    id: Mapped[int] = mapped_column(primary_key=True)\n"
            f"    email: Mapped[str]\n"
            f"with Session(sa.create_engine('{URL}')) as s:\n"
            f"    s.add(M(email='ta@x'))\n"
            f"    print(sa.__version__, s.execute(sa.text(\"select count(*) from member where email = 'ta@x'\")).scalar())\n")
    r = on_sqlalchemy_20(code)
    if r.returncode != 0:
        return None, f"could not run SQLAlchemy 2.0: {(r.stderr.strip().splitlines() or ['?'])[-1][:80]}"
    old_version, old_count = r.stdout.split()
    with Session(engine) as s:
        s.add(Member(email="ta@x"))
        now_count = s.execute(text("select count(*) from member where email = 'ta@x'")).scalar()
        s.rollback()
        s.add(Member(email="ta@x"))
        with s.no_autoflush:
            fixed = s.execute(text("select count(*) from member where email = 'ta@x'")).scalar()
        s.rollback()
        s.add(Member(email="dup@x"))
        at_text = raises(lambda: s.execute(text("select 1")), IntegrityError)
        s.rollback()
        s.add(Member(email="dup@x"))
        at_flush = raises(s.flush, IntegrityError)
        s.rollback()
    return now_count == 1 and old_count == "0" and fixed == 0 and at_text and at_flush, (
        f"raw count with one pending row: {now_count} on {md.version('sqlalchemy')}, {old_count} on {old_version}; "
        f"a pending duplicate raised IntegrityError at text(): {at_text}; no_autoflush gave {fixed}; "
        f"flush() in the try raised it there: {at_flush}")


def shared_session():
    def two_requests(session_for):
        a_flushed, b_done = threading.Event(), threading.Event()
        result = {}

        def request_a():
            s = session_for()
            s.add(Member(email="shared-a@x"))
            s.flush()
            a_flushed.set()
            b_done.wait(5)
            s.commit()
            result["a"] = "committed with no error"

        def request_b():
            a_flushed.wait(5)
            s = session_for()
            s.add(Member(email="dup@x"))
            try:
                s.flush()
            except IntegrityError:
                s.rollback()
            b_done.set()

        threads = [threading.Thread(target=request_a), threading.Thread(target=request_b)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(10)
        n = q("select count(*) from member where email = 'shared-a@x'")
        ddl("delete from member where email = 'shared-a@x'")
        return n, result.get("a")

    shared = Session(engine)
    bad, a_said = two_requests(lambda: shared)
    shared.close()
    opened = []

    def per_request():
        opened.append(Session(engine))
        return opened[-1]
    good, _ = two_requests(per_request)
    for s in opened:
        s.close()
    return bad == 0 and a_said == "committed with no error" and good == 1, (
        f"one module-level session: request A {a_said}, request B's rollback left A's row count at {bad}; "
        f"a session per request saved {good}")


def psycopg_savepoint():
    ddl("create table psp (id int)")
    conn = psycopg.connect(dbname=DB)
    conn.execute("select 1")
    with conn.transaction():
        conn.execute("insert into psp values (1)")
    conn.close()
    bad = q("select count(*) from psp")
    with psycopg.connect(dbname=DB, autocommit=True) as conn:
        with conn.transaction():
            conn.execute("insert into psp values (2)")
    good = q("select count(*) from psp")
    return bad == 0 and good == 1, (f"conn.transaction() after an earlier execute saved {bad} rows after close; "
                                    f"on an autocommit connection it saved {good}")


# ---------- queries ----------

class WhereBase(DeclarativeBase):
    pass


class Row(WhereBase):
    __tablename__ = "wh_row"
    id: Mapped[int] = mapped_column(primary_key=True)
    a: Mapped[int]
    b: Mapped[int]
    deleted_at: Mapped[dt.datetime | None]


def where_rows():
    WhereBase.metadata.create_all(engine)
    if q("select count(*) from wh_row"):
        return
    with Session(engine) as s:
        s.add_all([Row(id=1, a=1, b=2), Row(id=2, a=1, b=3, deleted_at=dt.datetime(2026, 1, 1)), Row(id=3, a=5, b=2)])
        s.commit()


def count(stmt):
    with Session(engine) as s:
        return len(s.scalars(stmt).all())


def where_and_or():
    where_rows()
    sql = str(select(Row.id).where(Row.a == 1 and Row.b == 2).compile()).split("WHERE")[1].strip()
    bad_and = count(select(Row).where(Row.a == 1 and Row.b == 2))
    bad_or = count(select(Row).where(Row.a == 1 or Row.b == 2))
    good_and = count(select(Row).where(and_(Row.a == 1, Row.b == 2)))
    good_or = count(select(Row).where(or_(Row.a == 1, Row.b == 2)))
    return (bad_and, bad_or, good_and, good_or) == (2, 2, 1, 3), (
        f"'a == 1 and b == 2' compiled to WHERE {sql} and matched {bad_and} rows, 'or' matched {bad_or}; "
        f"and_() matched {good_and}, or_() matched {good_or}")


def where_is_none():
    where_rows()
    sql = str(select(Row.id).where(Row.deleted_at is None).compile()).split("WHERE")[1].strip()
    bad_none = count(select(Row).where(Row.deleted_at is None))
    bad_in = count(select(Row).where(Row.a in [1, 5]))
    good_none = count(select(Row).where(Row.deleted_at.is_(None)))
    good_in = count(select(Row).where(Row.a.in_([1, 5])))
    return (bad_none, bad_in, good_none, good_in) == (0, 0, 2, 3), (
        f"'deleted_at is None' compiled to WHERE {sql}: {bad_none} rows, 'a in [1, 5]': {bad_in} rows; "
        f".is_(None) found {good_none}, .in_() found {good_in}")


def join_duplicates():
    class B(DeclarativeBase):
        pass

    class Parent(B):
        __tablename__ = "jd_parent"
        id: Mapped[int] = mapped_column(primary_key=True)
        kids: Mapped[list["Kid"]] = relationship()

    class Kid(B):
        __tablename__ = "jd_kid"
        id: Mapped[int] = mapped_column(primary_key=True)
        parent_id: Mapped[int] = mapped_column(ForeignKey("jd_parent.id"))
        name: Mapped[str]
    B.metadata.create_all(engine)
    with Session(engine) as s:
        s.add(Parent(id=1, kids=[Kid(id=1, name="x1"), Kid(id=2, name="x2")]))
        s.commit()
        bad = s.scalars(select(Parent).join(Parent.kids).where(Kid.name.like("x%"))).all()
        good = s.scalars(select(Parent).where(Parent.kids.any(Kid.name.like("x%")))).all()
    return len(bad) == 2 and len({id(p) for p in bad}) == 1 and len(good) == 1, (
        f"join to a collection returned {len(bad)} results for {len({id(p) for p in bad})} parent; .any() returned {len(good)}")


def scalar_picks_one():
    sent = []

    def log(conn, cursor, statement, *args):
        sent.append(statement)
    with Session(engine) as s:
        s.add_all([Member(email="ann1@x"), Member(email="ann2@x")])
        s.commit()
        stmt = select(Member).where(Member.email.like("ann%"))
        picked = s.scalar(stmt)
        event.listen(engine, "before_cursor_execute", log)
        try:
            s.scalars(stmt).first()
        finally:
            event.remove(engine, "before_cursor_execute", log)
        loud = raises(lambda: s.execute(stmt).scalar_one_or_none(), MultipleResultsFound)
    no_limit = "LIMIT" not in sent[-1].upper()
    return picked is not None and no_limit and loud, (
        f"scalar() on 2 matches returned {picked.email!r} with no error; first() sent no LIMIT: {no_limit}; "
        f"scalar_one_or_none() raised MultipleResultsFound: {loud}")


# ---------- relationships and bulk writes ----------

def orm_set_null():
    class B(DeclarativeBase):
        pass

    class Parent(B):
        __tablename__ = "osn_parent"
        id: Mapped[int] = mapped_column(primary_key=True)
        kids: Mapped[list["Kid"]] = relationship(back_populates="parent")

    class Kid(B):
        __tablename__ = "osn_kid"
        id: Mapped[int] = mapped_column(primary_key=True)
        parent_id: Mapped[int | None] = mapped_column(ForeignKey("osn_parent.id", ondelete="CASCADE"))
        parent: Mapped[Parent] = relationship(back_populates="kids")

    class Parent2(B):
        __tablename__ = "osn_parent2"
        id: Mapped[int] = mapped_column(primary_key=True)
        kids: Mapped[list["Kid2"]] = relationship(cascade="all, delete-orphan", passive_deletes=True)

    class Kid2(B):
        __tablename__ = "osn_kid2"
        id: Mapped[int] = mapped_column(primary_key=True)
        parent_id: Mapped[int | None] = mapped_column(ForeignKey("osn_parent2.id", ondelete="CASCADE"))
    B.metadata.create_all(engine)
    with Session(engine) as s:
        s.add(Parent(id=1, kids=[Kid(id=1), Kid(id=2)]))
        s.add(Parent2(id=1, kids=[Kid2(id=1), Kid2(id=2)]))
        s.commit()
        s.delete(s.get(Parent, 1))
        s.delete(s.get(Parent2, 1))
        s.commit()
    bad = rows("select id, parent_id from osn_kid order by id")
    good = q("select count(*) from osn_kid2")
    return bad == [(1, None), (2, None)] and good == 0, (
        f"deleting the parent with ON DELETE CASCADE left the children as {bad}; "
        f"with passive_deletes=True {good} children remain")


def backref_not_added():
    class B(DeclarativeBase):
        pass

    class Parent(B):
        __tablename__ = "bna_parent"
        id: Mapped[int] = mapped_column(primary_key=True)
        kids: Mapped[list["Kid"]] = relationship(back_populates="parent")

    class Kid(B):
        __tablename__ = "bna_kid"
        id: Mapped[int] = mapped_column(primary_key=True)
        parent_id: Mapped[int] = mapped_column(ForeignKey("bna_parent.id"))
        parent: Mapped[Parent] = relationship(back_populates="kids")
    B.metadata.create_all(engine)
    with Session(engine) as s:
        p = Parent(id=1)
        s.add(p)
        s.commit()
        with warnings.catch_warnings(record=True) as w:
            warnings.simplefilter("always")
            k = Kid(id=1)
            k.parent = p
            s.commit()
        bad = q("select count(*) from bna_kid")
        k2 = Kid(id=2)
        k2.parent = p
        s.add(k2)
        s.commit()
        good = q("select count(*) from bna_kid")
    warned = any("not in session" in str(x.message) for x in w)
    return bad == 0 and warned and good == 1, (
        f"kid.parent = parent then commit saved {bad} rows, with only a warning; with db.add(kid) saved {good}")


def fk_id_stale():
    class B(DeclarativeBase):
        pass

    class Parent(B):
        __tablename__ = "fis_parent"
        id: Mapped[int] = mapped_column(primary_key=True)

    class Kid(B):
        __tablename__ = "fis_kid"
        id: Mapped[int] = mapped_column(primary_key=True)
        parent_id: Mapped[int] = mapped_column(ForeignKey("fis_parent.id"))
        parent: Mapped[Parent] = relationship()
    B.metadata.create_all(engine)
    with Session(engine) as s:
        s.add_all([Parent(id=1), Parent(id=2), Kid(id=1, parent_id=1)])
        s.commit()
    with Session(engine) as s:
        k = s.get(Kid, 1)
        k.parent
        k.parent_id = 2
        s.flush()
        after_flush = k.parent.id
    with sessionmaker(engine, expire_on_commit=False)() as s:
        k = s.get(Kid, 1)
        k.parent
        k.parent_id = 2
        s.commit()
        after_commit = k.parent.id
    with Session(engine) as s:
        k = s.get(Kid, 1)
        k.parent
        k.parent = s.get(Parent, 1)
        s.flush()
        fixed = (k.parent.id, k.parent_id)
    return after_flush == 1 and after_commit == 1 and fixed == (1, 1), (
        f"after kid.parent_id = 2, kid.parent.id read {after_flush} after flush and {after_commit} after commit "
        f"with expire_on_commit=False; kid.parent = p1 gave (parent.id, parent_id) {fixed}")


def bulk_update_skips_validates():
    class B(DeclarativeBase):
        pass

    class Widget(B):
        __tablename__ = "busv_widget"
        id: Mapped[int] = mapped_column(primary_key=True)
        name: Mapped[str]

        @validates("name")
        def strip(self, key, value):
            return value.strip()
    B.metadata.create_all(engine)
    with Session(engine) as s:
        s.add(Widget(id=1, name="x"))
        s.commit()
        s.execute(update(Widget).where(Widget.id == 1).values(name="  padded  "))
        s.commit()
        bad = q("select name from busv_widget")
        s.get(Widget, 1).name = "  padded  "
        s.commit()
        good = q("select name from busv_widget")
    return bad == "  padded  " and good == "padded", (
        f"update(Widget).values() skipped @validates and stored {bad!r}; setting the attribute stored {good!r}")


# ---------- column types ----------

def enum_name():
    class Status(enum.Enum):
        DRAFT = "draft"
        ISSUED = "issued"

    class B(DeclarativeBase):
        pass

    class Quote(B):
        __tablename__ = "en_quote"
        id: Mapped[int] = mapped_column(primary_key=True)
        status: Mapped[Status] = mapped_column(Enum(Status, name="en_status"))

    class Quote2(B):
        __tablename__ = "en_quote2"
        id: Mapped[int] = mapped_column(primary_key=True)
        status: Mapped[Status] = mapped_column(
            Enum(Status, name="en_status2", values_callable=lambda e: [m.value for m in e]))
    B.metadata.create_all(engine)
    with Session(engine) as s:
        s.add_all([Quote(id=1, status=Status.DRAFT), Quote2(id=1, status=Status.DRAFT)])
        s.commit()
    bad = q("select status::text from en_quote")
    raw_refused = raises(lambda: ddl("insert into en_quote values (2, 'draft')"), DataError)
    good = q("select status::text from en_quote2")
    with Session(engine) as s:
        back = s.get(Quote2, 1).status
    return bad == "DRAFT" and raw_refused and good == "draft" and back is Status.DRAFT, (
        f"Status.DRAFT = 'draft' saved as {bad!r}, raw SQL with 'draft' {'refused' if raw_refused else 'accepted'}; "
        f"values_callable saved {good!r} and read back {back}")


def enum_no_check():
    class Color(enum.Enum):
        RED = "red"
        BLUE = "blue"

    class B(DeclarativeBase):
        pass

    class Paint(B):
        __tablename__ = "enc_paint"
        id: Mapped[int] = mapped_column(primary_key=True)
        color: Mapped[Color] = mapped_column(Enum(Color, native_enum=False))

    class Paint2(B):
        __tablename__ = "enc_paint2"
        id: Mapped[int] = mapped_column(primary_key=True)
        color: Mapped[Color] = mapped_column(Enum(Color, native_enum=False, create_constraint=True, name="enc_color"))
    B.metadata.create_all(engine)
    ddl("insert into enc_paint values (1, 'PINK')")
    with Session(engine) as s:
        load_error = raises(lambda: s.get(Paint, 1).color, LookupError)
    refused = raises(lambda: ddl("insert into enc_paint2 values (1, 'PINK')"), IntegrityError)
    kind = q("select data_type from information_schema.columns where table_name = 'enc_paint' and column_name = 'color'")
    return load_error and refused, (f"native_enum=False made {kind} with no CHECK: raw 'PINK' saved, the ORM raised "
                                    f"LookupError on load: {load_error}; create_constraint=True refused it: {refused}")


def json_mutation():
    class B(DeclarativeBase):
        pass

    class Doc(B):
        __tablename__ = "jm_doc"
        id: Mapped[int] = mapped_column(primary_key=True)
        data: Mapped[dict] = mapped_column(JSONB)
        tags: Mapped[list[str]] = mapped_column(ARRAY(String))

    class Doc2(B):
        __tablename__ = "jm_doc2"
        id: Mapped[int] = mapped_column(primary_key=True)
        data: Mapped[dict] = mapped_column(MutableDict.as_mutable(JSONB))
        tags: Mapped[list[str]] = mapped_column(MutableList.as_mutable(ARRAY(String)))
    B.metadata.create_all(engine)
    with Session(engine) as s:
        docs = [Doc(id=1, data={"a": 1}, tags=["x"]), Doc2(id=1, data={"a": 1}, tags=["x"])]
        s.add_all(docs)
        s.commit()
        for d in docs:
            d.data["a"] = 2
            d.tags.append("y")
        s.commit()
    bad = rows("select data, tags from jm_doc")[0]
    good = rows("select data, tags from jm_doc2")[0]
    return bad == ({"a": 1}, ["x"]) and good == ({"a": 2}, ["x", "y"]), (
        f"data['a'] = 2 and tags.append('y') then commit left {bad}; MutableDict and MutableList saved {good}")


def json_none():
    class B(DeclarativeBase):
        pass

    class Doc(B):
        __tablename__ = "jn_doc"
        id: Mapped[int] = mapped_column(primary_key=True)
        extra: Mapped[dict | None] = mapped_column(JSONB)

    class Doc2(B):
        __tablename__ = "jn_doc2"
        id: Mapped[int] = mapped_column(primary_key=True)
        extra: Mapped[dict | None] = mapped_column(JSONB(none_as_null=True))
    B.metadata.create_all(engine)
    with Session(engine) as s:
        s.add_all([Doc(id=1, extra=None), Doc(id=2), Doc2(id=1, extra=None), Doc2(id=2)])
        s.commit()
        bad = len(s.scalars(select(Doc).where(Doc.extra.is_(None))).all())
        good = len(s.scalars(select(Doc2).where(Doc2.extra.is_(None))).all())
    kinds = rows("select jsonb_typeof(extra) from jn_doc order by id")
    return bad == 1 and good == 2, (f"extra=None stored JSON {kinds[0][0]!r}, so 'extra IS NULL' found {bad} of 2 "
                                    f"rows; JSONB(none_as_null=True) found {good} of 2")


def mapped_float():
    class B(DeclarativeBase):
        pass

    class Item(B):
        __tablename__ = "mf_item"
        id: Mapped[int] = mapped_column(primary_key=True)
        price: Mapped[float]

    class Item2(B):
        __tablename__ = "mf_item2"
        id: Mapped[int] = mapped_column(primary_key=True)
        price: Mapped[Decimal] = mapped_column(Numeric(12, 2))
    B.metadata.create_all(engine)
    with Session(engine) as s:
        s.add_all([Item(id=1, price=0.1), Item(id=2, price=0.2),
                   Item2(id=1, price=Decimal("0.10")), Item2(id=2, price=Decimal("0.20"))])
        s.commit()
    kind = q("select data_type from information_schema.columns where table_name = 'mf_item' and column_name = 'price'")
    bad, good = q("select sum(price) from mf_item"), q("select sum(price) from mf_item2")
    return kind == "double precision" and bad != 0.3 and good == Decimal("0.30"), (
        f"Mapped[float] made {kind}; 0.10 + 0.20 summed to {bad!r}; Numeric(12, 2) summed to {good}")


def computed_virtual():
    if int(q("show server_version_num")) < 180000:
        return None, "Postgres older than 18"

    class B(DeclarativeBase):
        pass

    class Acct(B):
        __tablename__ = "cv_acct"
        id: Mapped[int] = mapped_column(primary_key=True)
        balance: Mapped[int]
        doubled: Mapped[int] = mapped_column(Computed("balance * 2"))

    class Acct2(B):
        __tablename__ = "cv_acct2"
        id: Mapped[int] = mapped_column(primary_key=True)
        balance: Mapped[int]
        doubled: Mapped[int] = mapped_column(Computed("balance * 2", persisted=True))
    B.metadata.create_all(engine)
    rendered = str(CreateTable(Acct.__table__).compile(engine))
    r = on_sqlalchemy_20("import sqlalchemy as sa\n"
                         "from sqlalchemy.dialects import postgresql\n"
                         "m = sa.MetaData()\n"
                         "t = sa.Table('t', m, sa.Column('b', sa.Integer), sa.Column('d', sa.Integer, sa.Computed('b * 2')))\n"
                         "print(sa.__version__, 'STORED' in str(sa.schema.CreateTable(t).compile(dialect=postgresql.dialect())))\n")
    if not r.stdout:
        return None, f"could not run SQLAlchemy 2.0: {(r.stderr.strip().splitlines() or ['?'])[-1][:80]}"
    old_version, old_stored = r.stdout.split()
    kind = q("select attgenerated from pg_attribute where attrelid = 'cv_acct'::regclass and attname = 'doubled'")
    refused = raises(lambda: ddl("create index on cv_acct (doubled)"), NotSupportedError)
    kind2 = q("select attgenerated from pg_attribute where attrelid = 'cv_acct2'::regclass and attname = 'doubled'")
    ddl("create index on cv_acct2 (doubled)")
    return "STORED" not in rendered and old_stored == "True" and kind == "v" and refused and kind2 == "s", (
        f"Computed('balance * 2') rendered no STORED on {md.version('sqlalchemy')} (STORED on {old_version}: "
        f"{old_stored}), attgenerated={kind!r}, index refused: {refused}; persisted=True gave {kind2!r} and the index built")


# ---------- defaults and update timestamps ----------

def python_default():
    class B(DeclarativeBase):
        pass

    class Acct(B):
        __tablename__ = "pd_acct"
        id: Mapped[int] = mapped_column(primary_key=True)
        status: Mapped[str] = mapped_column(default="active")

    class Acct2(B):
        __tablename__ = "pd_acct2"
        id: Mapped[int] = mapped_column(primary_key=True)
        status: Mapped[str] = mapped_column(default="active", server_default="active")
    B.metadata.create_all(engine)
    before = Acct().status
    dflt = q("select column_default from information_schema.columns where table_name = 'pd_acct' and column_name = 'status'")
    refused = raises(lambda: ddl("insert into pd_acct (id) values (1)"), IntegrityError)
    ddl("insert into pd_acct2 (id) values (1)")
    good = q("select status from pd_acct2")
    return before is None and dflt is None and refused and good == "active", (
        f"default='active': Acct().status is {before} before flush, column DEFAULT is {dflt}, raw insert refused "
        f"(NOT NULL): {refused}; server_default gave raw SQL {good!r}")


def default_called_once():
    class B(DeclarativeBase):
        pass

    class Stamp(B):
        __tablename__ = "dco_stamp"
        id: Mapped[int] = mapped_column(primary_key=True)
        at: Mapped[dt.datetime] = mapped_column(default=dt.datetime.now())

    class Stamp2(B):
        __tablename__ = "dco_stamp2"
        id: Mapped[int] = mapped_column(primary_key=True)
        at: Mapped[dt.datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    B.metadata.create_all(engine)
    with Session(engine) as s:
        for i in (1, 2):
            s.add_all([Stamp(id=i), Stamp2(id=i)])
            s.commit()
            time.sleep(0.05)
    bad = q("select count(distinct at) from dco_stamp")
    good = q("select count(distinct at) from dco_stamp2")
    return bad == 1 and good == 2, (f"default=datetime.now() gave 2 rows saved 0.05s apart {bad} distinct time; "
                                    f"server_default=func.now() gave {good}")


def server_default_string():
    class B(DeclarativeBase):
        pass

    class Ev(B):
        __tablename__ = "sds_ev"
        id: Mapped[int] = mapped_column(primary_key=True)
        at: Mapped[dt.datetime] = mapped_column(DateTime(timezone=True), server_default="now()")

    class Ev2(B):
        __tablename__ = "sds_ev2"
        id: Mapped[int] = mapped_column(primary_key=True)
        at: Mapped[dt.datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    B.metadata.create_all(engine)
    rendered = "DEFAULT 'now()'" in str(CreateTable(Ev.__table__).compile(engine))
    stored = q("select column_default from information_schema.columns where table_name = 'sds_ev' and column_name = 'at'")
    for i in (1, 2):
        time.sleep(0.05)
        ddl(f"insert into sds_ev (id) values ({i}); insert into sds_ev2 (id) values ({i})")
    bad = q("select count(distinct at) from sds_ev")
    good = q("select count(distinct at) from sds_ev2")
    return rendered and "now" not in stored and bad == 1 and good == 2, (
        f"server_default='now()' rendered DEFAULT 'now()', stored as {stored}; 2 inserts 0.05s apart got {bad} "
        f"distinct time; func.now() got {good}")


def server_onupdate():
    class B(DeclarativeBase):
        pass

    class Doc(B):
        __tablename__ = "sou_doc"
        id: Mapped[int] = mapped_column(primary_key=True)
        name: Mapped[str]
        touched_at: Mapped[dt.datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(),
                                                        server_onupdate=func.now())

    class Doc2(B):
        __tablename__ = "sou_doc2"
        id: Mapped[int] = mapped_column(primary_key=True)
        name: Mapped[str]
        touched_at: Mapped[dt.datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(),
                                                        onupdate=func.now())
    B.metadata.create_all(engine)
    with Session(engine) as s:
        docs = [Doc(id=1, name="a"), Doc2(id=1, name="a")]
        s.add_all(docs)
        s.commit()
        before = [q("select touched_at from sou_doc"), q("select touched_at from sou_doc2")]
        time.sleep(0.05)
        for d in docs:
            d.name = "b"
        s.commit()
    after = [q("select touched_at from sou_doc"), q("select touched_at from sou_doc2")]
    triggers = q("select count(*) from pg_trigger where tgrelid = 'sou_doc'::regclass")
    return after[0] == before[0] and after[1] > before[1], (
        f"server_onupdate=func.now(): {triggers} triggers, touched_at unchanged after an update: {after[0] == before[0]}; "
        f"onupdate=func.now() moved it: {after[1] > before[1]}")


def upsert_skips_onupdate():
    class B(DeclarativeBase):
        pass

    class Acct(B):
        __tablename__ = "uso_acct"
        id: Mapped[int] = mapped_column(primary_key=True)
        email: Mapped[str] = mapped_column(unique=True)
        name: Mapped[str]
        updated_at: Mapped[dt.datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(),
                                                        onupdate=func.now())
    B.metadata.create_all(engine)
    with Session(engine) as s:
        s.add(Acct(email="a@x", name="a"))
        s.commit()
    t0 = q("select updated_at from uso_acct")
    time.sleep(0.05)
    with Session(engine) as s:
        s.execute(pg_insert(Acct).values(email="a@x", name="b")
                  .on_conflict_do_update(index_elements=["email"], set_={"name": "b"}))
        s.commit()
    t1, name = rows("select updated_at, name from uso_acct")[0]
    time.sleep(0.05)
    with Session(engine) as s:
        s.execute(pg_insert(Acct).values(email="a@x", name="c")
                  .on_conflict_do_update(index_elements=["email"], set_={"name": "c", "updated_at": func.now()}))
        s.commit()
    t2 = q("select updated_at from uso_acct")
    return name == "b" and t1 == t0 and t2 > t1, (
        f"on_conflict_do_update changed name to {name!r} and left updated_at unchanged: {t1 == t0}; "
        f"naming updated_at in set_ moved it: {t2 > t1}")


# ---------- datetimes through psycopg ----------

def datetime_no_tz():
    class B(DeclarativeBase):
        pass

    class Ev(B):
        __tablename__ = "dnt_ev"
        id: Mapped[int] = mapped_column(primary_key=True)
        at: Mapped[dt.datetime]
        at_tz: Mapped[dt.datetime] = mapped_column(DateTime(timezone=True))
    B.metadata.create_all(engine)
    kind = q("select data_type from information_schema.columns where table_name = 'dnt_ev' and column_name = 'at'")
    noon = dt.datetime(2026, 7, 1, 12, tzinfo=dt.UTC)
    with Session(ny) as s:
        s.add(Ev(id=1, at=noon, at_tz=noon))
        s.commit()
    bad = q("select at from dnt_ev")
    good = q("select at_tz at time zone 'UTC' from dnt_ev", ny)
    return kind == "timestamp without time zone" and bad.hour == 8 and good.hour == 12, (
        f"Mapped[datetime] made {kind}; 12:00 UTC saved under session zone America/New_York read back {bad:%H:%M}; "
        f"DateTime(timezone=True) kept {good:%H:%M} UTC")


def naive_into_timestamptz():
    class B(DeclarativeBase):
        pass

    class Ev(B):
        __tablename__ = "nit_ev"
        id: Mapped[int] = mapped_column(primary_key=True)
        at: Mapped[dt.datetime] = mapped_column(DateTime(timezone=True))
    B.metadata.create_all(engine)
    with Session(ny) as s:
        s.add_all([Ev(id=1, at=dt.datetime(2026, 7, 1, 12)), Ev(id=2, at=dt.datetime(2026, 7, 1, 12, tzinfo=dt.UTC))])
        s.commit()
    with Session(utc) as s:
        s.add(Ev(id=3, at=dt.datetime(2026, 7, 1, 12)))
        s.commit()
    bad, good, on_utc = [r[0] for r in rows("select at at time zone 'UTC' from nit_ev order by id", ny)]
    return bad.hour == 16 and good.hour == 12 and on_utc.hour == 12, (
        f"naive 12:00 (meant as UTC) saved as {bad:%H:%M} UTC under session zone America/New_York and "
        f"{on_utc:%H:%M} under UTC; an aware 12:00 UTC saved as {good:%H:%M}")


def timestamptz_session_zone():
    class B(DeclarativeBase):
        pass

    class Ev(B):
        __tablename__ = "tsz_ev"
        id: Mapped[int] = mapped_column(primary_key=True)
        at: Mapped[dt.datetime] = mapped_column(DateTime(timezone=True))
    B.metadata.create_all(engine)
    with Session(engine) as s:
        s.add(Ev(id=1, at=dt.datetime(2026, 7, 2, 2, tzinfo=dt.UTC)))
        s.commit()
    with Session(ny) as s:
        bad = s.get(Ev, 1).at
    with Session(utc) as s:
        good = s.get(Ev, 1).at
    return bad.date() == dt.date(2026, 7, 1) and good.date() == dt.date(2026, 7, 2), (
        f"02:00 UTC on Jul 2 came back as {bad.isoformat()} ({bad.tzinfo}), .date() {bad.date()}; "
        f"with -c timezone=UTC it came back {good.isoformat()}, .date() {good.date()}")


# ---------- concurrent writes ----------

class WalletBase(DeclarativeBase):
    pass


class Wallet(WalletBase):
    __tablename__ = "wallet"
    id: Mapped[int] = mapped_column(primary_key=True)
    balance: Mapped[int]


def reset_wallet():
    WalletBase.metadata.create_all(engine)
    ddl("delete from wallet; insert into wallet values (1, 100)")


def orm_lost_update():
    def two_withdrawals(withdraw):
        reset_wallet()
        s1, s2 = Session(engine), Session(engine)
        try:
            a, b = s1.get(Wallet, 1), s2.get(Wallet, 1)
            withdraw(a, 30)
            s1.commit()
            withdraw(b, 50)
            s2.commit()
        finally:
            s1.close()
            s2.close()
        return q("select balance from wallet")
    bad = two_withdrawals(lambda w, n: setattr(w, "balance", w.balance - n))
    good = two_withdrawals(lambda w, n: setattr(w, "balance", Wallet.balance - n))
    return bad == 50 and good == 20, (f"100 minus 30 and 50 in two sessions, w.balance - n: {bad}; "
                                      f"Wallet.balance - n (SET balance = balance - n): {good}")


def for_update_stale():
    def locked_withdrawal(stmt):
        reset_wallet()
        s1 = Session(engine)
        try:
            found = s1.get(Wallet, 1)
            with Session(engine) as s2:
                s2.get(Wallet, 1).balance = 50
                s2.commit()
            w = s1.scalars(stmt).one()
            assert w is found
            seen = w.balance
            w.balance = w.balance - 30
            s1.commit()
        finally:
            s1.close()
        return seen, q("select balance from wallet")
    stmt = select(Wallet).where(Wallet.id == 1).with_for_update()
    bad_seen, bad = locked_withdrawal(stmt)
    good_seen, good = locked_withdrawal(stmt.execution_options(populate_existing=True))
    reset_wallet()
    with Session(engine) as s1:
        found = s1.get(Wallet, 1)
        with Session(engine) as s2:
            s2.get(Wallet, 1).balance = 50
            s2.commit()
        locked = s1.get(Wallet, 1, with_for_update=True)
        assert locked is found
        get_seen = locked.balance
    return (bad_seen, bad, good_seen, good, get_seen) == (100, 70, 50, 20, 100), (
        f"row loaded, another session set 50, then with_for_update() read {bad_seen} and saved {bad} "
        f"(get(with_for_update=True) read {get_seen}); with populate_existing it read {good_seen} and saved {good}")


# ---------- engine and connection pool ----------

def url_driver():
    now = create_engine("postgresql:///x").dialect.driver
    r = on_sqlalchemy_20("import sqlalchemy as sa\n"
                         "print(sa.__version__, sa.create_engine('postgresql+psycopg:///x').dialect.driver, flush=True)\n"
                         "sa.create_engine('postgresql:///x')\n")
    if not r.stdout:
        return None, f"could not run SQLAlchemy 2.0: {(r.stderr.strip().splitlines() or ['?'])[-1][:80]}"
    old_version, explicit = r.stdout.split()
    old_fails = "No module named 'psycopg2'" in r.stderr
    return now == "psycopg" and old_fails and explicit == "psycopg", (
        f"postgresql:// on {md.version('sqlalchemy')} picks {now}; on {old_version} it "
        f"{'fails looking for psycopg2' if old_fails else 'works'}; postgresql+psycopg:// picks {explicit} on both")


def terminate_backend_of(eng):
    with eng.connect() as c:
        pid = c.exec_driver_sql("select pg_backend_pid()").scalar()
    with psycopg.connect(dbname=DB, autocommit=True) as admin:
        admin.execute("select pg_terminate_backend(%s)", (pid,))
        for _ in range(50):
            if not admin.execute("select 1 from pg_stat_activity where pid = %s", (pid,)).fetchone():
                break
            time.sleep(0.05)


def no_pre_ping():
    plain = create_engine(URL)
    terminate_backend_of(plain)
    try:
        with plain.connect() as c:
            c.exec_driver_sql("select 1")
        bad = "worked"
    except OperationalError as e:
        bad = str(e.orig).strip().splitlines()[0]
    finally:
        plain.dispose()
    pinged = create_engine(URL, pool_pre_ping=True)
    terminate_backend_of(pinged)
    with pinged.connect() as c:
        good = c.exec_driver_sql("select 1").scalar()
    pinged.dispose()
    return "terminating connection" in bad and good == 1, (
        f"first query after the pooled backend was killed: {bad!r}; with pool_pre_ping=True it returned {good}")


def leaked_session():
    d = create_engine(URL).pool
    defaults = f"{d.size()} + {d._max_overflow}, timeout {d._timeout:g}s"
    small = create_engine(URL, pool_size=2, max_overflow=0, pool_timeout=1)
    leaked = []

    def leaky_request():
        s = Session(small)
        s.execute(text("select 1"))
        leaked.append(s)
    try:
        leaky_request()
        leaky_request()
        t0 = time.perf_counter()
        try:
            leaky_request()
            bad = "worked"
        except PoolTimeout:
            bad = f"TimeoutError after {time.perf_counter() - t0:.1f}s"
    finally:
        for s in leaked:
            s.close()
    for _ in range(5):
        with Session(small) as s:
            s.execute(text("select 1"))
    good = small.pool.checkedout()
    small.dispose()
    return bad.startswith("TimeoutError") and good == 0, (
        f"pool defaults {defaults}; with pool_size=2, max_overflow=0, pool_timeout=1 the 3rd leaked session got {bad}; "
        f"5 requests using 'with Session()' left {good} checked out")


# ---------- alembic ----------

def alembic_drops_unknown():
    ddl("create table adu_quote (id int primary key); create table adu_widget (id int primary key)")
    partial = MetaData()
    Table("adu_widget", partial, Column("id", Integer, primary_key=True))
    bad = sorted(d[1].name for d in diffs_for(partial, "adu_") if d[0] == "remove_table")
    full = MetaData()
    Table("adu_widget", full, Column("id", Integer, primary_key=True))
    Table("adu_quote", full, Column("id", Integer, primary_key=True))
    good = diffs_for(full, "adu_")
    return bad == ["adu_quote"] and good == [], (f"with one model not imported, autogenerate planned remove_table for "
                                                 f"{bad}; with both imported it planned {len(good)} changes")


def alembic_rename():
    ddl("create table ren_a (id int primary key, full_name text); insert into ren_a values (1, 'Ann Lee');"
        "create table ren_b (id int primary key, full_name text); insert into ren_b values (1, 'Ann Lee')")
    meta = MetaData()
    Table("ren_a", meta, Column("id", Integer, primary_key=True), Column("display_name", Text))
    planned = [d[0] for d in diffs_for(meta, "ren_a")]
    ops(lambda op: (op.add_column("ren_a", Column("display_name", Text)), op.drop_column("ren_a", "full_name")))
    bad = q("select display_name from ren_a")
    ops(lambda op: op.alter_column("ren_b", "full_name", new_column_name="display_name"))
    good = q("select display_name from ren_b")
    return planned == ["add_column", "remove_column"] and bad is None and good == "Ann Lee", (
        f"renaming full_name in the model planned {planned}; running it left display_name {bad}; "
        f"alter_column(new_column_name=) kept {good!r}")


def create_all_no_alter():
    v1 = MetaData()
    Table("cana_user", v1, Column("id", Integer, primary_key=True), Column("name", Text))
    v1.create_all(engine)
    v2 = MetaData()
    user = Table("cana_user", v2, Column("id", Integer, primary_key=True), Column("name", Text),
                 Column("nickname", Text))
    v2.create_all(engine)
    cols = [r[0] for r in rows("select column_name from information_schema.columns "
                               "where table_name = 'cana_user' order by ordinal_position")]

    def save():
        with engine.begin() as c:
            c.execute(insert(user).values(id=1, name="a", nickname="b"))
    failed = raises(save, ProgrammingError)
    planned = [d[0] for d in diffs_for(v2, "cana_")]
    ops(lambda op: op.add_column("cana_user", Column("nickname", Text)))
    save()
    return cols == ["id", "name"] and failed and planned == ["add_column"], (
        f"create_all after adding nickname left columns {cols}; the insert failed later: {failed}; "
        f"autogenerate planned {planned} and the insert then worked")


def alembic_skips_check():
    ddl("create table ask_widget (id int primary key, status text)")
    meta = MetaData()
    Table("ask_widget", meta, Column("id", Integer, primary_key=True), Column("status", Text),
          CheckConstraint("status in ('open', 'closed')", name="ask_widget_status_ck"))
    bad = diffs_for(meta, "ask_")
    plugin = diffs_for(meta, "ask_", autogenerate_plugins=["alembic.autogenerate.*", "alembic.ext.checkconstraint_byname"])
    ops(lambda op: op.create_check_constraint("ask_widget_status_ck", "ask_widget", "status in ('open', 'closed')"))
    refused = raises(lambda: ddl("insert into ask_widget values (1, 'bogus')"), IntegrityError)
    return bad == [] and refused, (f"a named CHECK added to the model: autogenerate planned {len(bad)} changes "
                                   f"({len(plugin)} with checkconstraint_byname); op.create_check_constraint "
                                   f"then refused 'bogus': {refused}")


def alembic_enum_member():
    class Old(enum.Enum):
        OPEN = "OPEN"
        CLOSED = "CLOSED"

    class New(enum.Enum):
        OPEN = "OPEN"
        CLOSED = "CLOSED"
        ARCHIVED = "ARCHIVED"
    ddl("create type aem_status as enum ('OPEN', 'CLOSED'); create table aem_ticket (id int primary key, status aem_status)")
    meta = MetaData()
    Table("aem_ticket", meta, Column("id", Integer, primary_key=True), Column("status", Enum(New, name="aem_status")))
    planned = diffs_for(meta, "aem_")
    refused = raises(lambda: ddl("insert into aem_ticket values (1, 'ARCHIVED')"), DataError)
    same_tx = raises(lambda: ddl("alter type aem_status add value 'ARCHIVED'; "
                                 "insert into aem_ticket values (1, 'ARCHIVED')"), OperationalError)
    ddl("alter type aem_status add value 'ARCHIVED'")
    ddl("insert into aem_ticket values (1, 'ARCHIVED')")
    return planned == [] and refused and same_tx, (
        f"adding ARCHIVED to the Python enum: autogenerate planned {len(planned)} changes, insert refused: {refused}; "
        f"ALTER TYPE ADD VALUE then commit let it save (same transaction refused: {same_tx})")


def alembic_server_default():
    ddl("create table asd_counter (id int primary key, n int not null default 0)")
    meta = MetaData()
    Table("asd_counter", meta, Column("id", Integer, primary_key=True),
          Column("n", Integer, nullable=False, server_default="1"))
    bad = diffs_for(meta, "asd_")
    good = [d[0] for d in diffs_for(meta, "asd_", compare_server_default=True)]
    return bad == [] and good == ["modify_default"], (
        f"server_default '0' changed to '1': default autogenerate planned {len(bad)} changes; "
        f"compare_server_default=True planned {good}")


def add_not_null_column():
    ddl("create table annc_empty (id int primary key); create table annc_full (id int primary key);"
        "insert into annc_full values (1)")
    ops(lambda op: op.add_column("annc_empty", Column("tier", Text, nullable=False)))
    failed = raises(lambda: ops(lambda op: op.add_column("annc_full", Column("tier", Text, nullable=False))),
                    IntegrityError)
    ops(lambda op: op.add_column("annc_full", Column("tier", Text, nullable=False, server_default="basic")))
    good = q("select tier from annc_full")
    return failed and good == "basic", (f"add_column(nullable=False) passed on an empty table and failed with "
                                        f"NotNullViolation on a table with 1 row: {failed}; with server_default it "
                                        f"filled {good!r}")


def alter_to_timestamptz():
    for t in ("att_a", "att_b", "att_c"):
        ddl(f"create table {t} (created timestamp); insert into {t} values ('2026-07-01 12:00')")
    meta = MetaData()
    Table("att_a", meta, Column("created", DateTime(timezone=True)))
    planned = [d[0] for d in diffs_for(meta, "att_a")]
    ops(lambda op: op.alter_column("att_a", "created", type_=DateTime(timezone=True), existing_type=DateTime()), ny)
    bad = q("select created at time zone 'UTC' from att_a", ny)
    ops(lambda op: op.alter_column("att_b", "created", type_=DateTime(timezone=True), existing_type=DateTime(),
                                   postgresql_using="created at time zone 'UTC'"), ny)
    good = q("select created at time zone 'UTC' from att_b", ny)
    ops(lambda op: op.alter_column("att_c", "created", type_=DateTime(timezone=True), existing_type=DateTime()), utc)
    on_utc = q("select created at time zone 'UTC' from att_c", ny)
    return planned == ["modify_type"] and bad.hour == 16 and on_utc.hour == 12 and good.hour == 12, (
        f"autogenerate planned {planned}; run under session zone America/New_York, stored 12:00 UTC became "
        f"{bad:%H:%M} UTC (under UTC it stayed {on_utc:%H:%M}); postgresql_using=\"created at time zone 'UTC'\" "
        f"kept {good:%H:%M}")


def alembic_unnamed_constraint():
    def downgrade_for(meta):
        def scope(name, type_, parent):
            return type_ != "table" or name.startswith("auc_")
        with engine.connect() as c, warnings.catch_warnings(record=True) as w:
            warnings.simplefilter("always")
            migration = produce_migrations(MigrationContext.configure(c, opts={"include_name": scope}), meta)
            rendered = render_python_code(migration.downgrade_ops)
        return rendered, w
    ddl("create table auc_user (id int primary key, display_name text)")
    plain = MetaData()
    Table("auc_user", plain, Column("id", Integer, primary_key=True), Column("display_name", Text),
          UniqueConstraint("display_name"))
    down, w = downgrade_for(plain)
    rendered_none = "op.drop_constraint(None" in down
    ops(lambda op: op.create_unique_constraint(None, "auc_user", ["display_name"]))
    failed = raises(lambda: ops(lambda op: op.drop_constraint(None, "auc_user", type_="unique")), CompileError)
    ddl("alter table auc_user drop constraint auc_user_display_name_key")
    named = MetaData(naming_convention={"uq": "uq_%(table_name)s_%(column_0_name)s"})
    Table("auc_user", named, Column("id", Integer, primary_key=True), Column("display_name", Text),
          UniqueConstraint("display_name"))
    down2, _ = downgrade_for(named)
    ops(lambda op: op.create_unique_constraint("uq_auc_user_display_name", "auc_user", ["display_name"]))
    ops(lambda op: op.drop_constraint("uq_auc_user_display_name", "auc_user", type_="unique"))
    return rendered_none and failed and "uq_auc_user_display_name" in down2, (
        f"unnamed UniqueConstraint: downgrade rendered drop_constraint(None, ...) with {len(w)} warning; running "
        f"it raised CompileError: {failed}; a naming_convention rendered and dropped uq_auc_user_display_name")


# ---------- run ----------

with psycopg.connect("dbname=postgres", autocommit=True) as admin:
    server = admin.execute("show server_version").fetchone()[0]
    admin.execute(f"create database {DB}")
print(f"Python {sys.version.split()[0]} | sqlalchemy {md.version('sqlalchemy')} | alembic {md.version('alembic')} | "
      f"psycopg {md.version('psycopg')} | Postgres {server} (scratch database {DB})")
try:
    engine = create_engine(URL)
    ny = create_engine(URL, connect_args={"options": "-c timezone=America/New_York"})
    utc = create_engine(URL, connect_args={"options": "-c timezone=UTC"})
    Base.metadata.create_all(engine)
    for name, fn in [
        ("session-no-commit", session_no_commit), ("add-no-raise", add_no_raise),
        ("pending-rollback", pending_rollback), ("detached", detached), ("autoflush-off", autoflush_off),
        ("refresh-discards", refresh_discards), ("shared-session", shared_session),
        ("text-autoflush", text_autoflush), ("psycopg-savepoint", psycopg_savepoint),
        ("where-is-none", where_is_none), ("where-and-or", where_and_or), ("join-duplicates", join_duplicates),
        ("scalar-picks-one", scalar_picks_one), ("orm-set-null", orm_set_null),
        ("backref-not-added", backref_not_added), ("fk-id-stale", fk_id_stale),
        ("bulk-update-skips-validates", bulk_update_skips_validates), ("json-mutation", json_mutation),
        ("enum-name", enum_name), ("json-none", json_none), ("mapped-float", mapped_float),
        ("enum-no-check", enum_no_check), ("computed-virtual", computed_virtual),
        ("python-default", python_default), ("default-called-once", default_called_once),
        ("server-onupdate", server_onupdate), ("upsert-skips-onupdate", upsert_skips_onupdate),
        ("server-default-string", server_default_string), ("datetime-no-tz", datetime_no_tz),
        ("naive-into-timestamptz", naive_into_timestamptz), ("timestamptz-session-zone", timestamptz_session_zone),
        ("orm-lost-update", orm_lost_update), ("for-update-stale", for_update_stale), ("no-pre-ping", no_pre_ping),
        ("leaked-session", leaked_session), ("url-driver", url_driver),
        ("alembic-drops-unknown", alembic_drops_unknown), ("alembic-rename", alembic_rename),
        ("create-all-no-alter", create_all_no_alter), ("alembic-enum-member", alembic_enum_member),
        ("add-not-null-column", add_not_null_column), ("alembic-skips-check", alembic_skips_check),
        ("alembic-server-default", alembic_server_default), ("alter-to-timestamptz", alter_to_timestamptz),
        ("alembic-unnamed-constraint", alembic_unnamed_constraint),
    ]:
        check(name, fn)
    for e in (engine, ny, utc):
        e.dispose()
finally:
    with psycopg.connect("dbname=postgres", autocommit=True) as admin:
        admin.execute(f"drop database if exists {DB} with (force)")

print(f"\n{statuses.count('HOLDS')} of {len(statuses)} footguns still hold. Scratch database dropped.")
sys.exit(0 if all(s in ("HOLDS", "SKIP ") for s in statuses) else 1)
