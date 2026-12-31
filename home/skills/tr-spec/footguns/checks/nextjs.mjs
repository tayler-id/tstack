#!/usr/bin/env node
// Rerun every row in footguns/nextjs.md on this machine.
// Makes a throwaway app with create-next-app in a temp folder, adds one fixture per row, runs
// `next build` once (plus one build that must fail for secret-in-client), then calls pages,
// route handlers and server actions over HTTP against `next start`. HOLDS means the footgun still
// happens with the versions installed today. GONE means a version changed it, so fix the row.
// Needs network for npm. Run: node checks/nextjs.mjs
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "fg-next-"));
const dir = join(root, "app");
const dbFile = join(root, "db.json");
const statuses = [];
let server = null;
let childEnv = { ...process.env, NEXT_TELEMETRY_DISABLED: "1" };
let nodeBin = process.execPath;

function run(cmd, args, { cwd = dir, env = {} } = {}) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...childEnv, ...env } });
  return { code: r.status, stdout: r.stdout ?? "", out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}
const next = (args, env) => run(nodeBin, ["node_modules/next/dist/bin/next", ...args], { env });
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
    seen = `${String(e?.message ?? e)}${e?.cause ? ` (${e.cause.code ?? e.cause.message})` : ""}`.split("\n")[0].slice(0, 140);
  }
  statuses.push(status);
  console.log(`${status}  ${name.padEnd(30)} ${seen}`);
}
function files(d, ext) {
  const out = [];
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) out.push(...files(p, ext));
    else if (!ext || p.endsWith(ext)) out.push(p);
  }
  return out;
}
const grep = (d, needle, ext) => files(d, ext).filter((p) => readFileSync(p, "utf8").includes(needle)).length;
const version = (pkg) => JSON.parse(readFileSync(join(dir, "node_modules", pkg, "package.json"), "utf8")).version;
const db = () => JSON.parse(readFileSync(dbFile, "utf8"));
const setDb = (fn) => writeFileSync(dbFile, JSON.stringify(fn(db())));
const resetNotes = () => setDb((d) => ({ ...d, notes: [
  { id: "a1", owner: "alice", text: "alice note" }, { id: "b1", owner: "bob", text: "bob note" }] }));
const noteIds = () => db().notes.map((n) => n.id).join(",") || "none";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Next's native SWC and lightningcss bindings fail to load under a Node binary whose code signature
// enables library validation, and Turbopack's loader workers run whichever `node` is first on PATH.
function pickNode() {
  const probe = `const fs = require("fs"); require("lightningcss");
for (const d of fs.readdirSync("node_modules/@next")) if (d.startsWith("swc-") && !d.startsWith("swc-wasm")) require("@next/" + d);`;
  const listed = spawnSync("which", ["-a", "node"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
  for (const candidate of [...new Set([process.execPath, ...listed])]) {
    if (spawnSync(candidate, ["-e", probe], { cwd: dir }).status === 0) return candidate;
  }
  return process.execPath;
}
const freePort = () => new Promise((resolve) => {
  const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

// ---------- fixtures ----------

const fixtures = {
  "lib/fg/store.ts": `import "server-only";
import { readFile, writeFile } from "node:fs/promises";

export type Note = { id: string; owner: string; text: string };
export type Db = { notes: Note[]; users: Record<string, unknown>[]; values: Record<string, string> };

export async function load(): Promise<Db> {
  return JSON.parse(await readFile(process.env.FG_DB as string, "utf8"));
}
export async function save(db: Db) {
  await writeFile(process.env.FG_DB as string, JSON.stringify(db));
}
`,
  "lib/fg/auth.ts": `import "server-only";
import { cookies } from "next/headers";

const sessions: Record<string, string> = { "tok-alice": "alice", "tok-bob": "bob" };

export async function currentUser(): Promise<string | null> {
  const token = (await cookies()).get("session")?.value;
  return token ? (sessions[token] ?? null) : null;
}
`,
  "app/fg/loading.tsx": `export default function Loading() { return <p>loading</p>; }
`,
  "proxy.ts": `import { NextResponse, type NextRequest } from "next/server";

export function proxy(request: NextRequest) {
  if (!request.cookies.has("session")) return new NextResponse("sign in first", { status: 401 });
  return NextResponse.next();
}

export const config = { matcher: ["/((?!api|_next/static|_next/image|favicon.ico).*)"] };
`,
  // action-missing-auth
  "app/fg/notes/actions.ts": `"use server";
import { currentUser } from "@/lib/fg/auth";
import { load, save } from "@/lib/fg/store";

export async function deleteNote(id: string) {
  const db = await load();
  await save({ ...db, notes: db.notes.filter((n) => n.id !== id) });
}

export async function deleteNoteChecked(id: string) {
  const user = await currentUser();
  const db = await load();
  if (!user || !db.notes.some((n) => n.id === id && n.owner === user)) return;
  await save({ ...db, notes: db.notes.filter((n) => n.id !== id) });
}
`,
  "app/fg/notes/page.tsx": `import { redirect } from "next/navigation";
import { currentUser } from "@/lib/fg/auth";
import { load } from "@/lib/fg/store";
import { deleteNote, deleteNoteChecked } from "./actions";

export default async function Page() {
  const user = await currentUser();
  if (!user) redirect("/");
  const notes = (await load()).notes.filter((n) => n.owner === user);
  return (
    <ul>
      {notes.map((n) => (
        <li key={n.id}>
          {n.text}
          <form action={deleteNote.bind(null, n.id)}><button>delete</button></form>
          <form action={deleteNoteChecked.bind(null, n.id)}><button>delete checked</button></form>
        </li>
      ))}
    </ul>
  );
}
`,
  // use-server-data-module
  "lib/fg/notes-data.ts": `"use server";
import { load } from "./store";

export async function getNotes(owner: string) {
  return (await load()).notes.filter((n) => n.owner === owner);
}

export async function getAllNotes() {
  return (await load()).notes;
}
`,
  "app/fg/mine/page.tsx": `import { currentUser } from "@/lib/fg/auth";
import { getNotes } from "@/lib/fg/notes-data";
import MineClient from "./MineClient";

export default async function Page() {
  const user = await currentUser();
  const notes = user ? await getNotes(user) : [];
  return <><p>{notes.length} notes</p><MineClient owner={user ?? ""} /></>;
}
`,
  "app/fg/mine/MineClient.tsx": `"use client";
import { useState } from "react";
import { getNotes } from "@/lib/fg/notes-data";

export default function MineClient({ owner }: { owner: string }) {
  const [count, setCount] = useState<number | null>(null);
  return <button onClick={async () => setCount((await getNotes(owner)).length)}>refresh {count}</button>;
}
`,
  "lib/fg/notes-dal.ts": `import "server-only";
import { load } from "./store";

export async function notesFor(owner: string) {
  return (await load()).notes.filter((n) => n.owner === owner);
}
`,
  "app/fg/mine-dal/actions.ts": `"use server";
import { currentUser } from "@/lib/fg/auth";
import { notesFor } from "@/lib/fg/notes-dal";

export async function myNoteCount() {
  const user = await currentUser();
  return user ? (await notesFor(user)).length : 0;
}
`,
  "app/fg/mine-dal/page.tsx": `import { currentUser } from "@/lib/fg/auth";
import { notesFor } from "@/lib/fg/notes-dal";
import CountButton from "./CountButton";

export default async function Page() {
  const user = await currentUser();
  const notes = user ? await notesFor(user) : [];
  return <><p>{notes.length} notes</p><CountButton /></>;
}
`,
  "app/fg/mine-dal/CountButton.tsx": `"use client";
import { useState } from "react";
import { myNoteCount } from "./actions";

export default function CountButton() {
  const [count, setCount] = useState<number | null>(null);
  return <button onClick={async () => setCount(await myNoteCount())}>refresh {count}</button>;
}
`,
  // layout-only-auth
  "app/fg/admin/layout.tsx": `import { currentUser } from "@/lib/fg/auth";

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  if ((await currentUser()) !== "alice") return <p>admins only</p>;
  return <section>{children}</section>;
}
`,
  "app/fg/admin/page.tsx": `import { connection } from "next/server";

export default async function AdminPage() {
  await connection();
  return <p>payroll export fg-payroll-8812</p>;
}
`,
  "app/fg/admin-checked/page.tsx": `import { currentUser } from "@/lib/fg/auth";

export default async function AdminPage() {
  if ((await currentUser()) !== "alice") return <p>admins only</p>;
  return <p>payroll export fg-payroll-8813</p>;
}
`,
  // proxy-only-auth
  "app/api/fg/notes/route.ts": `import { load } from "@/lib/fg/store";

export async function GET() {
  return Response.json((await load()).notes);
}
`,
  "app/api/fg/notes-checked/route.ts": `import { currentUser } from "@/lib/fg/auth";
import { load } from "@/lib/fg/store";

export async function GET() {
  const user = await currentUser();
  if (!user) return new Response("unauthorized", { status: 401 });
  return Response.json((await load()).notes.filter((n) => n.owner === user));
}
`,
  // route-handler-no-origin-check
  "app/api/fg/delete/route.ts": `import { currentUser } from "@/lib/fg/auth";
import { load, save } from "@/lib/fg/store";

export async function POST(request: Request) {
  const user = await currentUser();
  const { id } = await request.json();
  const db = await load();
  if (!user || !db.notes.some((n) => n.id === id && n.owner === user)) return new Response("forbidden", { status: 403 });
  await save({ ...db, notes: db.notes.filter((n) => n.id !== id) });
  return Response.json({ deleted: id });
}
`,
  "app/api/fg/delete-checked/route.ts": `import { currentUser } from "@/lib/fg/auth";
import { load, save } from "@/lib/fg/store";

export async function POST(request: Request) {
  const origin = request.headers.get("origin");
  if (!origin || new URL(origin).host !== request.headers.get("host")) return new Response("bad origin", { status: 403 });
  const user = await currentUser();
  const { id } = await request.json();
  const db = await load();
  if (!user || !db.notes.some((n) => n.id === id && n.owner === user)) return new Response("forbidden", { status: 403 });
  await save({ ...db, notes: db.notes.filter((n) => n.id !== id) });
  return Response.json({ deleted: id });
}
`,
  // action-formdata-mass-assign
  "app/fg/signup/actions.ts": `"use server";
import { z } from "zod";
import { load, save } from "@/lib/fg/store";

export async function signUp(formData: FormData) {
  const db = await load();
  await save({ ...db, users: [...db.users, Object.fromEntries(formData)] });
}

const SignUp = z.object({ name: z.string().min(1) });

export async function signUpChecked(formData: FormData) {
  const user = SignUp.parse(Object.fromEntries(formData));
  const db = await load();
  await save({ ...db, users: [...db.users, user] });
}
`,
  "app/fg/signup/page.tsx": `import { signUp, signUpChecked } from "./actions";

export default function Page() {
  return (
    <>
      <form action={signUp}><input name="name" /><button>sign up</button></form>
      <form action={signUpChecked}><input name="name" /><button>sign up checked</button></form>
    </>
  );
}
`,
  // rsc-props-leak
  "lib/fg/users.ts": `import "server-only";

export function getUserRow() {
  return { id: "u1", name: "Ada", email: "ada@example.com", passwordHash: "argon2id$fg-hash-5531" };
}
`,
  "app/fg/profile/Profile.tsx": `"use client";

export default function Profile({ user }: { user: { name: string } }) {
  return <p>{user.name}</p>;
}
`,
  "app/fg/profile/page.tsx": `import { getUserRow } from "@/lib/fg/users";
import Profile from "./Profile";

export default function Page() {
  const user = getUserRow();
  return <Profile user={user} />;
}
`,
  "app/fg/profile-dto/page.tsx": `import { getUserRow } from "@/lib/fg/users";
import Profile from "../profile/Profile";

export default function Page() {
  const user = getUserRow();
  return <Profile user={{ name: user.name }} />;
}
`,
  // secret-in-client
  "lib/fg/pricing.ts": `export const PRICING_KEY = "sk_fg_literal_4410";
export const pricingKeyFromEnv = () => process.env.FG_PRICING_KEY;
`,
  "app/fg/price/Quote.tsx": `"use client";
import { PRICING_KEY, pricingKeyFromEnv } from "@/lib/fg/pricing";

export default function Quote() {
  return <button onClick={() => fetch("/api/quote", { headers: { "x-key": PRICING_KEY, "x-env-key": String(pricingKeyFromEnv()) } })}>quote</button>;
}
`,
  "app/fg/price/page.tsx": `import Quote from "./Quote";

export default function Page() {
  return <Quote />;
}
`,
  // public-env-inlined
  "app/fg/env/Show.tsx": `"use client";

export default function Show({ apiUrl }: { apiUrl?: string }) {
  const url = apiUrl ?? process.env.NEXT_PUBLIC_FG_API_URL;
  return <button onClick={() => fetch(\`\${url}/ping\`)}>api={url}</button>;
}
`,
  "app/fg/env/page.tsx": `import Show from "./Show";

export default function Page() {
  return <Show />;
}
`,
  "app/fg/env-live/page.tsx": `import { connection } from "next/server";
import Show from "../env/Show";

export default async function Page() {
  await connection();
  return <Show apiUrl={process.env.FG_API_URL} />;
}
`,
  // module-state-shared
  "lib/fg/request-user.ts": `import { cache } from "react";

let current = "";
export function setCurrentUser(user: string) { current = user; }
export function getCurrentUser() { return current; }

export const requestUser = cache(() => ({ name: "" }));
`,
  "app/fg/whoami/page.tsx": `import { currentUser } from "@/lib/fg/auth";
import { getCurrentUser, setCurrentUser } from "@/lib/fg/request-user";

async function Greeting() {
  await new Promise((resolve) => setTimeout(resolve, 400));
  return <p>signed in as {getCurrentUser()}</p>;
}

export default async function Page() {
  setCurrentUser((await currentUser()) ?? "nobody");
  return <Greeting />;
}
`,
  "app/fg/whoami-fixed/page.tsx": `import { currentUser } from "@/lib/fg/auth";
import { requestUser } from "@/lib/fg/request-user";

async function Greeting() {
  await new Promise((resolve) => setTimeout(resolve, 400));
  return <p>signed in as {requestUser().name}</p>;
}

export default async function Page() {
  requestUser().name = (await currentUser()) ?? "nobody";
  return <Greeting />;
}
`,
  // caching rows
  "lib/fg/values.ts": `import "server-only";
import { cacheTag } from "next/cache";
import { load } from "./store";

export async function getPlain() {
  "use cache";
  return (await load()).values.plain;
}

export async function getTagged() {
  "use cache";
  cacheTag("fg-tagged");
  return (await load()).values.tagged;
}

export async function getSwr() {
  "use cache";
  cacheTag("fg-swr");
  return (await load()).values.swr;
}

export async function getScoped() {
  "use cache";
  return (await load()).values.scoped;
}

export async function getScopedTagged() {
  "use cache";
  cacheTag("fg-scoped");
  return (await load()).values.scopedTagged;
}
`,
  "app/fg/cache/actions.ts": `"use server";
import { revalidatePath, revalidateTag, updateTag } from "next/cache";
import { load, save } from "@/lib/fg/store";

async function put(key: string, value: string) {
  const db = await load();
  await save({ ...db, values: { ...db.values, [key]: value } });
}

export async function savePlain(value: string) {
  await put("plain", value);
}

export async function saveTagged(value: string) {
  await put("tagged", value);
  updateTag("fg-tagged");
}

export async function saveSwr(value: string) {
  await put("swr", value);
  revalidateTag("fg-swr", "max");
}

export async function saveScoped(value: string) {
  await put("scoped", value);
  revalidatePath("/fg/scope/a");
}

export async function saveScopedTagged(value: string) {
  await put("scopedTagged", value);
  updateTag("fg-scoped");
}
`,
  "app/fg/cache/plain/page.tsx": `import { getPlain } from "@/lib/fg/values";
import { savePlain } from "../actions";

export default async function Page() {
  return <form action={savePlain.bind(null, "x")}><p>value={await getPlain()}</p></form>;
}
`,
  "app/fg/cache/tagged/page.tsx": `import { getTagged } from "@/lib/fg/values";
import { saveTagged } from "../actions";

export default async function Page() {
  return <form action={saveTagged.bind(null, "x")}><p>value={await getTagged()}</p></form>;
}
`,
  "app/fg/cache/swr/page.tsx": `import { getSwr } from "@/lib/fg/values";
import { saveSwr } from "../actions";

export default async function Page() {
  return <form action={saveSwr.bind(null, "x")}><p>value={await getSwr()}</p></form>;
}
`,
  "app/fg/baked/page.tsx": `import { readFileSync } from "node:fs";

export default function Page() {
  const row = JSON.parse(readFileSync(process.env.FG_DB as string, "utf8")).values.baked;
  return <p>row={row} flag={process.env.FG_FLAG}</p>;
}
`,
  "app/fg/baked-live/page.tsx": `import { readFileSync } from "node:fs";
import { connection } from "next/server";

export default async function Page() {
  await connection();
  const row = JSON.parse(readFileSync(process.env.FG_DB as string, "utf8")).values.baked;
  return <p>row={row} flag={process.env.FG_FLAG}</p>;
}
`,
  "app/api/fg/flag/route.ts": `export async function GET() {
  return Response.json({ flag: process.env.FG_FLAG });
}
`,
  "app/api/fg/flag-live/route.ts": `import { connection } from "next/server";

export async function GET() {
  await connection();
  return Response.json({ flag: process.env.FG_FLAG });
}
`,
  // redirect-in-try
  "app/fg/go/actions.ts": `"use server";
import { redirect, unstable_rethrow } from "next/navigation";

export async function finish() {
  try {
    redirect("/fg/done");
  } catch {
    return "could not finish";
  }
}

export async function finishFixed() {
  try {
    redirect("/fg/done");
  } catch (error) {
    unstable_rethrow(error);
    return "could not finish";
  }
}
`,
  "app/fg/go/page.tsx": `import { finish, finishFixed } from "./actions";

export default function Page() {
  return <><form action={async () => { "use server"; await finish(); }}><button>finish</button></form>
    <form action={async () => { "use server"; await finishFixed(); }}><button>finish fixed</button></form></>;
}
`,
  "app/fg/done/page.tsx": `export default function Done() { return <p>done</p>; }
`,
  "app/fg/find/page.tsx": `import { notFound } from "next/navigation";

export default function Page() {
  try {
    notFound();
  } catch {
    return <p>lookup failed</p>;
  }
}
`,
  "app/fg/find-fixed/page.tsx": `import { notFound, unstable_rethrow } from "next/navigation";

export default function Page() {
  try {
    notFound();
  } catch (error) {
    unstable_rethrow(error);
    return <p>lookup failed</p>;
  }
}
`,
  "app/fg/forbid/page.tsx": `import { forbidden } from "next/navigation";

export default function Page() {
  try {
    forbidden();
  } catch {
    return <p>access check failed</p>;
  }
}
`,
  "app/fg/forbid-fixed/page.tsx": `import { forbidden, unstable_rethrow } from "next/navigation";

export default function Page() {
  try {
    forbidden();
  } catch (error) {
    unstable_rethrow(error);
    return <p>access check failed</p>;
  }
}
`,
  // error-message-redacted
  "app/fg/boom/page.tsx": `import { connection } from "next/server";

export default async function Page() {
  await connection();
  throw new Error("Email fg-taken@example.com is already registered");
}
`,
  "app/fg/boom/error.tsx": `"use client";

export default function ErrorPage({ error }: { error: Error }) {
  return <p>error: {error.message}</p>;
}
`,
  "app/fg/boom-fixed/page.tsx": `import { connection } from "next/server";

async function register(): Promise<{ ok: true } | { ok: false; error: string }> {
  return { ok: false, error: "Email fg-taken@example.com is already registered" };
}

export default async function Page() {
  await connection();
  const result = await register();
  if (!result.ok) return <p>error: {result.error}</p>;
  return <p>registered</p>;
}
`,
  // lint-not-in-build
  "app/fg/lint/Poll.tsx": `"use client";
import { useEffect, useState } from "react";

export default function Poll({ userId }: { userId: string }) {
  const [name, setName] = useState("");
  useEffect(() => {
    fetch(\`/api/users/\${userId}\`).then((r) => r.text()).then(setName);
  }, []);
  return <p>{name}</p>;
}
`,
  "app/fg/lint/Badge.tsx": `"use client";
import { useState } from "react";

export default function Badge({ show }: { show: boolean }) {
  if (!show) return null;
  const [count] = useState(0);
  return <p>{count}</p>;
}
`,
  "app/fg/lint/page.tsx": `import Badge from "./Badge";
import Poll from "./Poll";

export default function Page() {
  return <><Poll userId="1" /><Badge show /></>;
}
`,
  // tailwind-dynamic-class
  "app/fg/tw/page.tsx": `const tone = "lime";
const toneClass = { ok: "bg-emerald-700" };

export default function Page() {
  return <><p className={\`bg-\${tone}-700\`}>built</p><p className={toneClass.ok}>mapped</p></>;
}
`,
  // params-not-awaited
  "app/fg/post/[slug]/page.tsx": `export function generateStaticParams() {
  return [{ slug: "hello" }];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default function Page({ params }: any) {
  return <p>slug=[{params.slug}]</p>;
}
`,
  "app/fg/post-fixed/[slug]/page.tsx": `export function generateStaticParams() {
  return [{ slug: "hello" }];
}

export default async function Page({ params }: PageProps<"/fg/post-fixed/[slug]">) {
  const { slug } = await params;
  return <p>slug=[{slug}]</p>;
}
`,
  // env-dollar-expansion
  ".env": "FG_DB_PASSWORD=pa$word99\nFG_DB_PASSWORD_ESCAPED=pa\\$word99\n",
  "app/fg/pw/page.tsx": `import { connection } from "next/server";

export default async function Page() {
  await connection();
  return <p>plain=[{process.env.FG_DB_PASSWORD}] escaped=[{process.env.FG_DB_PASSWORD_ESCAPED}]</p>;
}
`,
  // ignore-build-errors
  "app/fg/typed/page.tsx": `export default function Page() {
  const total: number = "12";
  return <p>total={total + 1}</p>;
}
`,
};
for (const p of ["a", "b"]) {
  fixtures[`app/fg/scope/${p}/page.tsx`] = `import { getScoped } from "@/lib/fg/values";
import { saveScoped } from "../../cache/actions";

export default async function Page() {
  return <form action={saveScoped.bind(null, "x")}><p>value={await getScoped()}</p></form>;
}
`;
  fixtures[`app/fg/scope-tagged/${p}/page.tsx`] = `import { getScopedTagged } from "@/lib/fg/values";
import { saveScopedTagged } from "../../cache/actions";

export default async function Page() {
  return <form action={saveScopedTagged.bind(null, "x")}><p>value={await getScopedTagged()}</p></form>;
}
`;
}

try {
  // ---------- setup ----------

  let r = run("npx", ["-y", "create-next-app@latest", "app", "--yes", "--use-npm", "--disable-git", "--no-agent-feedback", "--skip-install"], { cwd: root });
  if (!existsSync(join(dir, "package.json"))) throw new Error(`create-next-app failed: ${r.out.slice(-200)}`);
  // create-next-app pins @types/node 20; match the Node that is running.
  for (const args of [[], ["server-only", "zod"], ["-D", `@types/node@^${process.versions.node.split(".")[0]}`]]) {
    r = run("npm", ["install", "--no-audit", "--no-fund", ...args]);
    if (r.code !== 0) throw new Error(`npm install ${args.join(" ")} failed: ${r.out.split("\n").filter((l) => /ERR/.test(l)).slice(0, 3).join(" ")}`);
  }
  nodeBin = pickNode();
  childEnv = { ...childEnv, PATH: `${dirname(nodeBin)}${delimiter}${process.env.PATH}` };
  const config = readFileSync(join(dir, "next.config.ts"), "utf8");
  console.log(`node ${process.versions.node} | next ${version("next")} (Turbopack) | react ${version("react")} (App Router runs bundled ` +
    `${readFileSync(join(dir, "node_modules/next/dist/compiled/react/cjs/react.production.js"), "utf8").match(/"(\d+\.\d+\.\d+-canary-[^"]+)"/)?.[1]}) | ` +
    `typescript ${version("typescript")} | eslint ${version("eslint")} | eslint-config-next ${version("eslint-config-next")} | ` +
    `tailwindcss ${version("tailwindcss")} | zod ${version("zod")} | cacheComponents ${/cacheComponents:\s*true/.test(config)}` +
    (nodeBin === process.execPath ? "" : ` | next runs on ${nodeBin}`));

  for (const [rel, body] of Object.entries(fixtures)) write(rel, body);
  write("next.config.ts", config.replace("const nextConfig: NextConfig = {", "const nextConfig: NextConfig = {\n  typescript: { ignoreBuildErrors: true },\n  experimental: { authInterrupts: true },"));
  writeFileSync(dbFile, JSON.stringify({ notes: [], users: [], values: { plain: "v1", tagged: "v1", swr: "v1", scoped: "v1", scopedTagged: "v1", baked: "build-time" } }));
  resetNotes();

  const buildEnv = { FG_DB: dbFile, FG_FLAG: "build-flag", FG_API_URL: "https://build.example",
    NEXT_PUBLIC_FG_API_URL: "https://build.example", FG_PRICING_KEY: "fg_env_secret_6620" };
  write("lib/fg/pricing.ts", `import "server-only";\n${fixtures["lib/fg/pricing.ts"]}`);
  const guarded = next(["build"], buildEnv);
  write("lib/fg/pricing.ts", fixtures["lib/fg/pricing.ts"]);
  const build = next(["build"], buildEnv);
  if (build.code !== 0) throw new Error(`next build failed: ${build.out.split("\n").filter((l) => /rror/.test(l)).slice(0, 2).join(" ")}`);
  const routeLine = (route) => build.out.split("\n").find((l) => l.trimEnd().endsWith(` ${route}`) || l.includes(` ${route} `)) ?? "";
  // Run the slow sync tools before the server starts: blocking the event loop for seconds lets the
  // server close a keep-alive socket that fetch then reuses.
  const eslint = (args) => run(nodeBin, ["node_modules/eslint/bin/eslint.js", ...args]);
  const lint = { hooks: eslint(["--format", "json", "app/fg/lint/Badge.tsx"]), deps: eslint(["app/fg/lint/Poll.tsx"]),
    strict: eslint(["--max-warnings", "0", "app/fg/lint/Poll.tsx"]) };
  const tsc = run(nodeBin, ["node_modules/typescript/bin/tsc", "--noEmit", "-p", "tsconfig.json", "--pretty", "false"]);

  setDb((d) => ({ ...d, values: { ...d.values, baked: "runtime" } }));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let serverLog = "";
  server = spawn(nodeBin, ["node_modules/next/dist/bin/next", "start", "-p", String(port), "-H", "127.0.0.1"], {
    cwd: dir, detached: true, env: { ...childEnv, FG_DB: dbFile, FG_FLAG: "runtime-flag", FG_API_URL: "https://runtime.example",
      NEXT_PUBLIC_FG_API_URL: "https://runtime.example" } });
  server.stdout.on("data", (d) => { serverLog += d; });
  server.stderr.on("data", (d) => { serverLog += d; });
  for (let i = 0; ; i++) {
    try { await fetch(`${base}/api/fg/flag-live`); break; } catch {
      if (i > 150) throw new Error(`next start did not answer: ${serverLog.slice(-200)}`);
      await sleep(200);
    }
  }

  const manifest = JSON.parse(readFileSync(join(dir, ".next/server/server-reference-manifest.json"), "utf8")).node;
  const actionId = (file, name) => {
    const hit = Object.entries(manifest).find(([, v]) => v.filename === file && v.exportedName === name);
    if (!hit) throw new Error(`no action ${name} in ${file}`);
    return hit[0];
  };
  const noSession = { cookie: "session=none" };
  const alice = { cookie: "session=tok-alice" };
  const bob = { cookie: "session=tok-bob" };
  async function action(path, file, name, args, headers = noSession) {
    const res = await fetch(base + path, { method: "POST", redirect: "manual", body: JSON.stringify(args), headers: {
      "Next-Action": actionId(file, name), "Content-Type": "text/plain;charset=UTF-8", Accept: "text/x-component", ...headers } });
    return { status: res.status, redirect: res.headers.get("x-action-redirect"), body: await res.text() };
  }
  async function get(path, headers = noSession) {
    const res = await fetch(base + path, { headers, redirect: "manual" });
    return { status: res.status, body: await res.text() };
  }
  const text = (html) => html.replace(/<!--[\s\S]*?-->/g, "").replace(/<script[\s\S]*?<\/script>/g, "")
    .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  const shown = async (path, re, headers) => text((await get(path, headers)).body).match(re)?.[0] ?? "nothing";
  const value = (path) => shown(path, /value=\S+/);
  const staticDir = join(dir, ".next/static");

  // ---------- auth and access checks ----------

  await check("action-missing-auth", async () => {
    resetNotes();
    const pageHides = !(await get("/fg/notes")).body.includes("bob note");
    await action("/fg/notes", "app/fg/notes/actions.ts", "deleteNote", ["b1"]);
    const afterBad = noteIds();
    resetNotes();
    await action("/fg/notes", "app/fg/notes/actions.ts", "deleteNoteChecked", ["b1"]);
    await action("/fg/notes", "app/fg/notes/actions.ts", "deleteNoteChecked", ["b1"], alice);
    const afterFix = noteIds();
    await action("/fg/notes", "app/fg/notes/actions.ts", "deleteNoteChecked", ["b1"], bob);
    const owner = noteIds();
    return [pageHides && afterBad === "a1" && afterFix === "a1,b1" && owner === "a1",
      `page hid notes without a session (${pageHides}), yet a no-session POST of ["b1"] left notes ${afterBad}; ` +
      `with the check inside, no-session and Alice left ${afterFix}, Bob's own POST left ${owner}`];
  });

  await check("use-server-data-module", async () => {
    resetNotes();
    const getNotesId = actionId("lib/fg/notes-data.ts", "getNotes");
    const inBrowser = grep(staticDir, getNotesId) > 0;
    const bobs = (await action("/fg/mine", "lib/fg/notes-data.ts", "getNotes", ["bob"])).body.includes("bob note");
    const all = (await action("/", "lib/fg/notes-data.ts", "getAllNotes", [])).body;
    const allCount = (all.match(/"owner":/g) ?? []).length;
    const dalExposed = Object.values(manifest).filter((v) => v.filename === "lib/fg/notes-dal.ts").length;
    const thin = (await action("/fg/mine-dal", "app/fg/mine-dal/actions.ts", "myNoteCount", [])).body.match(/^1:(\d+)$/m)?.[1];
    const thinBob = (await action("/fg/mine-dal", "app/fg/mine-dal/actions.ts", "myNoteCount", [], bob)).body.match(/^1:(\d+)$/m)?.[1];
    return [inBrowser && bobs && allCount === 2 && dalExposed === 0 && thin === "0" && thinBob === "1",
      `getNotes id in browser JS: ${inBrowser}, no-session POST ["bob"] returned Bob's note: ${bobs}; unimported getAllNotes returned ${allCount} notes; ` +
      `server-only DAL exports in action manifest: ${dalExposed}, thin action gave ${thin} without a session and ${thinBob} for Bob`];
  });

  await check("layout-only-auth", async () => {
    const bad = (await get("/fg/admin", bob)).body;
    const fixed = (await get("/fg/admin-checked", bob)).body;
    const admin = (await get("/fg/admin-checked", alice)).body;
    const ok = bad.includes("admins only") && bad.includes("fg-payroll-8812") && !fixed.includes("fg-payroll-8813") && admin.includes("fg-payroll-8813");
    return [ok, `as Bob the layout showed "admins only" and the response still carried the page's fg-payroll-8812: ${bad.includes("fg-payroll-8812")}; ` +
      `check in the page: Bob got it ${fixed.includes("fg-payroll-8813")}, Alice ${admin.includes("fg-payroll-8813")}`];
  });

  await check("proxy-only-auth", async () => {
    resetNotes();
    const page = (await get("/fg/admin", {})).status;
    const api = await get("/api/fg/notes", {});
    const leaked = (api.body.match(/"owner":/g) ?? []).length;
    const fixed = (await get("/api/fg/notes-checked", {})).status;
    const own = (await get("/api/fg/notes-checked", alice)).body.match(/"owner":/g)?.length ?? 0;
    return [page === 401 && api.status === 200 && leaked === 2 && fixed === 401 && own === 1,
      `no cookie: page got ${page}, /api route got ${api.status} with ${leaked} notes; check in the handler gave ${fixed}, Alice got ${own} note`];
  });

  await check("route-handler-no-origin-check", async () => {
    resetNotes();
    const evil = { origin: "https://evil.example", "content-type": "text/plain" };
    const routeRes = await fetch(`${base}/api/fg/delete`, { method: "POST", headers: { ...alice, ...evil }, body: '{"id":"a1"}' });
    const afterRoute = noteIds();
    const act = await action("/fg/notes", "app/fg/notes/actions.ts", "deleteNoteChecked", ["b1"], { ...bob, origin: "https://evil.example" });
    const afterAction = noteIds();
    const fixRes = await fetch(`${base}/api/fg/delete-checked`, { method: "POST", headers: { ...bob, ...evil }, body: '{"id":"b1"}' });
    const afterFix = noteIds();
    const sameRes = await fetch(`${base}/api/fg/delete-checked`, { method: "POST", headers: { ...bob, origin: base, "content-type": "text/plain" }, body: '{"id":"b1"}' });
    return [routeRes.status === 200 && afterRoute === "b1" && act.status === 500 && afterAction === "b1" &&
      fixRes.status === 403 && afterFix === "b1" && sameRes.status === 200 && noteIds() === "none",
      `cross-origin POST with Alice's cookie: route handler ${routeRes.status} and deleted a1, server action ${act.status} and kept b1; ` +
      `Origin check in the handler gave ${fixRes.status}, same-origin ${sameRes.status}`];
  });

  await check("action-formdata-mass-assign", async () => {
    setDb((d) => ({ ...d, users: [] }));
    const html = (await get("/fg/signup")).body;
    const fields = [...html.matchAll(/name="(\$ACTION_ID_[0-9a-f]+)"/g)].map((m) => m[1]);
    const stored = [];
    for (const field of fields) {
      const fd = new FormData();
      fd.append(field, "");
      fd.append("name", "eve");
      fd.append("role", "admin");
      await fetch(`${base}/fg/signup`, { method: "POST", body: fd, headers: noSession, redirect: "manual" });
      stored.push(JSON.stringify(db().users.at(-1)));
    }
    return [fields.length === 2 && stored[0] === '{"name":"eve","role":"admin"}' && stored[1] === '{"name":"eve"}',
      `a no-JS form POST with an added role=admin field stored ${stored[0]}; z.object parse stored ${stored[1]}`];
  });

  // ---------- data that leaks to the browser or between users ----------

  await check("rsc-props-leak", async () => {
    const bad = (await get("/fg/profile")).body, fixed = (await get("/fg/profile-dto")).body;
    return [bad.includes("argon2id$fg-hash-5531") && !fixed.includes("fg-hash-5531") && text(fixed).includes("Ada"),
      `component rendered only the name, the page HTML still held passwordHash: ${bad.includes("fg-hash-5531")}; passing { name } held it: ${fixed.includes("fg-hash-5531")}`];
  });

  await check("secret-in-client", async () => {
    const literal = grep(staticDir, "sk_fg_literal_4410"), envValue = grep(staticDir, "fg_env_secret_6620");
    const envRef = grep(staticDir, ".env.FG_PRICING_KEY");
    const refused = guarded.code !== 0 && guarded.out.includes("'server-only' cannot be imported from a Client Component module");
    return [literal > 0 && envValue === 0 && envRef > 0 && refused,
      `hardcoded key in browser JS: ${literal > 0}; env key value: ${envValue > 0} (left as process.env.FG_PRICING_KEY, undefined in the browser); ` +
      `import "server-only" made the build ${refused ? "fail" : "pass"}`];
  });

  await check("public-env-inlined", async () => {
    const inJs = grep(staticDir, "https://build.example") > 0, runtimeInJs = grep(staticDir, "https://runtime.example") > 0;
    const page = await shown("/fg/env", /api=\S+/), live = await shown("/fg/env-live", /api=\S+/);
    return [inJs && !runtimeInJs && page === "api=https://build.example" && live === "api=https://runtime.example",
      `built with build.example, started with runtime.example: browser JS holds build value ${inJs}, page shows ${page}; ` +
      `server read after connection() passed as a prop shows ${live}`];
  });

  await check("module-state-shared", async () => {
    const pair = (path) => Promise.all([get(path, alice), sleep(100).then(() => get(path, bob))]);
    const [a, b] = await pair("/fg/whoami");
    const [fa, fb] = await pair("/fg/whoami-fixed");
    const who = (res) => text(res.body).match(/signed in as (\w+)/)?.[1];
    return [who(a) === "bob" && who(b) === "bob" && who(fa) === "alice" && who(fb) === "bob",
      `two requests 100 ms apart: Alice's page said "signed in as ${who(a)}"; with React cache() she saw ${who(fa)} and Bob ${who(fb)}`];
  });

  // ---------- caching and prerendering ----------

  await check("use-cache-no-invalidation", async () => {
    const lifetime = routeLine("/fg/cache/plain").match(/\/fg\/cache\/plain\s+(\S+)\s+(\S+)/);
    const before = await value("/fg/cache/plain");
    await action("/fg/cache/plain", "app/fg/cache/actions.ts", "savePlain", ["v2"]);
    const after = await value("/fg/cache/plain");
    await action("/fg/cache/tagged", "app/fg/cache/actions.ts", "saveTagged", ["v2"]);
    const fixed = await value("/fg/cache/tagged");
    return [before === "value=v1" && db().values.plain === "v2" && after === "value=v1" && fixed === "value=v2" && lifetime?.[1] === "15m",
      `build listed revalidate ${lifetime?.[1]} expire ${lifetime?.[2]}; after the action saved v2 the page showed ${after}; cacheTag + updateTag showed ${fixed}`];
  });

  await check("revalidatetag-max-stale", async () => {
    const res = await action("/fg/cache/swr", "app/fg/cache/actions.ts", "saveSwr", ["v2"]);
    const first = await value("/fg/cache/swr");
    let later = first;
    for (let i = 0; i < 20 && later !== "value=v2"; i++) { await sleep(150); later = await value("/fg/cache/swr"); }
    await action("/fg/cache/tagged", "app/fg/cache/actions.ts", "saveTagged", ["v3"]);
    const fixed = await value("/fg/cache/tagged");
    return [!res.body.includes("v2") && first === "value=v1" && later === "value=v2" && fixed === "value=v3",
      `after revalidateTag(tag, "max") saved v2, the action response had no v2 and the next GET showed ${first}, a later one ${later}; updateTag showed ${fixed} on the first GET`];
  });

  await check("prerender-bakes-data", async () => {
    const bad = await shown("/fg/baked", /row=\S+ flag=\S+/), live = await shown("/fg/baked-live", /row=\S+ flag=\S+/);
    return [bad === "row=build-time flag=build-flag" && live === "row=runtime flag=runtime-flag",
      `file row and FG_FLAG changed after the build: page showed ${bad}; with await connection() first ${live}`];
  });

  await check("get-handler-prerendered", async () => {
    const kind = routeLine("/api/fg/flag").match(/[○◐ƒ]/)?.[0];
    const bad = (await get("/api/fg/flag")).body, live = (await get("/api/fg/flag-live")).body;
    return [kind === "○" && bad === '{"flag":"build-flag"}' && live === '{"flag":"runtime-flag"}',
      `build marked GET /api/fg/flag ${kind} (static) and it returned ${bad} at runtime; with await connection() ${live}`];
  });

  await check("revalidatepath-scope", async () => {
    await action("/fg/scope/a", "app/fg/cache/actions.ts", "saveScoped", ["v2"]);
    const a = await value("/fg/scope/a");
    await sleep(300);
    const b = await value("/fg/scope/b");
    await action("/fg/scope-tagged/a", "app/fg/cache/actions.ts", "saveScopedTagged", ["v2"]);
    const ta = await value("/fg/scope-tagged/a"), tb = await value("/fg/scope-tagged/b");
    return [a === "value=v2" && b === "value=v1" && ta === "value=v2" && tb === "value=v2",
      `revalidatePath("/fg/scope/a"): a showed ${a}, b (same data) ${b}; cacheTag + updateTag: a ${ta}, b ${tb}`];
  });

  // ---------- errors, config and build ----------

  await check("redirect-in-try", async () => {
    const bad = await action("/fg/go", "app/fg/go/actions.ts", "finish", []);
    const fixed = await action("/fg/go", "app/fg/go/actions.ts", "finishFixed", []);
    const find = await get("/fg/find"), findFixed = await get("/fg/find-fixed");
    const forbid = await get("/fg/forbid"), forbidFixed = await get("/fg/forbid-fixed");
    return [bad.redirect === null && bad.body.includes("could not finish") && fixed.redirect?.startsWith("/fg/done") &&
      find.status === 200 && text(find.body).includes("lookup failed") && findFixed.status === 404 &&
      forbid.status === 200 && text(forbid.body).includes("access check failed") && forbidFixed.status === 403,
      `in try: redirect() never redirected, notFound() answered HTTP ${find.status}, forbidden() HTTP ${forbid.status}; ` +
      `unstable_rethrow gave x-action-redirect ${fixed.redirect}, HTTP ${findFixed.status} and ${forbidFixed.status}`];
  });

  await check("error-message-redacted", async () => {
    const bad = await get("/fg/boom"), fixed = await shown("/fg/boom-fixed", /error: [^<]*registered/);
    const digest = bad.body.match(/E\{\\?"digest\\?":\\?"(\d+)/)?.[1];
    return [bad.status === 200 && !bad.body.includes("fg-taken@example.com") && Boolean(digest) && fixed.includes("fg-taken@example.com"),
      `thrown message in the response: ${bad.body.includes("fg-taken@example.com")}, only digest ${digest}, HTTP ${bad.status}; returned as a value it showed`];
  });

  await check("lint-not-in-build", async () => {
    const { hooks, deps, strict } = lint;
    const hookRule = JSON.parse(hooks.stdout)[0].messages.map((m) => m.ruleId).join(",");
    return [build.code === 0 && hooks.code === 1 && hookRule === "react-hooks/rules-of-hooks" && deps.code === 0 &&
      deps.out.includes("react-hooks/exhaustive-deps") && strict.code === 1,
      `next build exited ${build.code} with a ${hookRule} error in the app; eslint exited ${deps.code} on a missing effect dep (warning); --max-warnings 0 exited ${strict.code}`];
  });

  await check("tailwind-dynamic-class", async () => {
    const dynamic = grep(staticDir, "bg-lime-700", ".css"), literal = grep(staticDir, "bg-emerald-700", ".css");
    return [dynamic === 0 && literal > 0, `CSS files with .bg-lime-700 from \`bg-\${tone}-700\`: ${dynamic}; with the full class "bg-emerald-700" in source: ${literal}`];
  });

  await check("params-not-awaited", async () => {
    const bad = await shown("/fg/post/hello", /slug=\[[^\]]*\]/), fixed = await shown("/fg/post-fixed/hello", /slug=\[[^\]]*\]/);
    return [bad === "slug=[]" && fixed === "slug=[hello]", `/fg/post/hello with params.slug rendered ${bad}; await params rendered ${fixed}`];
  });

  await check("env-dollar-expansion", async () => {
    const seen = await shown("/fg/pw", /plain=\S+ escaped=\S+/);
    return [seen === "plain=[pa] escaped=[pa$word99]", `.env pa$word99 and pa\\$word99 arrived as ${seen}`];
  });

  await check("ignore-build-errors", async () => {
    const page = await shown("/fg/typed", /total=\S+/);
    const caught = /app\/fg\/typed\/page\.tsx\(\d+,\d+\): error TS2322/.test(tsc.out);
    return [build.code === 0 && page === "total=121" && tsc.code !== 0 && caught,
      `next build passed with const total: number = "12" and the page rendered ${page}; tsc --noEmit exited ${tsc.code} with TS2322 there`];
  });
} catch (e) {
  statuses.push("ERROR");
  console.log(`ERROR  setup                          ${String(e?.message ?? e).split("\n")[0].slice(0, 200)}`);
} finally {
  if (server && server.exitCode === null) {
    try { process.kill(-server.pid, "SIGTERM"); } catch { /* already gone */ }
    await new Promise((resolve) => { server.once("exit", resolve); setTimeout(resolve, 3000); });
    try { process.kill(-server.pid, "SIGKILL"); } catch { /* already gone */ }
  }
  rmSync(root, { recursive: true, force: true });
}

const held = statuses.filter((s) => s === "HOLDS").length;
console.log(`\n${held} of ${statuses.length} footguns still hold. Server stopped, temp app deleted.`);
process.exit(statuses.every((s) => s === "HOLDS" || s === "SKIP ") ? 0 : 1);
