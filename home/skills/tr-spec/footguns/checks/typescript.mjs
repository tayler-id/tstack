#!/usr/bin/env node
// Rerun every row in footguns/typescript.md on this machine.
// Builds a temp project with the TypeScript range that create-next-app installs, sets off each
// footgun on purpose, runs its fix, then deletes the project. HOLDS means it still happens with
// the versions installed today. GONE means a version changed it, so the row needs updating.
// Needs network for npm. Run: node checks/typescript.mjs
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "fg-ts-"));
const dir = join(root, "proj");
const statuses = [];

function run(cmd, args, { cwd = dir, env = {} } = {}) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...process.env, ...env } });
  return { code: r.status, stdout: r.stdout ?? "", out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}
function write(rel, body) {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), body);
}
async function check(name, fn) {
  let status, seen;
  try {
    const [holds, s] = await fn();
    seen = s;
    status = holds === null ? "SKIP " : holds ? "HOLDS" : "GONE ";
  } catch (e) {
    status = "ERROR";
    seen = String(e?.message ?? e).split("\n")[0].slice(0, 110);
  }
  statuses.push(status);
  console.log(`${status}  ${name.padEnd(26)} ${seen}`);
}
const version = (pkg) => JSON.parse(readFileSync(join(dir, "node_modules", pkg, "package.json"), "utf8")).version;
const node = (file, env = {}) => run(process.execPath, ["--no-warnings", file], { env }).stdout.trim();
const js = (code, env = {}) => run(process.execPath, ["--no-warnings", "-e", code], { env }).stdout.trim();

function tscErrors(project) {
  const r = run(process.execPath, ["node_modules/typescript/bin/tsc", "-p", project, "--pretty", "false"]);
  const byFile = {};
  for (const m of r.out.matchAll(/^src\/([\w.-]+)\.ts\(\d+,\d+\): error (TS\d+)/gm)) (byFile[m[1]] ??= []).push(m[2]);
  return byFile;
}

const fixtures = {
  "json-any": `type User = { id: number };
const fromParse: User = JSON.parse('{"id":"7"}');
const fromResponse: User = await new Response('{"id":"7"}').json();
console.log(fromParse.id + 1, fromResponse.id + 1);`,
  "json-any.fix": `import { z } from "zod";
const User = z.object({ id: z.number() });
console.log(User.safeParse(JSON.parse('{"id":"7"}')).success ? "accepted" : "rejected");`,
  "as-cast": `type User = { id: number; name: string };
const body = {} as User;
try { console.log(body.name.toUpperCase()); } catch (e) { console.log((e as Error).name); }`,
  "as-cast.fix": `import { z } from "zod";
const User = z.object({ id: z.number(), name: z.string() });
const result = User.safeParse({});
console.log(result.success ? "accepted" : "rejected " + result.error.issues.map((i) => i.path.join(".")).join(","));`,
  "json-dates": `type Order = { id: number; createdAt: Date };
const order: Order = JSON.parse(JSON.stringify({ id: 1, createdAt: new Date("2026-10-01T12:00:00Z") }));
let getTime = "worked";
try { order.createdAt.getTime(); } catch (e) { getTime = (e as Error).name; }
console.log(typeof order.createdAt, order.createdAt > new Date("2020-01-01"), getTime);`,
  "json-dates.fix": `import { z } from "zod";
const Order = z.object({ id: z.number(), createdAt: z.coerce.date() });
const order = Order.parse(JSON.parse(JSON.stringify({ id: 1, createdAt: new Date("2026-10-01T12:00:00Z") })));
console.log(order.createdAt instanceof Date, order.createdAt > new Date("2020-01-01"));`,
  "numeric-enum": `enum Role { Viewer, Editor, Admin }
function setRole(role: Role) { return role; }
const fromForm: number = Number("7");
console.log(JSON.stringify(Object.keys(Role)), setRole(fromForm));`,
  "numeric-enum.fix": `const Role = { Viewer: "viewer", Editor: "editor", Admin: "admin" } as const;
type Role = (typeof Role)[keyof typeof Role];
function setRole(role: Role) { return role; }
const fromForm: string = "superuser";
console.log(JSON.stringify(Object.keys(Role)), setRole(fromForm));`,
  "index-undefined": `const tiers: string[] = [];
const prices: Record<string, number> = { basic: 5 };
const [, domain] = "ada".split("@");
let threw = 0;
for (const f of [() => tiers[0].toUpperCase(), () => prices["pro"].toFixed(2), () => domain.toLowerCase()]) {
  try { f(); } catch { threw++; }
}
console.log(threw);`,
  "floating-promises": `const saved: number[] = [];
async function save(n: number) { await new Promise((resolve) => setTimeout(resolve, 20)); saved.push(n); }
[1, 2, 3].forEach(async (n) => { await save(n); });
save(4);
console.log(saved.length);`,
  "floating-promises.fix": `const saved: number[] = [];
async function save(n: number) { await new Promise((resolve) => setTimeout(resolve, 20)); saved.push(n); }
for (const n of [1, 2, 3]) await save(n);
await save(4);
console.log(saved.length);`,
  "exact-optional": `type ConnectOptions = { retries?: number };
const defaults = { retries: 3 };
function connect(options: ConnectOptions): number {
  const merged = { ...defaults, ...options };
  return merged.retries;
}
const fromEnv = process.env.FG_RETRIES ? Number(process.env.FG_RETRIES) : undefined;
console.log(String(connect({ retries: fromEnv })));`,
  "non-exhaustive": `type Status = "draft" | "paid" | "refunded";
function label(status: Status) {
  switch (status) {
    case "draft": return "Draft";
    case "paid": return "Paid";
  }
}
console.log(String(label("refunded")));`,
  "non-exhaustive.fix": `type Status = "draft" | "paid" | "refunded";
function label(status: Status): string {
  switch (status) {
    case "draft": return "Draft";
    case "paid": return "Paid";
    default: {
      const unhandled: never = status;
      throw new Error(String(unhandled));
    }
  }
}
console.log(label("draft"));`,
  "excess-property": `type FetchOptions = { retries?: number; timeoutMs?: number };
function timeoutFor(options: FetchOptions) { return options.timeoutMs ?? 30000; }
const options = { retries: 2, timeout: 500 };
console.log(timeoutFor(options));`,
  "excess-property.fix": `type FetchOptions = { retries?: number; timeoutMs?: number };
function timeoutFor(options: FetchOptions) { return options.timeoutMs ?? 30000; }
const options = { retries: 2, timeout: 500 } satisfies FetchOptions;
console.log(timeoutFor(options));`,
};

try {
  let r = run("npx", ["-y", "create-next-app@latest", "cna", "--yes", "--use-npm", "--disable-git", "--no-agent-feedback", "--skip-install"], { cwd: root });
  const cna = JSON.parse(readFileSync(join(root, "cna", "package.json"), "utf8"));
  const tsRange = cna.devDependencies.typescript;
  mkdirSync(dir);
  write("package.json", JSON.stringify({ name: "fg-ts", private: true, type: "module" }));
  r = run("npm", ["install", "--no-audit", "--no-fund", `typescript@${tsRange}`, "typescript-eslint", "eslint", "zod", "date-fns",
    `@types/node@^${process.versions.node.split(".")[0]}`]);
  if (r.code !== 0) throw new Error(`npm install failed: ${r.out.split("\n").filter((l) => /ERR/.test(l)).slice(0, 4).join(" ")}`);
  const latest = run("npm", ["view", "typescript", "version"]).stdout.trim();
  console.log(`node ${process.versions.node} | typescript ${version("typescript")} (create-next-app ${cna.dependencies.next} range ${tsRange}; npm latest ${latest}) | ` +
    `typescript-eslint ${version("typescript-eslint")} | eslint ${version("eslint")} | zod ${version("zod")} | date-fns ${version("date-fns")}`);

  for (const [name, body] of Object.entries(fixtures)) write(`src/${name}.ts`, `export {};\n${body}\n`);
  const base = { strict: true, target: "es2022", lib: ["es2022", "dom"], module: "nodenext", moduleResolution: "nodenext",
    skipLibCheck: true, types: ["node"], rootDir: "src" };
  write("tsconfig.json", JSON.stringify({ compilerOptions: { ...base, outDir: "out" }, include: ["src"] }));
  write("tsconfig.flags.json", JSON.stringify({ compilerOptions: { ...base, noEmit: true, noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true }, include: ["src/index-undefined.ts", "src/exact-optional.ts"] }));
  write("eslint.config.mjs", `import tseslint from "typescript-eslint";
export default [{
  files: ["src/**/*.ts"],
  languageOptions: { parser: tseslint.parser, parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
  plugins: { "@typescript-eslint": tseslint.plugin },
  rules: { "@typescript-eslint/no-floating-promises": "error", "@typescript-eslint/no-misused-promises": "error" },
}];
`);
  const errs = tscErrors("tsconfig.json");
  const flagErrs = tscErrors("tsconfig.flags.json");
  const clean = (name) => !errs[name];
  const has = (name, code) => (errs[name] ?? []).includes(code);
  const out = (name, env) => node(`out/${name}.js`, env);

  // ---------- types that are not checked at runtime ----------

  await check("json-any", () => {
    const bad = out("json-any"), fix = out("json-any.fix");
    return [clean("json-any") && bad === "71 71" && fix === "rejected",
      `tsc ${clean("json-any") ? "passed" : "failed"}, id + 1 printed ${bad} for JSON.parse and res.json(); zod safeParse ${fix} it`];
  });
  await check("as-cast", () => {
    const bad = out("as-cast"), fix = out("as-cast.fix");
    return [clean("as-cast") && bad === "TypeError" && fix === "rejected id,name",
      `{} as User compiled, body.name.toUpperCase() threw ${bad}; zod safeParse gave ${fix}`];
  });
  await check("json-dates-strings", () => {
    const bad = out("json-dates"), fix = out("json-dates.fix");
    return [clean("json-dates") && bad === "string false TypeError" && fix === "true true",
      `createdAt typed Date was ${bad.split(" ")[0]}, createdAt > 2020-01-01 gave ${bad.split(" ")[1]}, getTime() threw ${bad.split(" ")[2]}; z.coerce.date() gave Date=${fix.split(" ")[0]}, compare ${fix.split(" ")[1]}`];
  });
  await check("numeric-enum-loose", () => {
    const [keys, role] = out("numeric-enum").split(" ");
    const fixKeys = out("numeric-enum.fix").split(" ")[0];
    return [clean("numeric-enum") && keys === '["0","1","2","Viewer","Editor","Admin"]' && role === "7" &&
      has("numeric-enum.fix", "TS2345") && fixKeys === '["Viewer","Editor","Admin"]',
      `Object.keys(Role) gave ${keys}, setRole(7) compiled and returned ${role}; as const object gave ${fixKeys} and TS2345 for a bad value`];
  });

  // ---------- what strict leaves out ----------

  await check("index-undefined", () => {
    const threw = out("index-undefined"), flagged = (flagErrs["index-undefined"] ?? []).length;
    return [clean("index-undefined") && threw === "3" && flagged === 3,
      `strict passed, ${threw} of 3 reads (array[0], record["pro"], split destructure) threw; noUncheckedIndexedAccess flagged ${flagged}`];
  });
  await check("floating-promises", () => {
    const bad = out("floating-promises"), fix = out("floating-promises.fix");
    const lint = run(process.execPath, ["node_modules/eslint/bin/eslint.js", "--format", "json", "src/floating-promises.ts"]);
    const rules = [...new Set(JSON.parse(lint.stdout)[0].messages.map((m) => m.ruleId.replace("@typescript-eslint/", "")))].sort().join(",");
    return [clean("floating-promises") && bad === "0" && rules === "no-floating-promises,no-misused-promises" && fix === "4",
      `tsc passed, ${bad} of 4 saves done on the next line; typescript-eslint flagged ${rules}; for...of with await gave ${fix}`];
  });
  await check("exact-optional-undefined", () => {
    const bad = out("exact-optional"), codes = flagErrs["exact-optional"] ?? [];
    return [clean("exact-optional") && bad === "undefined" && codes.length === 1,
      `retries typed number came back ${bad} after the spread; exactOptionalPropertyTypes gave ${codes.join(",") || "no error"}`];
  });
  await check("non-exhaustive-switch", () => {
    const bad = out("non-exhaustive");
    return [clean("non-exhaustive") && bad === "undefined" && has("non-exhaustive.fix", "TS2322"),
      `label("refunded") compiled and returned ${bad}; const unhandled: never in default gave ${(errs["non-exhaustive.fix"] ?? ["no error"]).join(",")}`];
  });
  await check("excess-property-typo", () => {
    const bad = out("excess-property");
    return [clean("excess-property") && bad === "30000" && (has("excess-property.fix", "TS2353") || has("excess-property.fix", "TS2561")),
      `{ timeout: 500 } in a variable compiled, timeoutMs stayed ${bad}; satisfies FetchOptions gave ${(errs["excess-property.fix"] ?? ["no error"]).join(",")}`];
  });

  // ---------- JSON and fetch ----------

  await check("fetch-ok-unchecked", async () => {
    const server = createServer((req, res) => { res.writeHead(500, { "content-type": "application/json" }); res.end('{"error":"db down"}'); });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${server.address().port}/orders`;
    try {
      const data = await (await fetch(url)).json();
      const count = data.items?.length ?? 0;
      let fixed = "no error";
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } catch (e) { fixed = e.message; }
      return [count === 0 && data.error === "db down" && fixed === "HTTP 500",
        `a 500 resolved, the body ${JSON.stringify(data)} was used as data and showed ${count} orders; checking res.ok threw ${fixed}`];
    } finally { server.close(); }
  });
  await check("json-stringify-drops", () => {
    const bad = js('console.log(JSON.stringify({ name: "Ada", nickname: undefined }), JSON.stringify({ tags: new Set(["a"]), total: NaN }))');
    const fix = js('console.log(JSON.stringify({ name: "Ada", nickname: null }), JSON.stringify({ tags: [...new Set(["a"])] }))');
    return [bad === '{"name":"Ada"} {"tags":{},"total":null}' && fix === '{"name":"Ada","nickname":null} {"tags":["a"]}',
      `undefined, Set and NaN gave ${bad}; null and [...set] gave ${fix}`];
  });
  await check("bigint-json-precision", () => {
    const bad = js('console.log(JSON.parse(\'{"id":9007199254740993}\').id)');
    const fix = js('console.log(String(JSON.parse(\'{"id":9007199254740993}\', (k, v, ctx) => k === "id" ? BigInt(ctx.source) : v).id))');
    return [bad === "9007199254740992" && fix === "9007199254740993",
      `id 9007199254740993 parsed as ${bad}; a reviver reading context.source gave ${fix}`];
  });

  // ---------- numbers and strings ----------

  await check("money-float", () => {
    const bad = js("console.log(0.1 + 0.2, (1.005).toFixed(2), Math.round(1.005 * 100) / 100, (2.01 / 2).toFixed(2))");
    const fix = js('console.log(new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(Math.round(201 / 2) / 100))');
    return [bad === "0.30000000000000004 1.00 1 1.00" && fix === "$1.01",
      `0.1 + 0.2, (1.005).toFixed(2), Math.round(1.005 * 100) / 100, (2.01 / 2).toFixed(2) printed ${bad}; half of 201 cents rounded once gave ${fix}`];
  });
  await check("or-default-zero", () => {
    const bad = js('const input = { qty: 0, note: "" }; console.log(input.qty || 1, JSON.stringify(input.note || "none"))');
    const fix = js('const input = { qty: 0, note: "" }; console.log(input.qty ?? 1, JSON.stringify(input.note ?? "none"))');
    return [bad === '1 "none"' && fix === '0 ""', `qty || 1 and note || "none" gave ${bad}; ?? gave ${fix}`];
  });
  await check("number-blank", () => {
    const bad = js('console.log(Number(""), Number("  "), Number(null))');
    const fix = js('const s = "  "; console.log(s.trim() === "" ? null : Number(s))');
    return [bad === "0 0 0" && fix === "null", `Number(""), Number("  "), Number(null) printed ${bad}; checking for blank first gave ${fix}`];
  });
  await check("sort-strings", () => {
    const bad = js('console.log(JSON.stringify([10, 9, 1].sort()), JSON.stringify(["b", "B", "a"].sort()))');
    const fix = js('console.log(JSON.stringify([10, 9, 1].sort((a, b) => a - b)), JSON.stringify(["b", "B", "a"].sort((a, b) => a.localeCompare(b))))');
    return [bad === '[1,10,9] ["B","a","b"]' && fix === '[1,9,10] ["a","b","B"]', `.sort() gave ${bad}; with a compare function ${fix}`];
  });
  await check("parse-prefix", () => {
    const bad = js('console.log(parseFloat("1,234.56"), parseInt("12px"))');
    const fix = js('console.log(Number("1,234.56"), Number("12px"))');
    return [bad === "1 12" && fix === "NaN NaN", `parseFloat("1,234.56") and parseInt("12px") gave ${bad}; Number() gave ${fix}, which a NaN check rejects`];
  });
  await check("url-unencoded", () => {
    const bad = js('console.log(JSON.stringify(new URL(`http://x/search?q=${"salt & pepper"}`).searchParams.get("q")))');
    const fix = js('console.log(JSON.stringify(new URL(`http://x/search?${new URLSearchParams({ q: "salt & pepper" })}`).searchParams.get("q")))');
    return [bad === '"salt "' && fix === '"salt & pepper"', `q=\${"salt & pepper"} arrived as ${bad}; URLSearchParams kept ${fix}`];
  });

  // ---------- dates ----------

  const ny = { TZ: "America/New_York" };
  await check("date-only-utc", () => {
    const bad = js('const d = new Date("2026-10-23"); console.log(d.getDate(), d.toLocaleDateString("en-US"))', ny);
    const fix = js('console.log(new Date("2026-10-23T00:00").getDate())', ny);
    return [bad === "22 10/22/2026" && fix === "23", `new Date("2026-10-23") in New York: getDate() ${bad.split(" ")[0]}, shows ${bad.split(" ")[1]}; "2026-10-23T00:00" gave ${fix}`];
  });
  await check("today-utc", () => {
    const at = 'const d = new Date("2026-10-21T18:30:00-07:00");';
    const bad = js(`${at} console.log(d.toISOString().slice(0, 10))`, { TZ: "America/Los_Angeles" });
    const fix = js(`${at} console.log(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(d))`, { TZ: "America/Los_Angeles" });
    return [bad === "2026-10-22" && fix === "2026-10-21", `at 18:30 on Oct 21 in Los Angeles, toISOString().slice(0, 10) gave ${bad}; Intl with timeZone gave ${fix}`];
  });
  await check("month-zero-based", () => {
    const bad = js("console.log(new Date(2026, 10, 23).toDateString())", ny);
    const fix = js("console.log(new Date(2026, 10 - 1, 23).toDateString())", ny);
    return [bad === "Mon Nov 23 2026" && fix === "Fri Oct 23 2026", `new Date(2026, 10, 23) gave ${bad}; month - 1 gave ${fix}`];
  });
  await check("setmonth-overflow", () => {
    const bad = js("const d = new Date(2026, 0, 31); d.setMonth(d.getMonth() + 1); console.log(d.toDateString())", ny);
    const fix = js('const { addMonths } = require("date-fns"); console.log(addMonths(new Date(2026, 0, 31), 1).toDateString())', ny);
    return [bad === "Tue Mar 03 2026" && fix === "Sat Feb 28 2026", `Jan 31 plus setMonth(+1) gave ${bad}; date-fns addMonths gave ${fix}`];
  });
  await check("dst-add-day", () => {
    const bad = js("const d = new Date(2026, 10, 1); console.log(new Date(d.getTime() + 24 * 60 * 60 * 1000).toString().slice(0, 24))", ny);
    const fix = js("const d = new Date(2026, 10, 1); d.setDate(d.getDate() + 1); console.log(d.toString().slice(0, 24))", ny);
    return [bad === "Sun Nov 01 2026 23:00:00" && fix === "Mon Nov 02 2026 00:00:00",
      `Nov 1 midnight plus 86400000 ms in New York gave ${bad}; setDate(+1) gave ${fix}`];
  });
} catch (e) {
  statuses.push("ERROR");
  console.log(`ERROR  setup                      ${String(e?.message ?? e).split("\n")[0].slice(0, 160)}`);
} finally {
  rmSync(root, { recursive: true, force: true });
}

const held = statuses.filter((s) => s === "HOLDS").length;
console.log(`\n${held} of ${statuses.length} footguns still hold. Temp project deleted.`);
process.exit(statuses.every((s) => s === "HOLDS" || s === "SKIP ") ? 0 : 1);
