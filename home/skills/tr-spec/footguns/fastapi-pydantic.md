# FastAPI and Pydantic footguns

A footgun is a default, or the obvious way to write something, that quietly does the wrong
thing. Each row was set off on purpose on 2026-10-21 with Python 3.14.5, FastAPI 0.156.8,
Starlette 1.9.0, Pydantic 2.14.1, pydantic-settings 2.16.1, httpx 0.28.1, SQLAlchemy 2.1.5,
psycopg 3.3.6 and Postgres 18.4, and its fix was run too unless the row says "fix not run".
After any upgrade, rerun the checks. HOLDS means the row still applies. GONE means a version
changed it, so fix the row.

    uv run ~/.claude/skills/tr-spec/footguns/checks/fastapi-pydantic.py

Start here. These ten bite most often: `commit-after-yield`, `async-blocking`, `post-200`, `no-response-model`, `broad-except-500`, `extra-ignored`, `blank-string`, `patch-wipes-fields`, `cors-wildcard-credentials`, `overrides-leak`.

## Database sessions and dependencies

| Check | Agent writes | What happens | Do this instead | Source |
|---|---|---|---|---|
| commit-after-yield | A `get_db()` dependency that runs `yield db` and then `db.commit()` | A duplicate email got `201 {"email":"taken@x"}`, then the commit raised `IntegrityError` after the response was sent and no row was written. The default TestClient re-raises it, so only production hides it. | Let `get_db` only open and close the session, and call `db.commit()` in the route with `IntegrityError` turned into a 409 (got 409). `Depends(get_db, scope="function")` at least gave a 500. | [Dependencies with yield, early exit and scope](https://fastapi.tiangolo.com/tutorial/dependencies/dependencies-with-yield/#early-exit-and-scope) |
| returned-error-commits | `db.add(debit)`, then `return JSONResponse({"detail": "insufficient funds"}, status_code=409)`, with a `get_db` that commits after `yield` and rolls back on exceptions | The client got 409 and the debit was saved (1 row). No exception reached the dependency, so it committed. | `raise HTTPException(409, ...)`. The dependency rolled back and saved 0 rows. | [Handling errors, raise an HTTPException](https://fastapi.tiangolo.com/tutorial/handling-errors/#raise-an-httpexception-in-your-code) |
| async-blocking | `async def` routes that call the sync SQLAlchemy session | Requests ran one at a time. Four requests running `pg_sleep(0.5)` took 2.0 s, and the same routes as `def` took 0.5 s. | Plain `def` routes with the sync session. | [Concurrency and async, in a hurry](https://fastapi.tiangolo.com/async/#in-a-hurry) |
| threadpool-exceeds-pool | Plain `def` routes with `create_engine(url)` defaults | FastAPI runs `def` routes on 40 AnyIO threads and the pool holds 15 connections. Of 20 slow requests at once, 5 waited out `pool_timeout` (1 s here, 30 s by default) and got 500 `QueuePool limit of size 5 overflow 10 reached`. | Cap the threads at the pool size in lifespan with `to_thread.current_default_thread_limiter().total_tokens = 15`. All 20 got 200. | [AnyIO, default worker thread count](https://anyio.readthedocs.io/en/stable/threads.html#adjusting-the-default-maximum-worker-thread-count), [SQLAlchemy pool_size](https://docs.sqlalchemy.org/en/21/core/engines.html#sqlalchemy.create_engine.params.pool_size) |

## Status codes and errors

| Check | Agent writes | What happens | Do this instead | Source |
|---|---|---|---|---|
| post-200 | `@app.post("/items")` with no status code | A create returned 200. | `status_code=201` on create routes (got 201). | [Response status code](https://fastapi.tiangolo.com/tutorial/response-status-code/) |
| broad-except-500 | `try: ... except Exception: raise HTTPException(500, "internal")` around code that raises `HTTPException(404)` | The 404 came back as `500 {"detail":"internal"}`. | Put `except HTTPException: raise` before the broad except. The 404 came through. | [Handling errors, raise an HTTPException](https://fastapi.tiangolo.com/tutorial/handling-errors/#raise-an-httpexception-in-your-code) |
| return-httpexception | `return HTTPException(status_code=404, detail="nope")` | The client got `200 {"status_code":404,"detail":"nope","headers":null}`. | `raise`, not `return` (got 404). | [Handling errors, raise an HTTPException](https://fastapi.tiangolo.com/tutorial/handling-errors/#raise-an-httpexception-in-your-code) |
| optional-return-null | `-> ItemOut \| None` on a get-by-id route that returns `items.get(i)` | A missing item returned `200` with the body `null`. | Annotate `-> ItemOut` and `raise HTTPException(404)` when the row is `None` (got 404). | [Handling errors, use HTTPException](https://fastapi.tiangolo.com/tutorial/handling-errors/#use-httpexception) |
| handler-wrong-httpexception | `@app.exception_handler(HTTPException)` with `HTTPException` imported from `fastapi`, to set a custom error body | Route 404s used the custom body, but an unknown path still returned `{"detail":"Not Found"}`. | Register the handler for `starlette.exceptions.HTTPException`. The unknown path then used the custom body. | [FastAPI's HTTPException vs Starlette's](https://fastapi.tiangolo.com/tutorial/handling-errors/#fastapis-httpexception-vs-starlettes-httpexception) |
| content-type-422 | A smoke test with `curl -d '{"name":"a"}'`, or httpx `content=` with no header | Valid JSON got 422 "Input should be a valid dictionary or object to extract fields from", which reads like a schema problem. | Send `Content-Type: application/json`, or use httpx `json=` (got 200). | [Strict Content-Type checking](https://fastapi.tiangolo.com/advanced/strict-content-type/#strict-content-type-checking) |

## Routing and parameters

| Check | Agent writes | What happens | Do this instead | Source |
|---|---|---|---|---|
| route-order | `@app.get("/users/{username}")` declared before `@app.get("/users/me")` | `GET /users/me` ran the by-name route with `username="me"`. | Declare fixed paths first. `/users/me` then reached its own route. | [Path parameters, order matters](https://fastapi.tiangolo.com/tutorial/path-params/#order-matters) |
| list-query-body | `tags: list[str] \| None = None` meant as a query parameter | FastAPI read it as a body field. `?tags=a&tags=b` gave `{"tags":null}`. | `tags: Annotated[list[str] \| None, Query()] = None` (got `["a","b"]`). | [Query parameter list](https://fastapi.tiangolo.com/tutorial/query-params-str-validations/#query-parameter-list-multiple-values) |
| slash-redirect-307 | `@app.post("/items/")` while clients call `/items` | TestClient follows redirects, so the test saw 201 after a hidden 307. An httpx client with default settings got `307` to `http://t/items/`. | One slash style, `FastAPI(redirect_slashes=False)`, and tests with `follow_redirects=False`. `/items` gave 201 and `/items/` a plain 404. | [TestClient, follow_redirects=True](https://starlette.dev/testclient/#starlette.testclient.TestClient), [HTTPX redirection](https://www.python-httpx.org/quickstart/#redirection-and-history) |

## Response bodies and leaks

| Check | Agent writes | What happens | Do this instead | Source |
|---|---|---|---|---|
| no-response-model | `def get_user(...): return db.get(User, id)` with no return type | The body included `"password_hash":"$2b$12$secret"`. With no response model the encoder falls back to `vars()` on the ORM object. | Give every route `-> UserOut`, or `response_model=UserOut`, where the output model has no secrets. The hash was gone. | [Response model, add an output model](https://fastapi.tiangolo.com/tutorial/response-model/#add-an-output-model), [encoders.py `vars(obj)`](https://github.com/fastapi/fastapi/blob/0.156.8/fastapi/encoders.py#L352) |
| response-bypasses-model | `response_model=UserOut`, then `return JSONResponse(user_dict)` to add a header | The body included `password_hash`. A returned `Response` skips the model. | Return the data and set headers on an injected `response: Response`. The hash was gone and the header kept. | [Return a response directly, notes](https://fastapi.tiangolo.com/advanced/response-directly/#notes) |
| validation-echoes-input | A `Login` model, and a request with a missing field | The 422 body held `"input": {"username": "bob", "password": "hunter2"}`, so the password goes back to the client and into any log of 4xx bodies. | A `RequestValidationError` handler that drops `input` and `ctx` from each error. The password was gone. | [Use the RequestValidationError body](https://fastapi.tiangolo.com/tutorial/handling-errors/#use-the-requestvalidationerror-body) |
| decimal-wire-float | `return {"amount": Decimal("10.10")}` | Sent as a float, `{"amount":10.1}`. `Decimal("12345678901234567.89")` became `1.2345678901234568e+16`. | Return money through a model with `Decimal` fields. It went out as `{"amount":"10.10","big":"12345678901234567.89"}`. | [encoders.py `decimal_encoder`](https://github.com/fastapi/fastapi/blob/0.156.8/fastapi/encoders.py#L59), [Pydantic decimals](https://pydantic.dev/docs/validation/latest/api/pydantic/standard_library_types/#decimals) |

## Request validation

| Check | Agent writes | What happens | Do this instead | Source |
|---|---|---|---|---|
| extra-ignored | A request model with defaults | A misspelled field (`teir`) was dropped and the default `"employee"` kept, with a 200. | `model_config = ConfigDict(extra="forbid")` made it a 422 `extra_forbidden`. | [ConfigDict.extra](https://pydantic.dev/docs/validation/latest/api/pydantic/config/#pydantic.config.ConfigDict.extra) |
| blank-string | `name: str` | `""` and `"   "` both got 200. `Field(min_length=1)` alone still let `"   "` through. | `ConfigDict(str_strip_whitespace=True)` plus `Field(min_length=1)`. Both got 422. | [ConfigDict.str_min_length](https://pydantic.dev/docs/validation/latest/api/pydantic/config/#pydantic.config.ConfigDict.str_min_length) |
| optional-required | `nickname: Optional[str]`, meaning it can be left out | Leaving it out gave 422 `missing`. | `Optional[str] = None` (got 200). | [Migration guide, required and optional fields](https://pydantic.dev/docs/validation/latest/get-started/migration/#required-optional-and-nullable-fields) |
| lax-coercion | `qty: int` and `gift: bool` in a body model | `"1_000"` became `1000` and `"off"` became `False`, with no error. | `StrictInt` and `StrictBool` per field gave 422, and a clean body still got 200. `ConfigDict(strict=True)` on the whole model also rejected the valid time `"2026-10-21T10:00:00Z"`, because FastAPI validates the parsed JSON as Python data. | [Conversion table](https://pydantic.dev/docs/validation/latest/concepts/conversion_table/), [FastAPI `validate_python`](https://github.com/fastapi/fastapi/blob/0.156.8/fastapi/_compat/v2.py#L182) |
| naive-datetime-input | `at: datetime` in a request model | `"2026-01-01T10:00:00"` with no offset passed validation. The route's `e.at < datetime.now(UTC)` then raised `TypeError: can't compare offset-naive and offset-aware datetimes`. | `at: AwareDatetime`. The naive value got 422 `timezone_aware`. | [Pydantic datetimes](https://pydantic.dev/docs/validation/latest/api/pydantic/standard_library_types/#datetimes) |
| alias-drops-name | `display_name: str \| None = Field(None, alias="displayName")` | A client that sent `display_name` got 200 `{"displayName":null}`. The value was dropped with no error. | `ConfigDict(validate_by_name=True)`. The same request kept `"Bo"`. | [ConfigDict.validate_by_name](https://pydantic.dev/docs/validation/latest/api/pydantic/config/#pydantic.config.ConfigDict.validate_by_name) |

## Pydantic models in code

| Check | Agent writes | What happens | Do this instead | Source |
|---|---|---|---|---|
| patch-wipes-fields | `row.update(patch.model_dump())` in a PATCH route | `{"nickname": null}` also set `name` to `None`. | `patch.model_dump(exclude_unset=True)`, which left `name` as `"Ann"`. | [Body updates, exclude_unset](https://fastapi.tiangolo.com/tutorial/body-updates/#using-pydantics-exclude-unset-parameter) |
| field-default-once | `id: UUID = uuid4()` and `created_at: datetime = datetime.now(UTC)` on a model | Two creates got the same `id` and the same `created_at`. The default ran once, at import. | `Field(default_factory=uuid4)` and `Field(default_factory=lambda: datetime.now(UTC))`. Each create got its own. | [Fields, default values](https://pydantic.dev/docs/validation/latest/concepts/fields/#default-values) |
| model-copy-unvalidated | `stored.model_copy(update=patch.model_dump(exclude_unset=True))`, the FastAPI docs' PATCH recipe | `{"price": null}` stored `price=None` on a model with `price: float`, and the route returned 200. | `Item.model_validate(stored.model_dump() \| patch.model_dump(exclude_unset=True))`. It raised, the route returned 422, and the stored price stayed 2.5. | [Model copy](https://pydantic.dev/docs/validation/latest/concepts/models/#model-copy), [Body updates, update parameter](https://fastapi.tiangolo.com/tutorial/body-updates/#using-pydantics-update-parameter) |

## CORS, auth and cookies

| Check | Agent writes | What happens | Do this instead | Source |
|---|---|---|---|---|
| cors-wildcard-credentials | `CORSMiddleware(allow_origins=["*"], allow_credentials=True, ...)` | A request from `https://evil.example` got that origin back in `access-control-allow-origin` with `allow-credentials: true`, on preflight too. The docs say `*` can't be used with credentials. | An explicit origin list from settings. The evil origin got no header and the app origin got its own. | [Starlette CORSMiddleware](https://starlette.dev/middleware/#corsmiddleware), [cors.py line 163](https://github.com/Kludex/starlette/blob/1.9.0/starlette/middleware/cors.py#L163) |
| bearer-not-verified | `token: Annotated[str, Depends(OAuth2PasswordBearer(tokenUrl="token"))]` as the auth check | `Authorization: Bearer literally-anything` got 200. The scheme only reads the header. | A `get_current_user` dependency that verifies the token's signature and raises 401. A forged token got 401 and a signed one 200. | [Security first steps, what it does](https://fastapi.tiangolo.com/tutorial/security/first-steps/#what-it-does) |
| set-cookie-insecure | `response.set_cookie("session", token)` | The header was `session=tok; Path=/; SameSite=lax`, with no `HttpOnly` and no `Secure`. | `set_cookie(..., httponly=True, secure=True)`. Both flags were set. | [Starlette set_cookie](https://starlette.dev/responses/#set-cookie) |
| cors-500-no-header | `CORSMiddleware`, and a route that raises an unhandled exception | The 500 had no `access-control-allow-origin`, so a browser reports a CORS error instead of the 500. A 404 did carry the header, and `@app.exception_handler(Exception)` did not add it. | A middleware that turns exceptions into a JSON 500, added before `CORSMiddleware` so CORS wraps it. The 500 then had the header. | [Starlette middleware, ServerErrorMiddleware is outermost](https://starlette.dev/middleware/#using-middleware) |
| cookie-lost-on-return | `response.set_cookie(...)` on the injected `response: Response`, then `return JSONResponse(...)` | No `set-cookie` header was sent. | Set the cookie on the response you return, or return plain data. The cookie was sent. | [Response cookies, return a response directly](https://fastapi.tiangolo.com/advanced/response-cookies/#return-a-response-directly) |

## Tests and lifespan

| Check | Agent writes | What happens | Do this instead | Source |
|---|---|---|---|---|
| overrides-leak | `app.dependency_overrides[get_user] = lambda: "fake-admin"` inside one test | The next test, with no override of its own, got `fake-admin`. The overrides dict lives on the app. | A fixture that yields and then calls `app.dependency_overrides.clear()`. The next test got `real-user`. | [Testing dependencies with overrides](https://fastapi.tiangolo.com/advanced/testing-dependencies/#use-the-app-dependency-overrides-attribute) |
| lifespan-skipped-in-tests | A module-level `client = TestClient(app)`, or `httpx.ASGITransport`, against an app that sets up state in lifespan | Lifespan ran 0 times with either, so `app.state.pool` was never set. | `with TestClient(app) as client:` in a fixture. Lifespan ran once and `app.state.pool` was set. | [Testing events](https://fastapi.tiangolo.com/advanced/testing-events/), [Async tests, in detail](https://fastapi.tiangolo.com/advanced/async-tests/#in-detail) |
| override-key-mismatch | `get_settings = lru_cache(_load_settings)` in `Depends`, and a test that overrides `_load_settings` | The real `{"db": "prod"}` was served, with no error. | Key the override on the exact object passed to `Depends` (got `{"db": "test"}`). | [Testing dependencies with overrides](https://fastapi.tiangolo.com/advanced/testing-dependencies/#use-the-app-dependency-overrides-attribute) |
| on-event-ignored | `FastAPI(lifespan=lifespan)` plus `@app.on_event("startup")` | The `on_event` handler ran 0 times. The only signal was a `DeprecationWarning`. | Put all startup work inside the lifespan. It ran once. | [Lifespan events, alternative events](https://fastapi.tiangolo.com/advanced/events/#alternative-events-deprecated) |

## Background tasks and uploads

| Check | Agent writes | What happens | Do this instead | Source |
|---|---|---|---|---|
| background-fails-after-200 | `tasks.add_task(send_email)` and `return {"status": "email sent"}` | The task raised `RuntimeError` and the client still got `200 {"status":"email sent"}`. | Return 202 with a job id and have the task record its outcome. The job read `failed: SMTP down`. | [Background tasks](https://fastapi.tiangolo.com/tutorial/background-tasks/#background-tasks) |
| upload-read-twice | `await file.read()` to check the size, then `await file.read()` again to save it | The second read returned 0 bytes, so an empty file gets saved. | `await file.seek(0)` between reads. The second read got all 11 bytes. | [Request files, UploadFile](https://fastapi.tiangolo.com/tutorial/request-files/#uploadfile) |

## Settings

| Check | Agent writes | What happens | Do this instead | Source |
|---|---|---|---|---|
| dotenv-cwd-only | `SettingsConfigDict(env_file=".env")` and `database_url: str = "postgresql:///dev"` | Started one folder down, the app got the dev default with no error. pydantic-settings looks for `.env` in the current directory only. | `env_file=Path(__file__).parent / ".env"`, and no default on URLs and secrets. The value loaded, and with no value the start failed with `missing`. | [Dotenv support](https://pydantic.dev/docs/validation/latest/concepts/pydantic_settings/#dotenv-env-support) |
| shell-env-beats-dotenv | Tests that load `.env.test` while `DATABASE_URL` is exported in the shell or CI | The shell value `app_dev` won over `.env.test`, so the tests would hit the dev database. | In tests pass the URL in code with `Settings(database_url=TEST_URL)`, which beats the environment (got `app_test`). | [Dotenv support](https://pydantic.dev/docs/validation/latest/concepts/pydantic_settings/#dotenv-env-support) |
| lru-settings-stale | `@lru_cache` on `get_settings()`, then a test sets `os.environ["DATABASE_URL"]` | Requests after the first kept the old URL. | `get_settings.cache_clear()` after changing the environment. The new URL was used. | [Settings, lru_cache technical details](https://fastapi.tiangolo.com/advanced/settings/#lru-cache-technical-details) |
| url-trailing-slash | `cors_origins: list[AnyHttpUrl]` in settings, passed to `CORSMiddleware` as `str(o)` | `http://localhost:3000` became `http://localhost:3000/`, which matched no request origin, so no `access-control-allow-origin` was sent. | `str(o).rstrip("/")` for each origin. The header came back. | [Migration guide, URL types no longer inherit from str](https://pydantic.dev/docs/validation/latest/get-started/migration/#url-and-dsn-types-in-pydanticnetworks-no-longer-inherit-from-str) |
