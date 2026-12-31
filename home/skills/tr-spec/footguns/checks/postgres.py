# /// script
# requires-python = ">=3.12"
# dependencies = ["psycopg[binary]"]
# ///
"""Rerun every row in footguns/postgres.md on this machine.

Each check sets off one footgun on purpose and then runs the fix. HOLDS means both still
happen on the Postgres installed today. GONE means a version changed it, so postgres.md needs
updating. Makes a scratch database and three NOLOGIN roles, uses real second connections and
threads for the concurrency rows, then drops all of it.

Run: uv run ~/.claude/skills/tr-spec/footguns/checks/postgres.py
"""
import datetime as dt
import os
import platform
import sys
import threading
import time
from decimal import Decimal

import psycopg
from psycopg import errors

PID = os.getpid()
DB = f"footgun_pg_{PID}"
OWNER, APP, MIG = (f"footgun_pg_{PID}_{r}" for r in ("owner", "app", "mig"))
statuses = []


def check(name, fn):
    try:
        holds, seen = fn()
        status = "SKIP " if holds is None else "HOLDS" if holds else "GONE "
    except Exception as e:
        status, seen = "ERROR", f"{type(e).__name__}: {str(e).strip().splitlines()[0][:110]}"
    finally:
        main.execute("reset all")
    statuses.append(status)
    print(f"{status}  {name:<32} {seen}")


def q(sql, params=None):
    return main.execute(sql, params).fetchone()[0]


def col(sql, params=None):
    return [r[0] for r in main.execute(sql, params)]


def raises(sql, error, c=None):
    try:
        (c or main).execute(sql)
        return False
    except error:
        return True


def conn(**kw):
    return psycopg.connect(dbname=DB, options="-c TimeZone=UTC", **kw)


def as_role(role):
    c = conn(autocommit=True)
    c.execute(f"set role {role}")
    return c


def waits(sql, ms=300):
    """True when sql on the main connection is still waiting for a lock after ms."""
    main.execute(f"set lock_timeout = '{ms}ms'")
    try:
        main.execute(sql)
        return False
    except errors.LockNotAvailable:
        return True
    finally:
        main.execute("set lock_timeout = 0")


def background(c, sql):
    """Run sql on c in a thread. The returned dict gets 'ok' or the error class name."""
    out = {}

    def run():
        try:
            c.execute(sql)
            if not c.autocommit:
                c.commit()
            out["result"] = "ok"
        except Exception as e:
            out["result"] = type(e).__name__
            if not c.autocommit:
                c.rollback()

    t = threading.Thread(target=run)
    t.start()
    return t, out


# ---------- numbers and text ----------

def numeric_rounds():
    main.execute("create table m1 (amount numeric(12,2))")
    main.execute("insert into m1 values (1234.565)")
    got = q("select amount from m1")
    main.execute("create table m2 (amount numeric check (scale(amount) <= 2))")
    fixed = raises("insert into m2 values (1234.565)", errors.CheckViolation)
    return got == Decimal("1234.57") and fixed, (f"numeric(12,2) saved 1234.565 as {got}; "
                                                 f"check (scale(amount) <= 2) {'rejected' if fixed else 'accepted'} it")


def int_division():
    bad, good = q("select 1/2"), q("select 1::numeric / 2")
    return bad == 0 and good == Decimal("0.5"), f"1/2 returned {bad}; 1::numeric / 2 returned {good.normalize()}"


def float_money():
    bad = q("select 0.1::float8 + 0.2::float8")
    ten = q("select sum(x) from (select 0.1::float8 x from generate_series(1, 10)) s")
    good = q("select sum(x) from (select 0.1::numeric x from generate_series(1, 10)) s")
    cents = q("select sum(x) from (select 10::bigint x from generate_series(1, 10)) s")
    return bad != 0.3 and ten != 1 and good == 1 and cents == 100, (
        f"float8 0.1 + 0.2 = {bad!r}; ten 0.1s summed to {ten!r}; numeric summed to {good}; ten 10-cent bigints summed to {cents}")


def numeric_no_scale():
    main.execute("create table ns1 (price numeric(10))")
    main.execute("insert into ns1 values (19.99)")
    bad = q("select price from ns1")
    main.execute("create table ns2 (price numeric(12,2))")
    main.execute("insert into ns2 values (19.99)")
    good = q("select price from ns2")
    return bad == 20 and good == Decimal("19.99"), f"numeric(10) saved 19.99 as {bad}; numeric(12,2) saved {good}"


def int_column_rounds():
    main.execute("create table ic1 (id int, qty int)")
    main.execute("insert into ic1 values (1, 2.5)")
    main.execute("insert into ic1 values (2, 12.7)")
    main.execute("insert into ic1 values (3, 2.5::float8)")
    got = col("select qty from ic1 order by id")
    main.execute("create table ic2 (qty numeric not null check (qty = trunc(qty)))")
    fixed = raises("insert into ic2 values (2.5)", errors.CheckViolation)
    return got == [3, 13, 2] and fixed, (f"int column saved 2.5 as {got[0]}, 12.7 as {got[1]}, 2.5::float8 as {got[2]}, no error; "
                                         f"numeric check (qty = trunc(qty)) {'rejected' if fixed else 'accepted'} 2.5")


def round_float():
    f, n = q("select round(2.5::float8)"), q("select round(2.5::numeric)")
    return f == 2 and n == 3, f"round(2.5) is {f:g} on float8 and {n} on numeric"


def varchar_cast():
    cut = q("select 'abcdef'::varchar(3)")
    main.execute("create table v1 (code varchar(3))")
    fixed = raises("insert into v1 values ('abcdef')", errors.StringDataRightTruncation)
    return cut == "abc" and fixed, f"'abcdef'::varchar(3) gave {cut!r}; inserting into a varchar(3) column {'errors' if fixed else 'truncates'}"


def like_wildcards():
    main.execute("create table lw (name text)")
    main.execute("insert into lw values ('john_doe'), ('johnXdoe'), ('ann')")
    like = "select count(*) from lw where name like %s || '%%'"
    under, pct = q(like, ["john_doe"]), q(like, ["%"])
    sw = "select count(*) from lw where starts_with(name, %s)"
    f_under, f_pct = q(sw, ["john_doe"]), q(sw, ["%"])
    return under == 2 and pct == 3 and f_under == 1 and f_pct == 0, (
        f"like $1 || '%': 'john_doe' matched {under} rows, '%' matched {pct} of 3; "
        f"starts_with matched {f_under} and {f_pct}")


def case_unique():
    main.execute("create table e1 (email text unique)")
    main.execute("insert into e1 values ('Ann@x.com'), ('ann@x.com')")
    n = q("select count(*) from e1")
    main.execute("create table e2 (email text not null)")
    main.execute("create unique index on e2 (lower(email))")
    main.execute("insert into e2 values ('Ann@x.com')")
    fixed = raises("insert into e2 values ('ann@x.com')", errors.UniqueViolation)
    return n == 2 and fixed, f"Ann@x.com and ann@x.com both saved ({n} rows); unique on lower(email) {'blocked' if fixed else 'allowed'} it"


def collation_sort():
    words = ["b", "B", "a", "_x", "A"]
    rows = "(values ('b'), ('B'), ('a'), ('_x'), ('A')) v(w)"
    icu = col(f'select w from {rows} order by w collate "en-US-x-icu"')
    c = col(f'select w from {rows} order by w collate "C"')
    app = sorted(words)
    return icu != c and c == app, f"en-US-x-icu sorted {icu}; C sorted {c}; Python sorted() gave {app}"


# ---------- NULL ----------

def check_passes_null():
    main.execute("create table cp1 (price numeric check (price > 0), status text check (status in ('open', 'paid')))")
    main.execute("insert into cp1 values (null, null)")
    n = q("select count(*) from cp1")
    main.execute("create table cp2 (price numeric not null check (price > 0))")
    fixed = raises("insert into cp2 values (null)", errors.NotNullViolation)
    return n == 1 and fixed, f"check (price > 0) and check (status in ...) both accepted NULL ({n} row saved); not null {'rejected' if fixed else 'accepted'} it"


def null_equals():
    ne = q("select count(*) from (values ('open'), (null)) v(s) where s <> 'closed'")
    eq = q("select count(*) from (values ('open'), (null)) v(s) where s = null")
    fix = q("select count(*) from (values ('open'), (null)) v(s) where s is distinct from 'closed'")
    is_null = q("select count(*) from (values ('open'), (null)) v(s) where s is null")
    return ne == 1 and eq == 0 and fix == 2 and is_null == 1, (
        f"of 2 rows not 'closed', <> found {ne}; = null found {eq}; is distinct from found {fix}; is null found {is_null}")


def not_in_null():
    bad = q("select count(*) from (values (1), (2)) v(x) where x not in (select y from (values (2), (null::int)) w(y))")
    good = q("select count(*) from (values (1), (2)) v(x) "
             "where not exists (select 1 from (values (2), (null::int)) w(y) where w.y = v.x)")
    return bad == 0 and good == 1, f"1 not in (2, NULL) matched {bad} rows; not exists matched {good}"


def nulls_unique():
    main.execute("create table u1 (email text unique)")
    main.execute("insert into u1 values (null), (null)")
    n = q("select count(*) from u1")
    main.execute("create table u2 (email text unique nulls not distinct)")
    main.execute("insert into u2 values (null)")
    fixed = raises("insert into u2 values (null)", errors.UniqueViolation)
    return n == 2 and fixed, f"two NULLs saved under unique ({n} rows); nulls not distinct {'blocked' if fixed else 'allowed'} the second"


def aggregates_null():
    s = q("select sum(x) from (select 1 as x where false) e")
    c = q("select count(x) from (values (1), (null::int)) v(x)")
    fix = q("select coalesce(sum(x), 0) from (select 1 as x where false) e")
    rows = q("select count(*) from (values (1), (null::int)) v(x)")
    return s is None and c == 1 and fix == 0 and rows == 2, (
        f"sum of no rows is {s}; count(x) over 2 rows is {c}; coalesce gives {fix}; count(*) gives {rows}")


def empty_array_null():
    agg = q("select json_agg(x) from (select 1 as x where false) e")
    n = q("select array_length('{}'::int[], 1)")
    fix_agg = q("select coalesce(json_agg(x), '[]') from (select 1 as x where false) e")
    fix_n = q("select cardinality('{}'::int[])")
    return agg is None and n is None and fix_agg == [] and fix_n == 0, (
        f"json_agg of no rows is {agg}; array_length('{{}}', 1) is {n}; "
        f"coalesce(json_agg(x), '[]') gives {fix_agg}; cardinality gives {fix_n}")


def concat_null():
    bad, good = q("select 'Dr. ' || null::text"), q("select concat('Dr. ', null::text)")
    return bad is None and good == "Dr. ", f"'Dr. ' || NULL is {bad}; concat() gives {good!r}"


def nulls_sort():
    sql = "select paid from (values (date '2026-10-01'), (null::date)) v(paid) order by paid desc {} limit 1"
    bad, good = q(sql.format("")), q(sql.format("nulls last"))
    return bad is None and good == dt.date(2026, 10, 1), f"order by paid desc limit 1 gave {bad}; nulls last gave {good}"


def update_subquery_null():
    main.execute("create table us_plans (code text primary key, plan text)")
    main.execute("insert into us_plans values ('pro', 'Pro')")
    main.execute("create table us_users (id int primary key, plan text)")
    main.execute("insert into us_users values (1, 'Free'), (2, 'Free')")
    main.execute("update us_users set plan = (select plan from us_plans where code = 'prp') where id = 1")
    bad = q("select plan from us_users where id = 1")
    cur = main.execute("update us_users u set plan = p.plan from us_plans p where p.code = 'prp' and u.id = 2")
    good = q("select plan from us_users where id = 2")
    return bad is None and cur.rowcount == 0 and good == "Free", (
        f"set plan = (subquery with no match) changed 'Free' to {bad}; update ... from changed {cur.rowcount} rows, plan stayed {good!r}")


def limit_null():
    bad = len(main.execute("select x from generate_series(1, 1000) x limit %s", [None]).fetchall())
    good = len(main.execute("select x from generate_series(1, 1000) x limit least(coalesce(%s, 50), 100)", [None]).fetchall())
    return bad == 1000 and good == 50, f"limit $1 with NULL returned {bad} of 1000 rows; least(coalesce($1, 50), 100) returned {good}"


# ---------- queries and joins ----------

def left_join_where():
    main.execute("create table lj_posts (id int primary key)")
    main.execute("create table lj_comments (post_id int, status text)")
    main.execute("insert into lj_posts values (1), (2), (3)")
    main.execute("insert into lj_comments values (1, 'ok'), (2, 'spam')")
    bad = q("select count(*) from lj_posts p left join lj_comments c on c.post_id = p.id where c.status = 'ok'")
    good = q("select count(*) from lj_posts p left join lj_comments c on c.post_id = p.id and c.status = 'ok'")
    return bad == 1 and good == 3, f"3 posts, left join with the filter in where returned {bad}; filter in on returned {good}"


def count_star_left_join():
    main.execute("create table cs_posts (id int primary key)")
    main.execute("create table cs_comments (id int, post_id int)")
    main.execute("insert into cs_posts values (1), (2)")
    main.execute("insert into cs_comments values (10, 1), (11, 1)")
    sql = "select p.id, {} from cs_posts p left join cs_comments c on c.post_id = p.id group by p.id"
    bad, good = dict(main.execute(sql.format("count(*)")).fetchall()), dict(main.execute(sql.format("count(c.id)")).fetchall())
    return bad[2] == 1 and good[2] == 0, f"post with no comments: count(*) gave {bad[2]}; count(c.id) gave {good[2]}"


def no_order_by():
    main.execute("create table o (id int, v text)")
    main.execute("insert into o values (1, 'a'), (2, 'b'), (3, 'c')")
    main.execute("update o set v = 'z' where id = 1")
    ids = col("select id from o")
    fixed = col("select id from o order by id")
    return ids != [1, 2, 3] and fixed == [1, 2, 3], f"after updating row 1, select with no order by returned {ids}; order by id returned {fixed}"


def offset_pagination():
    main.execute("create table op (id int generated always as identity primary key, body text)")
    main.execute("insert into op (body) select 'post ' || g from generate_series(1, 6) g")
    page1 = col("select id from op order by id desc limit 3 offset 0")
    main.execute("insert into op (body) values ('new')")
    page2 = col("select id from op order by id desc limit 3 offset 3")
    keyset = col("select id from op where id < %s order by id desc limit 3", [page1[-1]])
    dup = sorted(set(page1) & set(page2))
    return bool(dup) and not set(page1) & set(keyset), (
        f"page 1 was {page1}; after one insert, offset 3 gave {page2}, repeating {dup}; where id < {page1[-1]} gave {keyset}")


def update_from_fanout():
    main.execute("create table uf_orders (id int primary key, total numeric)")
    main.execute("create table uf_lines (order_id int, amount numeric)")
    main.execute("insert into uf_orders values (1, 0), (2, 0)")
    main.execute("insert into uf_lines values (1, 10), (1, 20), (1, 30), (2, 10), (2, 20), (2, 30)")
    main.execute("update uf_orders o set total = o.total + l.amount from uf_lines l where l.order_id = o.id and o.id = 1")
    bad = q("select total from uf_orders where id = 1")
    main.execute("update uf_orders o set total = o.total + s.amount "
                 "from (select order_id, sum(amount) amount from uf_lines group by order_id) s "
                 "where s.order_id = o.id and o.id = 2")
    good = q("select total from uf_orders where id = 2")
    return bad in (10, 20, 30) and good == 60, f"three lines of 10, 20, 30: update ... from set the total to {bad}; aggregating first gave {good}"


def union_dedups():
    main.execute("create table ud_card (amount numeric, day date)")
    main.execute("create table ud_bank (amount numeric, day date)")
    main.execute("insert into ud_card values (25, '2026-10-01'), (25, '2026-10-01')")
    main.execute("insert into ud_bank values (40, '2026-10-02')")
    sql = "select sum(amount) from (select amount, day from ud_card {} select amount, day from ud_bank) t"
    bad, good = q(sql.format("union")), q(sql.format("union all"))
    return bad == 65 and good == 90, f"two real 25.00 charges on one day plus 40.00: union summed {bad}; union all summed {good}"


def subquery_outer_column():
    main.execute("create table sq_users (id int primary key)")
    main.execute("create table sq_banned (user_id int, reason text)")
    main.execute("insert into sq_users values (1), (2), (3)")
    main.execute("insert into sq_banned values (2, 'spam')")
    deleted = main.execute("delete from sq_users where id in (select id from sq_banned)").rowcount
    main.execute("insert into sq_users values (1), (2), (3)")
    fixed = raises("delete from sq_users where id in (select b.id from sq_banned b)", errors.UndefinedColumn)
    return deleted == 3 and fixed, (f"sq_banned has no id column; delete ... in (select id from sq_banned) deleted {deleted} of 3 users; "
                                    f"b.id {'raised UndefinedColumn' if fixed else 'ran'}")


# ---------- time ----------

def timestamp_local_default():
    main.execute("create table tl1 (src text, at timestamp default now())")
    main.execute("create table tl2 (src text, at timestamptz default now())")
    with main.transaction():
        for tz in ("America/New_York", "UTC"):
            main.execute(f"set local time zone '{tz}'")
            main.execute("insert into tl1 (src) values (%s)", [tz])
            main.execute("insert into tl2 (src) values (%s)", [tz])
    bad = dict(main.execute("select src, at from tl1").fetchall())
    good = dict(main.execute("select src, at from tl2").fetchall())
    gap = (bad["UTC"] - bad["America/New_York"]).total_seconds() / 3600
    return gap != 0 and good["UTC"] == good["America/New_York"], (
        f"one instant: timestamp saved {bad['America/New_York']:%H:%M} from a New York session and {bad['UTC']:%H:%M} from UTC "
        f"({gap:g}h apart); timestamptz saved the same instant from both")


def timestamptz_no_offset():
    main.execute("create table tn (src text, at timestamptz)")
    for tz in ("America/New_York", "UTC"):
        main.execute(f"set time zone '{tz}'")
        main.execute("insert into tn values (%s, '2026-10-23 12:00')", [tz])
        main.execute("insert into tn values (%s, '2026-10-23T12:00:00Z')", [tz + " Z"])
    main.execute("set time zone 'UTC'")
    r = dict(main.execute("select src, to_char(at, 'HH24:MI') from tn").fetchall())
    bad = r["America/New_York"] != r["UTC"]
    good = r["America/New_York Z"] == r["UTC Z"] == "12:00"
    return bad and good, (f"'2026-10-23 12:00' saved as {r['America/New_York']} UTC from New York and {r['UTC']} UTC from UTC; "
                          f"with Z it was {r['America/New_York Z']} from both")


def date_session_tz():
    instant = "'2026-10-23 02:00+00'::timestamptz"
    main.execute("set time zone 'America/New_York'")
    ny, ny_trunc = q(f"select {instant}::date"), q(f"select date_trunc('day', {instant})::text")
    fix = q(f"select ({instant} at time zone 'UTC')::date")
    fix_trunc = q(f"select date_trunc('day', {instant}, 'UTC') at time zone 'UTC'")
    main.execute("set time zone 'UTC'")
    utc = q(f"select {instant}::date")
    return ny != utc and fix == utc and fix_trunc == dt.datetime(2026, 10, 23), (
        f"the same instant ::date is {ny} in New York and {utc} in UTC; date_trunc('day') gave {ny_trunc}; "
        f"at time zone 'UTC' gives {fix}, date_trunc('day', ts, 'UTC') gives {fix_trunc:%Y-%m-%d %H:%M} UTC")


def timestamp_offset():
    bad = q("select '2026-10-23 10:00-04'::timestamp")
    good = q("select '2026-10-23 10:00-04'::timestamptz at time zone 'UTC'")
    return bad.hour == 10 and good.hour == 14, f"'10:00-04' as timestamp kept {bad:%H:%M}, offset dropped; timestamptz is {good:%H:%M} UTC"


def between_end():
    rows = "(values (timestamptz '2026-10-31 15:00+00')) v(ts)"
    bad = q(f"select count(*) from {rows} where ts between '2026-10-01' and '2026-10-31'")
    good = q(f"select count(*) from {rows} where ts >= '2026-10-01' and ts < '2026-11-01'")
    return bad == 0 and good == 1, f"a payment at Oct 31 15:00: between found {bad}; >= Oct 1 and < Nov 1 found {good}"


def now_tx_start():
    with conn() as c:
        a, ca = c.execute("select now(), clock_timestamp()").fetchone()
        c.execute("select pg_sleep(0.3)")
        b, cb = c.execute("select now(), clock_timestamp()").fetchone()
    return a == b and cb > ca, f"now() 0.3s apart in one transaction: equal={a == b}; clock_timestamp() moved {(cb - ca).total_seconds():.1f}s"


def default_now_literal():
    main.execute("create table dn1 (id int, at timestamptz default 'now')")
    main.execute("create table dn2 (id int, at timestamptz default now())")
    for i in (1, 2):
        main.execute("insert into dn1 (id) values (%s)", [i])
        main.execute("insert into dn2 (id) values (%s)", [i])
        time.sleep(0.2)
    bad, good = q("select count(distinct at) from dn1"), q("select count(distinct at) from dn2")
    stored = q("select pg_get_expr(adbin, adrelid) from pg_attrdef where adrelid = 'dn1'::regclass")
    return bad == 1 and good == 2, f"two inserts 0.2s apart got {bad} distinct time; stored default is {stored[:44]}...; default now() gave {good}"


def month_drift():
    bad = q("select ('2026-01-31'::date + interval '1 month') + interval '1 month'")
    good = q("select '2026-01-31'::date + 2 * interval '1 month'")
    return bad.date() == dt.date(2026, 3, 28) and good.date() == dt.date(2026, 3, 31), (
        f"Jan 31 plus a month, twice: {bad:%b %d}; anchor + 2 months: {good:%b %d}")


def retype_to_timestamptz():
    for t in ("at1", "at2"):
        main.execute(f"create table {t} (ts timestamp)")
        main.execute(f"insert into {t} values ('2026-10-23 12:00')")
    main.execute("set time zone 'America/New_York'")
    main.execute("alter table at1 alter column ts type timestamptz")
    main.execute("alter table at2 alter column ts type timestamptz using ts at time zone 'UTC'")
    main.execute("set time zone 'UTC'")
    bad, good = q("select to_char(ts, 'HH24:MI') from at1"), q("select to_char(ts, 'HH24:MI') from at2")
    return bad != "12:00" and good == "12:00", f"12:00 UTC stored as timestamp became {bad} UTC when altered from a New York session; using ts at time zone 'UTC' kept {good}"


def posix_offset_sign():
    ts = "timestamptz '2026-10-23 12:00+00'"
    bad = q(f"select to_char({ts} at time zone '+05:00', 'HH24:MI')")
    good = q(f"select to_char({ts} at time zone interval '+05:00', 'HH24:MI')")
    iana = q(f"select to_char({ts} at time zone 'Asia/Karachi', 'HH24:MI')")
    return bad == "07:00" and good == iana == "17:00", f"12:00 UTC at time zone '+05:00' gave {bad}; interval '+05:00' gave {good}; 'Asia/Karachi' gave {iana}"


# ---------- jsonb ----------

def jsonb_set_null():
    main.execute("create table js1 (id int, data jsonb)")
    main.execute("""insert into js1 values (1, '{"a": 1}'), (2, '{"a": 1}')""")
    main.execute("update js1 set data = jsonb_set(data, '{nick}', to_jsonb(%s::text)) where id = 1", [None])
    main.execute("update js1 set data = jsonb_set_lax(data, '{nick}', to_jsonb(%s::text)) where id = 2", [None])
    bad, good = q("select data from js1 where id = 1"), q("select data from js1 where id = 2")
    return bad is None and good == {"a": 1, "nick": None}, f"jsonb_set with a NULL value turned the whole column into {bad}; jsonb_set_lax gave {good}"


def jsonb_concat_shallow():
    bad = q("""select '{"s": {"a": 1, "b": 2}}'::jsonb || '{"s": {"a": 9}}'""")
    good = q("""select jsonb_set('{"s": {"a": 1, "b": 2}}'::jsonb, '{s,a}', '9')""")
    return bad == {"s": {"a": 9}} and good == {"s": {"a": 9, "b": 2}}, f"|| merge gave {bad}, b was lost; jsonb_set on the path gave {good}"


def jsonb_set_missing_path():
    main.execute("create table jp (id int, d jsonb)")
    main.execute("insert into jp values (1, '{}'), (2, '{}')")
    main.execute("update jp set d = jsonb_set(d, '{x,y}', '1') where id = 1")
    main.execute("update jp set d['x']['y'] = '1' where id = 2")
    bad, good = q("select d from jp where id = 1"), q("select d from jp where id = 2")
    return bad == {} and good == {"x": {"y": 1}}, f"jsonb_set(d, '{{x,y}}', '1') with no x left {bad}; d['x']['y'] = '1' gave {good}"


def jsonb_text():
    bad = q("""select ('{"n": 9}'::jsonb ->> 'n') > '10'""")
    good = q("""select ('{"n": 9}'::jsonb ->> 'n')::int > 10""")
    return bad is True and good is False, f"9 > 10 through ->> is {bad} (text compare); with ::int it is {good}"


# ---------- schema and constraints ----------

def create_if_not_exists_noop():
    notices = []

    def on_notice(d):
        notices.append(d.message_primary)

    main.add_notice_handler(on_notice)
    main.execute("create table ce (id int)")
    main.execute("create table if not exists ce (id int, email text not null)")
    before = col("select column_name::text from information_schema.columns where table_name = 'ce' order by ordinal_position")
    main.execute("alter table ce add column email text")
    after = col("select column_name::text from information_schema.columns where table_name = 'ce' order by ordinal_position")
    main.remove_notice_handler(on_notice)
    return before == ["id"] and after == ["id", "email"], (
        f"edited create table if not exists left columns {before}, only a notice: {notices[-1] if notices else None!r}; "
        f"alter table add column gave {after}")


def updated_at_no_trigger():
    main.execute("create table ua (id int primary key, name text, updated_at timestamptz not null default now())")
    main.execute("insert into ua (id, name) values (1, 'a'), (2, 'a')")
    t0 = dict(main.execute("select id, updated_at from ua").fetchall())
    main.execute("update ua set name = 'b' where id = 1")
    bad = q("select updated_at from ua where id = 1")
    main.execute("create function ua_touch() returns trigger language plpgsql as "
                 "$$ begin new.updated_at := now(); return new; end $$")
    main.execute("create trigger ua_touch before update on ua for each row execute function ua_touch()")
    main.execute("update ua set name = 'b' where id = 2")
    good = q("select updated_at from ua where id = 2")
    return bad == t0[1] and good > t0[2], f"after an update, updated_at {'did not change' if bad == t0[1] else 'changed'}; with a before update trigger it moved {(good - t0[2]).total_seconds() * 1000:.1f}ms"


def fk_not_indexed():
    main.execute("create table p (id int primary key)")
    main.execute("create table ch (id int primary key, p_id int references p(id))")
    sql = "select count(*) from pg_indexes where tablename = 'ch' and indexdef like '%p_id%'"
    n = q(sql)
    main.execute("create index on ch (p_id)")
    fixed = q(sql)
    return n == 0 and fixed == 1, f"indexes on the foreign key column after create table: {n}; after create index: {fixed}"


def cascade_delete():
    for t, rule in (("cd1", "cascade"), ("cd2", "restrict")):
        main.execute(f"create table {t}_users (id int primary key)")
        main.execute(f"create table {t}_orders (id int primary key, user_id int references {t}_users on delete {rule})")
        main.execute(f"insert into {t}_users values (1)")
        main.execute(f"insert into {t}_orders values (1, 1), (2, 1)")
    main.execute("delete from cd1_users where id = 1")
    left = q("select count(*) from cd1_orders")
    fixed = raises("delete from cd2_users where id = 1", errors.RestrictViolation)
    kept = q("select count(*) from cd2_orders")
    return left == 0 and fixed and kept == 2, f"deleting a user with on delete cascade left {left} of 2 orders; on delete restrict raised an error and kept {kept}"


def trigger_return_null():
    main.execute("create table tr (id int, email text)")
    main.execute("create function tr_norm() returns trigger language plpgsql as "
                 "$$ begin new.email := lower(new.email); return null; end $$")
    main.execute("create trigger tr_norm before insert on tr for each row execute function tr_norm()")
    rc = main.execute("insert into tr values (1, 'A@X.COM')").rowcount
    bad = q("select count(*) from tr")
    main.execute("create or replace function tr_norm() returns trigger language plpgsql as "
                 "$$ begin new.email := lower(new.email); return new; end $$")
    rc2 = main.execute("insert into tr values (2, 'A@X.COM')").rowcount
    good = q("select email from tr where id = 2")
    return rc == 0 and bad == 0 and rc2 == 1 and good == "a@x.com", (
        f"before insert trigger ending in return null: insert reported {rc} rows, table has {bad}, no error; return new saved {good!r}")


def check_current_date():
    # Pago Pago (UTC-11) and Kiritimati (UTC+14) are always on different dates, which stands in for a day passing.
    main.execute("set time zone 'Pacific/Pago_Pago'")
    main.execute("create table cc1 (id int, due date check (due >= current_date), note text)")
    main.execute("create table cc2 (id int, created_on date not null default current_date, due date, note text, "
                 "check (due >= created_on))")
    main.execute("insert into cc1 (id, due) values (1, current_date)")
    main.execute("insert into cc2 (id, due) values (1, current_date)")
    main.execute("set time zone 'Pacific/Kiritimati'")
    bad = raises("update cc1 set note = 'paid' where id = 1", errors.CheckViolation)
    good = not raises("update cc2 set note = 'paid' where id = 1", Exception)
    return bad and good, (f"a day later, updating only the note on a valid row {'failed the check' if bad else 'worked'}; "
                          f"check (due >= created_on) {'allowed' if good else 'blocked'} it")


def pg18_virtual():
    if int(q("show server_version_num")) < 180000:
        return None, "Postgres older than 18"
    main.execute("create table g (c numeric, ok boolean generated always as (c > 0.85))")
    kind = q("select attgenerated from pg_attribute where attrelid = 'g'::regclass and attname = 'ok'")
    refused = raises("create index on g (ok)", errors.FeatureNotSupported)
    main.execute("create table g2 (c numeric, ok boolean generated always as (c > 0.85) stored)")
    fixed = not raises("create index on g2 (ok)", Exception)
    return kind == "v" and refused and fixed, (f"no keyword gave a {'virtual' if kind == 'v' else 'stored'} column, "
                                               f"index {'refused' if refused else 'allowed'}; with stored, index {'allowed' if fixed else 'refused'}")


# ---------- writes, upserts, sequences ----------

def update_zero_rows():
    main.execute("create table st (id int, status text)")
    main.execute("insert into st values (1, 'issued')")
    cur = main.execute("update st set status = 'issued' where id = 1 and status = 'draft'")
    ret = main.execute("update st set status = 'issued' where id = 1 and status = 'draft' returning id").fetchall()
    return cur.rowcount == 0 and ret == [], f"guarded update that matched nothing: rowcount {cur.rowcount}, no error; returning id gave {ret}"


def conflict_no_target():
    main.execute("create table cn (key text unique, email text unique)")
    main.execute("insert into cn values ('k1', 'ann@x.com')")
    rc = main.execute("insert into cn values ('k2', 'ann@x.com') on conflict do nothing").rowcount
    fixed = raises("insert into cn values ('k3', 'ann@x.com') on conflict (key) do nothing", errors.UniqueViolation)
    return rc == 0 and fixed, (f"a new key with a taken email: on conflict do nothing inserted {rc} rows, no error; "
                               f"on conflict (key) {'raised UniqueViolation on email' if fixed else 'swallowed it'}")


def conflict_returning():
    main.execute("create table k (id int generated always as identity, key text unique)")
    main.execute("insert into k (key) values ('evt-1')")
    bad = main.execute("insert into k (key) values ('evt-1') on conflict do nothing returning id").fetchall()
    good = main.execute("insert into k (key) values ('evt-1') "
                        "on conflict (key) do update set key = excluded.key returning id").fetchall()
    return bad == [] and len(good) == 1, f"on conflict do nothing returning id gave {len(bad)} rows; do update ... returning gave {len(good)}"


def explicit_id_sequence():
    main.execute("create table ei (id int generated by default as identity primary key, name text)")
    main.execute("insert into ei (id, name) values (1, 'seed'), (2, 'seed'), (3, 'seed')")
    failed = raises("insert into ei (name) values ('new')", errors.UniqueViolation)
    main.execute("select setval(pg_get_serial_sequence('ei', 'id'), (select max(id) from ei))")
    got = main.execute("insert into ei (name) values ('new') returning id").fetchone()[0]
    return failed and got == 4, (f"after seeding ids 1 to 3, the next insert {'failed with duplicate key' if failed else 'worked'}; "
                                 f"after setval it got id {got}")


def sequence_gaps():
    main.execute("create table s (id int generated always as identity, v text)")
    main.execute("create table s_counter (n int not null)")
    main.execute("insert into s_counter values (0)")
    with conn() as c:
        c.execute("insert into s (v) values ('rolled back')")
        c.execute("update s_counter set n = n + 1")
        c.rollback()
    got = main.execute("insert into s (v) values ('kept') returning id").fetchone()[0]
    with main.transaction():
        n = main.execute("update s_counter set n = n + 1 returning n").fetchone()[0]
    return got == 2 and n == 1, f"first saved row got id {got} after one rolled-back insert; a counter row updated in the transaction gave {n}"


# ---------- two requests at once ----------

def race(table):
    a, b = conn(), conn()
    try:
        for c in (a, b):
            c.execute(f"select count(*) from {table} where email = 'ann@x.com'").fetchone()
        a.execute(f"insert into {table} values ('ann@x.com')")
        a.commit()
        try:
            b.execute(f"insert into {table} values ('ann@x.com')")
            b.commit()
            return "saved"
        except errors.UniqueViolation:
            return "refused"
    finally:
        a.close()
        b.close()


def check_then_insert():
    main.execute("create table r1 (email text)")
    main.execute("create table r2 (email text unique)")
    bad, good = race("r1"), race("r2")
    return bad == "saved" and good == "refused", f"both requests checked, found none, inserted: second {bad}; with unique the second was {good}"


def lost_update():
    main.execute("create table acct (id int primary key, balance int)")

    def two_withdrawals(sql_for):
        main.execute("delete from acct")
        main.execute("insert into acct values (1, 100)")
        a, b = conn(), conn()
        try:
            ra = a.execute("select balance from acct where id = 1").fetchone()[0]
            rb = b.execute("select balance from acct where id = 1").fetchone()[0]
            a.execute(sql_for(ra))
            a.commit()
            b.execute(sql_for(rb))
            b.commit()
        finally:
            a.close()
            b.close()
        return q("select balance from acct where id = 1")

    bad = two_withdrawals(lambda read: f"update acct set balance = {read - 30} where id = 1")
    good = two_withdrawals(lambda read: "update acct set balance = balance - 30 where id = 1")
    return bad == 70 and good == 40, f"100 minus two 30s, read then write: {bad}; balance = balance - 30: {good}"


def for_update_no_row():
    main.execute("create table fu1 (email text)")
    main.execute("create table fu2 (email text)")
    find = "select 1 from {} where email = 'ann@x.com' for update"
    a, b = conn(), conn()
    try:
        a.execute(find.format("fu1")).fetchall()
        b.execute(find.format("fu1")).fetchall()
        a.execute("insert into fu1 values ('ann@x.com')")
        a.commit()
        b.execute("insert into fu1 values ('ann@x.com')")
        b.commit()
    finally:
        a.close()
        b.close()
    bad = q("select count(*) from fu1")

    lock = "select pg_advisory_xact_lock(hashtext('ann@x.com'))"
    signup = f"{lock}; insert into fu2 select 'ann@x.com' where not exists (select 1 from fu2 where email = 'ann@x.com')"
    a, b = conn(), conn()
    try:
        a.execute(lock)
        a.execute(find.format("fu2")).fetchall()
        t, out = background(b, signup)
        time.sleep(0.3)
        b_waited = t.is_alive()
        a.execute("insert into fu2 values ('ann@x.com')")
        a.commit()
        t.join(10)
    finally:
        a.close()
        b.close()
    good = q("select count(*) from fu2")
    return bad == 2 and b_waited and out.get("result") == "ok" and good == 1, (
        f"select ... for update found no row, so nothing was locked: both requests inserted ({bad} rows); "
        f"pg_advisory_xact_lock made the second wait and it saved {good} row")


def write_skew():
    main.execute("create table ws (name text primary key, on_call boolean not null)")
    count = "select count(*) from ws where on_call"

    def two_doctors(level):
        main.execute("delete from ws")
        main.execute("insert into ws values ('alice', true), ('bob', true)")
        a, b = conn(), conn()
        a.isolation_level = b.isolation_level = level
        failed = False
        try:
            seen = a.execute(count).fetchone()[0], b.execute(count).fetchone()[0]
            a.execute("update ws set on_call = false where name = 'alice'")
            try:
                b.execute("update ws set on_call = false where name = 'bob'")
                a.commit()
                b.commit()
            except errors.SerializationFailure:
                failed = True
                b.rollback()
                if a.info.transaction_status != psycopg.pq.TransactionStatus.IDLE:
                    a.commit()
                if b.execute(count).fetchone()[0] >= 2:
                    b.execute("update ws set on_call = false where name = 'bob'")
                b.commit()
        finally:
            a.close()
            b.close()
        return seen, q(count), failed

    seen, rc, _ = two_doctors(psycopg.IsolationLevel.READ_COMMITTED)
    _, rr, _ = two_doctors(psycopg.IsolationLevel.REPEATABLE_READ)
    _, good, failed = two_doctors(psycopg.IsolationLevel.SERIALIZABLE)
    return rc == 0 and rr == 0 and failed and good == 1, (
        f"both saw {seen[0]} on call and both went off, leaving {rc} under read committed and {rr} under repeatable read; "
        f"serializable gave the second a SerializationFailure, and its retry left {good} on call")


def queue_skip_locked():
    main.execute("create table qj (id int primary key, status text)")
    reset = "delete from qj; insert into qj values (1, 'pending'), (2, 'pending')"
    main.execute(reset)
    a, b = conn(), conn()
    pick = "select id from qj where status = 'pending' order by id limit 1"
    try:
        ga, gb = a.execute(pick).fetchone()[0], b.execute(pick).fetchone()[0]
        for c, got in ((a, ga), (b, gb)):
            c.execute("update qj set status = 'running' where id = %s", [got])
            c.commit()
        main.execute(reset)
        claim = ("update qj set status = 'running' where id = "
                 "(select id from qj where status = 'pending' order by id for update skip locked limit 1) returning id")
        fa, fb = a.execute(claim).fetchone()[0], b.execute(claim).fetchone()[0]
        a.commit()
        b.commit()
    finally:
        a.close()
        b.close()
    return (ga, gb) == (1, 1) and (fa, fb) == (1, 2), f"two workers, select then update: both took job {ga} and {gb}; for update skip locked gave jobs {fa} and {fb}"


def id_commit_order():
    for t in ("io1", "io2"):
        main.execute(f"create table {t} (id int generated always as identity primary key, body text, done_at timestamptz)")
    a = conn()
    try:
        a.execute("insert into io1 (body) values ('first')")
        main.execute("insert into io1 (body) values ('second')")
        poll1 = col("select id from io1 where id > 0 order by id")
        a.commit()
        poll2 = col("select id from io1 where id > %s order by id", [max(poll1)])

        claim = ("update io2 set done_at = now() where id in "
                 "(select id from io2 where done_at is null for update skip locked) returning id")
        a.execute("insert into io2 (body) values ('first')")
        main.execute("insert into io2 (body) values ('second')")
        fix1 = col(claim)
        a.commit()
        fix2 = col(claim)
    finally:
        a.close()
    return poll1 == [2] and poll2 == [] and fix1 == [2] and fix2 == [1], (
        f"id 1 committed after id 2: poller saw {poll1}, then id > 2 found {poll2}, so id 1 was never read; "
        f"claiming where done_at is null got {fix1} then {fix2}")


def merge_upsert_race():
    main.execute("create table mu (key text primary key, n int not null)")
    merge = ("merge into mu using (values ('page')) s(key) on mu.key = s.key "
             "when matched then update set n = mu.n + 1 when not matched then insert values (s.key, 1)")
    upsert = "insert into mu values ('page', 1) on conflict (key) do update set n = mu.n + 1"

    def two_hits(sql):
        main.execute("delete from mu")
        a, b = conn(), conn()
        try:
            a.execute(sql)
            t, out = background(b, sql)
            time.sleep(0.3)
            a.commit()
            t.join(10)
        finally:
            a.close()
            b.close()
        return out.get("result"), q("select n from mu")

    bad, good = two_hits(merge), two_hits(upsert)
    return bad == ("UniqueViolation", 1) and good == ("ok", 2), (
        f"two concurrent first hits: merge gave the second {bad[0]}, count {bad[1]}; on conflict do update gave {good[0]}, count {good[1]}")


def advisory_lock_survives_rollback():
    a, b = conn(), conn()
    try:
        a.execute("select pg_advisory_lock(4201)")
        a.rollback()
        held = not b.execute("select pg_try_advisory_lock(4201)").fetchone()[0]
        b.rollback()
        a.execute("select pg_advisory_xact_lock(4202)")
        a.rollback()
        free = b.execute("select pg_try_advisory_lock(4202)").fetchone()[0]
        b.execute("select pg_advisory_unlock(4202)")
        b.commit()
    finally:
        a.close()
        b.close()
    return held and free, (f"after rollback, pg_advisory_lock was {'still held' if held else 'released'}; "
                           f"pg_advisory_xact_lock was {'released' if free else 'still held'}")


# ---------- locks, timeouts, migrations ----------

def idle_in_transaction():
    main.execute("create table it (id int)")
    a = conn()
    try:
        a.execute("select * from it").fetchall()
        state = q("select state from pg_stat_activity where pid = %s", [a.info.backend_pid])
        blocked = waits("alter table it add column note text")
    finally:
        a.close()
    a = psycopg.connect(dbname=DB, options="-c idle_in_transaction_session_timeout=500ms")
    try:
        a.execute("select * from it").fetchall()
        time.sleep(1.0)
        fixed = not waits("alter table it add column note text")
    finally:
        a.close()
    return state == "idle in transaction" and blocked and fixed, (
        f"a read left open showed state {state!r} and made alter table wait past 300ms; "
        f"with idle_in_transaction_session_timeout=500ms the session was ended and alter table ran")


def ddl_lock_queue():
    main.execute("create table dq (id int)")
    a, b = conn(), conn()
    try:
        a.execute("select * from dq").fetchall()
        t, out = background(b, "alter table dq add column note text")
        time.sleep(0.3)
        reads_blocked = waits("select count(*) from dq")
        a.rollback()
        t.join(10)
    finally:
        a.close()
        b.close()
    a, b = conn(), conn()
    try:
        a.execute("select * from dq").fetchall()
        b.execute("set lock_timeout = '300ms'")
        alter_gave_up = raises("alter table dq add column note2 text", errors.LockNotAvailable, b)
        b.rollback()
        reads_ok = not waits("select count(*) from dq")
        a.rollback()
    finally:
        a.close()
        b.close()
    return reads_blocked and out.get("result") == "ok" and alter_gave_up and reads_ok, (
        "while one open transaction had read the table, alter table waited and a plain select queued behind it past 300ms; "
        "with lock_timeout on the alter, it gave up and the select ran")


def no_timeouts():
    v = q("show statement_timeout")
    main.execute("set statement_timeout = '200ms'")
    fixed = raises("select pg_sleep(1)", errors.QueryCanceled)
    main.execute("set statement_timeout = 0")
    return v == "0" and fixed, f"default statement_timeout is {v} (none); set to 200ms, a 1s query was {'cancelled' if fixed else 'allowed'}"


def index_blocks_writes():
    main.execute("create table w (x int)")
    main.execute("insert into w select g from generate_series(1, 300) g")
    # A deliberately slow "immutable" function stretches the build so the insert lands mid-build.
    main.execute("create function w_slow(int) returns int language plpgsql immutable as "
                 "$$ begin perform pg_sleep(0.003); return $1; end $$")

    def insert_during(sql):
        c = conn(autocommit=True)
        try:
            t, out = background(c, sql)
            time.sleep(0.3)
            blocked = waits("insert into w values (0)")
            t.join(60)
        finally:
            c.close()
        if out.get("result") != "ok":
            raise RuntimeError(f"{sql} failed: {out.get('result')}")
        return blocked

    bad = insert_during("create index w_plain on w (w_slow(x))")
    good = insert_during("create index concurrently w_conc on w (w_slow(x))")
    return bad and not good, (f"during create index an insert {'waited past 300ms' if bad else 'went through'}; "
                              f"during create index concurrently it {'waited' if good else 'went through'}")


def migration_holds_locks():
    main.execute("create table mh (id int)")
    main.execute("insert into mh select generate_series(1, 100)")
    a = conn()
    try:
        a.execute("alter table mh add column note text")
        a.execute("update mh set note = 'x'")
        bad = waits("select count(*) from mh")
        a.rollback()
        a.execute("alter table mh add column note text")
        a.commit()
        a.execute("update mh set note = 'x'")
        good = not waits("select count(*) from mh")
        a.rollback()
    finally:
        a.close()
    return bad and good, (f"alter plus backfill in one transaction: reads {'waited past 300ms' if bad else 'ran'} during the backfill; "
                          f"alter committed first, reads {'ran' if good else 'waited'} during the backfill")


def filenode(table):
    return q("select pg_relation_filenode(%s::regclass)", [table])


def volatile_default_rewrite():
    for t in ("vd1", "vd2"):
        main.execute(f"create table {t} (id int)")
        main.execute(f"insert into {t} select generate_series(1, 100)")
    f0 = filenode("vd1")
    main.execute("alter table vd1 add column token uuid default gen_random_uuid()")
    rewrote = filenode("vd1") != f0
    g0 = filenode("vd2")
    main.execute("alter table vd2 add column token uuid")
    main.execute("alter table vd2 alter column token set default gen_random_uuid()")
    kept = filenode("vd2") == g0
    return rewrote and kept, (f"add column ... default gen_random_uuid() {'rewrote the table' if rewrote else 'did not rewrite'}; "
                              f"add column then set default {'did not rewrite' if kept else 'rewrote'}")


def alter_type_rewrite():
    for t in ("atr1", "atr2"):
        main.execute(f"create table {t} (id int primary key)")
        main.execute(f"insert into {t} select generate_series(1, 100)")
    f0 = filenode("atr1")
    main.execute("alter table atr1 alter column id type bigint")
    rewrote = filenode("atr1") != f0
    g0 = filenode("atr2")
    main.execute("alter table atr2 add column id_new bigint")
    kept = filenode("atr2") == g0
    return rewrote and kept, (f"alter column id type bigint {'rewrote the table and its index' if rewrote else 'did not rewrite'}; "
                              f"adding a bigint column {'did not rewrite' if kept else 'rewrote'}")


def validate_under_lock():
    main.execute("create table vl_parent (id int primary key)")
    main.execute("insert into vl_parent select generate_series(1, 100)")
    main.execute("create table vl (id int, parent_id int, qty int)")
    main.execute("insert into vl select g, g, 1 from generate_series(1, 100) g")
    next_parent = iter(range(1000, 2000))

    def probe(*ddl):
        a = conn()
        try:
            for s in ddl:
                a.execute(s)
            return waits("insert into vl values (0, 1, 1)"), waits(f"insert into vl_parent values ({next(next_parent)})")
        finally:
            a.rollback()
            a.close()

    bad = {
        "check": probe("alter table vl add constraint vl_qty check (qty > 0)"),
        "fk": probe("alter table vl add constraint vl_fk foreign key (parent_id) references vl_parent"),
        "not null": probe("alter table vl alter column qty set not null"),
    }
    main.execute("alter table vl add constraint vl_qty check (qty > 0) not valid")
    main.execute("alter table vl add constraint vl_fk foreign key (parent_id) references vl_parent not valid")
    main.execute("alter table vl add constraint vl_qty_nn not null qty not valid")
    good = {c: probe(f"alter table vl validate constraint {c}") for c in ("vl_qty", "vl_fk", "vl_qty_nn")}
    blocked = bad["check"][0] and bad["fk"] == (True, True) and bad["not null"][0]
    free = not any(w for pair in good.values() for w in pair)
    return blocked and free, (
        f"inserts waited during add check: {bad['check'][0]}, add foreign key: child {bad['fk'][0]} parent {bad['fk'][1]}, "
        f"set not null: {bad['not null'][0]}; during validate constraint after not valid, any insert waited: {not free}")


# ---------- roles, RLS, session state ----------

def rls_owner_bypass():
    main.execute(f"create schema rl authorization {OWNER}")
    main.execute(f"grant usage on schema rl to {APP}")
    o, a = as_role(OWNER), as_role(APP)
    try:
        o.execute("create table rl.docs (tenant int, body text)")
        o.execute("insert into rl.docs values (1, 'a'), (2, 'b')")
        o.execute("alter table rl.docs enable row level security")
        o.execute("create policy tenant_only on rl.docs using (tenant = current_setting('app.tenant')::int)")
        o.execute(f"grant select on rl.docs to {APP}")
        for c in (o, a, main):
            c.execute("set app.tenant = '1'")
        count = "select count(*) from rl.docs"
        owner = o.execute(count).fetchone()[0]
        app = a.execute(count).fetchone()[0]
        o.execute("alter table rl.docs force row level security")
        forced = o.execute(count).fetchone()[0]
        superuser = q(count)
    finally:
        o.close()
        a.close()
    return owner == 2 and app == 1 and forced == 1, (
        f"policy for tenant 1: the table owner saw {owner} of 2 rows; a separate app role saw {app}; "
        f"after force row level security the owner saw {forced}; a superuser saw {superuser}")


def set_leaks_to_next_request():
    c = conn()
    try:
        c.execute("set app.tenant_id = '42'")
        c.commit()
        leaked = c.execute("select current_setting('app.tenant_id', true)").fetchone()[0]
        c.commit()
    finally:
        c.close()
    c = conn()
    try:
        c.execute("select set_config('app.tenant_id', '42', true)")
        c.commit()
        after = c.execute("select current_setting('app.tenant_id', true)").fetchone()[0]
        c.commit()
    finally:
        c.close()
    return leaked == "42" and after == "", (
        f"set app.tenant_id in request 1, then request 2 on the same connection read {leaked!r}; "
        f"set_config(..., true) read {after!r} after commit")


def view_bypasses_rls():
    main.execute(f"create schema rv authorization {OWNER}")
    main.execute(f"grant usage on schema rv to {APP}")
    o, a = as_role(OWNER), as_role(APP)
    try:
        o.execute("create table rv.docs (tenant int, body text)")
        o.execute("insert into rv.docs values (1, 'a'), (2, 'b')")
        o.execute("alter table rv.docs enable row level security")
        o.execute("create policy tenant_only on rv.docs using (tenant = current_setting('app.tenant')::int)")
        o.execute("create view rv.docs_v as select * from rv.docs")
        o.execute("create view rv.docs_inv with (security_invoker = true) as select * from rv.docs")
        o.execute(f"grant select on rv.docs, rv.docs_v, rv.docs_inv to {APP}")
        a.execute("set app.tenant = '1'")
        table = a.execute("select count(*) from rv.docs").fetchone()[0]
        view = a.execute("select count(*) from rv.docs_v").fetchone()[0]
        inv = a.execute("select count(*) from rv.docs_inv").fetchone()[0]
    finally:
        o.close()
        a.close()
    return table == 1 and view == 2 and inv == 1, (
        f"app role for tenant 1: table gave {table} row; a plain view gave {view}; a security_invoker view gave {inv}")


def grant_misses_new_tables():
    main.execute(f"create schema gm authorization {MIG}")
    m, a = as_role(MIG), as_role(APP)
    try:
        m.execute("create table gm.a (id int)")
        m.execute(f"grant usage on schema gm to {APP}")
        m.execute(f"grant select on all tables in schema gm to {APP}")
        m.execute("create table gm.b (id int)")
        reads_a = not raises("select * from gm.a", errors.InsufficientPrivilege, a)
        denied_b = raises("select * from gm.b", errors.InsufficientPrivilege, a)
        superuser_b = not raises("select * from gm.b", Exception)
        main.execute(f"alter default privileges in schema gm grant select on tables to {APP}")
        m.execute("create table gm.c (id int)")
        denied_c = raises("select * from gm.c", errors.InsufficientPrivilege, a)
        main.execute(f"alter default privileges for role {MIG} in schema gm grant select on tables to {APP}")
        m.execute("create table gm.d (id int)")
        reads_d = not raises("select * from gm.d", errors.InsufficientPrivilege, a)
    finally:
        m.close()
        a.close()
    return reads_a and denied_b and superuser_b and denied_c and reads_d, (
        f"grant on all tables, then a new table: app role denied={denied_b}, superuser read it={superuser_b}; "
        f"default privileges set by another role, denied={denied_c}; for role migrator, app read it={reads_d}")


# ---------- run ----------

CHECKS = [
    ("numeric-rounds", numeric_rounds), ("int-division", int_division), ("float-money", float_money),
    ("numeric-no-scale", numeric_no_scale), ("int-column-rounds", int_column_rounds), ("round-float", round_float),
    ("varchar-cast", varchar_cast), ("like-wildcards", like_wildcards), ("case-unique", case_unique),
    ("collation-sort", collation_sort),
    ("check-passes-null", check_passes_null), ("null-equals", null_equals), ("not-in-null", not_in_null),
    ("nulls-unique", nulls_unique), ("aggregates-null", aggregates_null), ("empty-array-null", empty_array_null),
    ("concat-null", concat_null), ("nulls-sort", nulls_sort), ("update-subquery-null", update_subquery_null),
    ("limit-null", limit_null),
    ("left-join-where", left_join_where), ("count-star-left-join", count_star_left_join), ("no-order-by", no_order_by),
    ("offset-pagination", offset_pagination), ("update-from-fanout", update_from_fanout), ("union-dedups", union_dedups),
    ("subquery-outer-column", subquery_outer_column),
    ("timestamp-local-default", timestamp_local_default), ("timestamptz-no-offset", timestamptz_no_offset),
    ("date-session-tz", date_session_tz), ("timestamp-offset", timestamp_offset), ("between-end", between_end),
    ("now-tx-start", now_tx_start), ("default-now-literal", default_now_literal), ("month-drift", month_drift),
    ("retype-to-timestamptz", retype_to_timestamptz), ("posix-offset-sign", posix_offset_sign),
    ("jsonb-set-null", jsonb_set_null), ("jsonb-concat-shallow", jsonb_concat_shallow),
    ("jsonb-set-missing-path", jsonb_set_missing_path), ("jsonb-text", jsonb_text),
    ("create-if-not-exists-noop", create_if_not_exists_noop), ("updated-at-no-trigger", updated_at_no_trigger),
    ("fk-not-indexed", fk_not_indexed), ("cascade-delete", cascade_delete), ("trigger-return-null", trigger_return_null),
    ("check-current-date", check_current_date), ("pg18-virtual", pg18_virtual),
    ("update-zero-rows", update_zero_rows), ("conflict-no-target", conflict_no_target),
    ("conflict-returning", conflict_returning), ("explicit-id-sequence", explicit_id_sequence),
    ("sequence-gaps", sequence_gaps),
    ("check-then-insert", check_then_insert), ("lost-update", lost_update), ("for-update-no-row", for_update_no_row),
    ("write-skew", write_skew), ("queue-skip-locked", queue_skip_locked), ("id-commit-order", id_commit_order),
    ("merge-upsert-race", merge_upsert_race), ("advisory-lock-survives-rollback", advisory_lock_survives_rollback),
    ("idle-in-transaction", idle_in_transaction), ("ddl-lock-queue", ddl_lock_queue), ("no-timeouts", no_timeouts),
    ("index-blocks-writes", index_blocks_writes), ("migration-holds-locks", migration_holds_locks),
    ("volatile-default-rewrite", volatile_default_rewrite), ("alter-type-rewrite", alter_type_rewrite),
    ("validate-under-lock", validate_under_lock),
    ("rls-owner-bypass", rls_owner_bypass), ("set-leaks-to-next-request", set_leaks_to_next_request),
    ("view-bypasses-rls", view_bypasses_rls), ("grant-misses-new-tables", grant_misses_new_tables),
]

with psycopg.connect("dbname=postgres", autocommit=True) as admin:
    admin.execute(f"create database {DB}")
    for role in (OWNER, APP, MIG):
        admin.execute(f"create role {role} nologin nosuperuser nobypassrls")
try:
    main = conn(autocommit=True)
    print(f"Postgres {q('show server_version')} | psycopg {psycopg.__version__} | Python {platform.python_version()} "
          f"(scratch database {DB})")
    for name, fn in CHECKS:
        check(name, fn)
    main.close()
finally:
    with psycopg.connect("dbname=postgres", autocommit=True) as admin:
        admin.execute(f"drop database if exists {DB} with (force)")
        for role in (OWNER, APP, MIG):
            admin.execute(f"drop role if exists {role}")

print(f"\n{statuses.count('HOLDS')} of {len(statuses)} footguns still hold. Scratch database and roles dropped.")
sys.exit(0 if all(s in ("HOLDS", "SKIP ") for s in statuses) else 1)
