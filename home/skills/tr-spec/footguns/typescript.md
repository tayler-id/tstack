# TypeScript footguns

A footgun is a default, or the obvious way to write something, that quietly does the wrong
thing. Each row was set off on purpose on 2026-10-21 with Node 24.16.0, TypeScript 5.9.3 with
`strict: true` and the `dom` lib, typescript-eslint 8.72.0, ESLint 10.13.0, zod 4.6.7 and
date-fns 4.4.0, and its fix was run too unless the row says "fix not run". After any upgrade,
rerun the checks. HOLDS means the row still applies. GONE means a version changed it, so fix the row.

    node ~/.claude/skills/tr-spec/footguns/checks/typescript.mjs

The script installs the TypeScript range that create-next-app uses (`^5` today). A bare
`npm install typescript` now gives 7.0.2, which typescript-eslint 8.72 does not support.

Start here. These ten bite most often: `json-any`, `fetch-ok-unchecked`, `floating-promises`, `index-undefined`, `as-cast`, `money-float`, `date-only-utc`, `or-default-zero`, `today-utc`, `json-dates-strings`.

## Types that are not checked at runtime

| Check | Agent writes | What happens | Do this instead | Source |
|---|---|---|---|---|
| json-any | `const user: User = JSON.parse(text)`, or `const user: User = await res.json()` | Both return `any`, so both compile. With `{"id":"7"}`, `user.id + 1` printed `71` for each | Parse at the boundary with a schema. `z.object({ id: z.number() }).safeParse(...)` rejected it | [Everyday types, any](https://www.typescriptlang.org/docs/handbook/2/everyday-types.html#any) |
| as-cast | `const body = (await req.json()) as CreateOrder`, or `{} as User` | Compiles with no runtime check. `({} as User).name.toUpperCase()` threw `TypeError` | Validate instead of casting. zod `safeParse({})` failed on `id` and `name` | [Everyday types, type assertions](https://www.typescriptlang.org/docs/handbook/2/everyday-types.html#type-assertions) |
| json-dates-strings | `type Order = { createdAt: Date }` for data from `res.json()` or `JSON.parse` | `createdAt` was a `string`. `createdAt > new Date("2020-01-01")` gave `false` and `createdAt.getTime()` threw `TypeError` | Convert at the boundary. `z.coerce.date()` gave a real `Date` and the comparison gave `true` | [Date.prototype.toJSON](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Date/toJSON) |
| numeric-enum-loose | `enum Role { Viewer, Editor, Admin }` | `Object.keys(Role)` returned 6 keys, `"0"`, `"1"`, `"2"` and the names, which doubles a dropdown. `setRole(Number("7"))` compiled and returned `7` | A union from an `as const` object. `Object.keys` gave the 3 names and a bad value was a type error (TS2345) | [Enums, reverse mappings](https://www.typescriptlang.org/docs/handbook/enums.html#reverse-mappings), [Type compatibility, enums](https://www.typescriptlang.org/docs/handbook/type-compatibility.html#enums) |

## What `strict` leaves out

| Check | Agent writes | What happens | Do this instead | Source |
|---|---|---|---|---|
| index-undefined | `tiers[0].toUpperCase()`, `prices["pro"].toFixed(2)`, `const [, domain] = email.split("@")` | All three compiled under `strict` and threw `TypeError` on an empty array, a missing key and an email with no `@` | `"noUncheckedIndexedAccess": true` in tsconfig. It flagged all 3 as possibly `undefined` | [noUncheckedIndexedAccess](https://www.typescriptlang.org/tsconfig/#noUncheckedIndexedAccess) |
| floating-promises | `items.forEach(async (i) => { await save(i) })`, or a bare `save(x)` | No type error. On the next line 0 of 4 saves had finished, and a rejection there goes unhandled | `for (const i of items) await save(i)`, which finished 4 of 4, or `await Promise.all(...)`. Turn on typescript-eslint `no-floating-promises` and `no-misused-promises`, which flagged both lines | [no-floating-promises](https://typescript-eslint.io/rules/no-floating-promises/), [Array.prototype.forEach](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/forEach#description) |
| exact-optional-undefined | `{ ...defaults, ...options }` where `options.retries?: number` came from `env ? Number(env) : undefined` | The merged `retries` was typed `number` and came back `undefined`, because `{ retries: undefined }` overwrote the default `3` | `"exactOptionalPropertyTypes": true` in tsconfig. It rejected passing `undefined` to the optional field (TS2379) | [exactOptionalPropertyTypes](https://www.typescriptlang.org/tsconfig/#exactOptionalPropertyTypes) |
| non-exhaustive-switch | A `switch` over a union with no `default`, then someone adds a member | `label("refunded")` compiled and returned `undefined` | `default: { const unhandled: never = status; throw ... }`. The new member then gave TS2322 | [Narrowing, exhaustiveness checking](https://www.typescriptlang.org/docs/handbook/2/narrowing.html#exhaustiveness-checking) |
| excess-property-typo | `const opts = { retries: 2, timeout: 500 }`, then `get(url, opts)` where the field is `timeoutMs` | Compiled, because only inline literals get excess property checks. The timeout stayed at the `30000` default | Write the literal inline, or add `satisfies FetchOptions`, which gave TS2561 "Did you mean to write 'timeoutMs'?" | [Object types, excess property checks](https://www.typescriptlang.org/docs/handbook/2/objects.html#excess-property-checks) |

## JSON and fetch

| Check | Agent writes | What happens | Do this instead | Source |
|---|---|---|---|---|
| fetch-ok-unchecked | `const data = await (await fetch(url)).json()` | A 500 resolved normally. The error body `{"error":"db down"}` became the data and the page showed 0 orders | ``if (!res.ok) throw new Error(`HTTP ${res.status}`)`` before reading the body. It threw `HTTP 500` | [Window.fetch, exceptions](https://developer.mozilla.org/en-US/docs/Web/API/Window/fetch#exceptions) |
| json-stringify-drops | `JSON.stringify` on a PATCH body or a value holding `undefined`, a `Set` or `NaN` | `{ nickname: undefined }` vanished, so the server never cleared the field. A `Set` became `{}` and `NaN` became `null` | Send `null` to clear a field and convert sets with `[...set]`. That gave `{"name":"Ada","nickname":null}` and `{"tags":["a"]}` | [JSON.stringify](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/JSON/stringify#description) |
| bigint-json-precision | `JSON.parse` on a 64-bit id sent as a JSON number | `9007199254740993` came back as `9007199254740992`, which is a different record | Send ids as strings. When you can't, a reviver that reads `context.source` returned `9007199254740993n` | [Number.MAX_SAFE_INTEGER](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Number/MAX_SAFE_INTEGER), [JSON.parse, the reviver parameter](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/JSON/parse#the_reviver_parameter) |

## Numbers and strings

| Check | Agent writes | What happens | Do this instead | Source |
|---|---|---|---|---|
| money-float | Money as a float `number` | `0.1 + 0.2` printed `0.30000000000000004`. `(1.005).toFixed(2)` and `(2.01 / 2).toFixed(2)` printed `"1.00"`, and `Math.round(1.005 * 100) / 100` printed `1` | Integer cents, rounded once. Half of 201 cents with `Math.round` gave 101, which `Intl.NumberFormat` showed as `$1.01` | [Number.prototype.toFixed](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Number/toFixed) |
| or-default-zero | `input.qty \|\| 1`, `input.note \|\| "none"` | A real `0` became `1` and an empty note became `"none"` | `??`, which kept `0` and `""` | [Nullish coalescing, assigning a default value](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Operators/Nullish_coalescing#assigning_a_default_value_to_a_variable) |
| number-blank | `Number(input.value)` | `Number("")`, `Number("  ")` and `Number(null)` all returned `0`, a real-looking amount | Treat `value.trim() === ""` as missing before converting. That returned `null` | [Number coercion](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Number#number_coercion) |
| sort-strings | `amounts.sort()`, `names.sort()` | `[10, 9, 1]` sorted to `[1, 10, 9]`, and `["b", "B", "a"]` to `["B", "a", "b"]` | `.sort((a, b) => a - b)` gave `[1, 9, 10]`. `.sort((a, b) => a.localeCompare(b))` gave `["a", "b", "B"]` | [Array.prototype.sort](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/sort#description) |
| parse-prefix | `parseFloat(input)` or `parseInt(input)` on user text | `parseFloat("1,234.56")` returned `1` and `parseInt("12px")` returned `12`, with no error | `Number(input)` returned `NaN` for both, so a `Number.isNaN` check rejects them | [parseFloat](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/parseFloat#description) |
| url-unencoded | `` `/search?q=${term}` `` | `"salt & pepper"` arrived as `"salt "`, and the rest became another parameter | `new URLSearchParams({ q: term })` kept `"salt & pepper"` | [URLSearchParams, percent encoding](https://developer.mozilla.org/en-US/docs/Web/API/URLSearchParams#percent_encoding) |

## Dates

| Check | Agent writes | What happens | Do this instead | Source |
|---|---|---|---|---|
| date-only-utc | `new Date("2026-10-23")` | Read as UTC midnight. In New York `getDate()` returned 22 and it displayed `10/22/2026` | Keep date-only values as strings, or parse `"2026-10-23T00:00"` as local time, which gave 23 | [Date, date time string format](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Date#date_time_string_format) |
| today-utc | `new Date().toISOString().slice(0, 10)` for today's date | At 18:30 on Oct 21 in Los Angeles it returned `2026-10-22` | `new Intl.DateTimeFormat("en-CA", { timeZone })` returned `2026-10-21` | [Date.prototype.toISOString](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Date/toISOString) |
| month-zero-based | `new Date(2026, 10, 23)` for Oct 23 | Gave `Mon Nov 23 2026`, because months count from 0 | Pass `month - 1`. `new Date(2026, 10 - 1, 23)` gave `Fri Oct 23 2026` | [Date() constructor, monthIndex](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Date/Date#monthindex) |
| setmonth-overflow | `d.setMonth(d.getMonth() + 1)` to add a month | Jan 31 became `Tue Mar 03 2026` | date-fns `addMonths`, which returned `Sat Feb 28 2026` | [Date.prototype.setMonth](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Date/setMonth#description) |
| dst-add-day | `new Date(d.getTime() + 24 * 60 * 60 * 1000)` for the next day | In New York, Nov 1 2026 midnight plus 24 hours gave Nov 1 23:00, the same date, because that day has 25 hours | `d.setDate(d.getDate() + 1)` gave Nov 2 00:00 | [Date.prototype.setDate](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Date/setDate#description) |
