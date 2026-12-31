#!/usr/bin/env node
// Rerun every row in footguns/react.md on this machine.
// Builds a throwaway project in a temp folder. Each row gets a bug file, a fix file and a Vitest
// test that sets off the bug and runs the fix. ESLint with eslint-plugin-react-hooks (recommended
// preset) lints every bug and fix file, so each row also records what the linter reports.
// HOLDS means the footgun still happens and the fix still works with today's versions.
// GONE means a version changed it, so the row needs updating. Needs network for npm.
// Run: node ~/.claude/skills/tr-spec/footguns/checks/react.mjs [--keep]
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "fg-react-"));
const keep = process.argv.includes("--keep");
const statuses = [];

function run(cmd, args, env = {}) {
  const r = spawnSync(cmd, args, { cwd: dir, encoding: "utf8", env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status, stdout: r.stdout ?? "", out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}
function write(rel, body) {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), body);
}
function check(name, fn) {
  let status, seen;
  try {
    const [holds, s] = fn();
    seen = s;
    status = holds === null ? "SKIP " : holds ? "HOLDS" : "GONE ";
  } catch (e) {
    status = "ERROR";
    seen = String(e.message).split("\n")[0].slice(0, 140);
  }
  statuses.push(status);
  console.log(`${status}  ${name.padEnd(32)} ${seen}`);
}
function version(pkg) {
  return JSON.parse(readFileSync(join(dir, "node_modules", pkg, "package.json"), "utf8")).version;
}

// Each row: lint = rule ids the recommended react-hooks preset reports on the bug file.
// The fix file must lint clean. Row code avoids backticks and template placeholders.
const rows = [
  // ---------- effects ----------
  {
    name: "effect-fetch-race",
    lint: [],
    bug: `
export function Profile({ id, fetchUser }) {
  const [user, setUser] = useState("loading");
  useEffect(() => {
    fetchUser(id).then(setUser);
  }, [id, fetchUser]);
  return <p>{user}</p>;
}`,
    fix: `
export function Profile({ id, fetchUser }) {
  const [user, setUser] = useState("loading");
  useEffect(() => {
    let ignore = false;
    fetchUser(id).then((u) => {
      if (!ignore) setUser(u);
    });
    return () => {
      ignore = true;
    };
  }, [id, fetchUser]);
  return <p>{user}</p>;
}`,
    test: `
async function run(Profile) {
  const pending = { 1: deferred(), 2: deferred() };
  const fetchUser = (id) => pending[id].promise;
  const { container, rerender } = render(<Profile id={1} fetchUser={fetchUser} />);
  rerender(<Profile id={2} fetchUser={fetchUser} />);
  await act(async () => pending[2].resolve("user 2"));
  await act(async () => pending[1].resolve("user 1"));
  const text = container.textContent;
  cleanup();
  return text;
}
test("effect-fetch-race", async () => {
  const bad = await run(bug.Profile);
  const good = await run(fix.Profile);
  note("id went 1 to 2 and the reply for 1 landed last: screen showed " + q(bad) + " for id 2; with an ignore flag set in cleanup it showed " + q(good));
  expect(bad).toBe("user 1");
  expect(good).toBe("user 2");
});`,
  },
  {
    name: "effect-missing-deps",
    lint: ["react-hooks/exhaustive-deps"],
    bug: `
export function Profile({ id, fetchUser }) {
  const [user, setUser] = useState("loading");
  useEffect(() => {
    fetchUser(id).then(setUser);
  }, []);
  return <p>{user}</p>;
}`,
    fix: `
export function Profile({ id, fetchUser }) {
  const [user, setUser] = useState("loading");
  useEffect(() => {
    let ignore = false;
    fetchUser(id).then((u) => {
      if (!ignore) setUser(u);
    });
    return () => {
      ignore = true;
    };
  }, [id, fetchUser]);
  return <p>{user}</p>;
}`,
    test: `
async function run(Profile) {
  const fetchUser = vi.fn(async (id) => "user " + id);
  const { container, rerender } = render(<Profile id={1} fetchUser={fetchUser} />);
  await act(async () => {});
  rerender(<Profile id={2} fetchUser={fetchUser} />);
  await act(async () => {});
  const out = [container.textContent, fetchUser.mock.calls.length];
  cleanup();
  return out;
}
test("effect-missing-deps", async () => {
  const bad = await run(bug.Profile);
  const good = await run(fix.Profile);
  note("with [] the prop went 1 to 2 and the screen kept " + q(bad[0]) + " after " + bad[1] + " fetch; with [id, fetchUser] it showed " + q(good[0]) + " after " + good[1] + " fetches");
  expect(bad).toEqual(["user 1", 1]);
  expect(good).toEqual(["user 2", 2]);
});`,
  },
  {
    name: "effect-derived-state",
    lint: ["react-hooks/set-state-in-effect"],
    bug: `
export function FullName({ first, last }) {
  const [fullName, setFullName] = useState("");
  useEffect(() => {
    setFullName(first + " " + last);
  }, [first, last]);
  return <p>{fullName}</p>;
}`,
    fix: `
export function FullName({ first, last }) {
  const fullName = first + " " + last;
  return <p>{fullName}</p>;
}`,
    test: `
function run(FullName) {
  const r = renderLogged(<FullName first="Ada" last="Lovelace" />);
  r.commits.length = 0;
  r.rerender(<FullName first="Bo" last="Kim" />);
  const out = [...r.commits];
  cleanup();
  return out;
}
test("effect-derived-state", () => {
  const bad = run(bug.FullName);
  const good = run(fix.FullName);
  note("props changed to Bo Kim and the commits showed " + q(bad) + "; computed during render: " + q(good));
  expect(bad).toEqual(["Ada Lovelace", "Bo Kim"]);
  expect(good).toEqual(["Bo Kim"]);
});`,
  },
  {
    name: "effect-object-dep",
    lint: ["react-hooks/exhaustive-deps"],
    bug: `
export function Results({ query, search }) {
  const [rows, setRows] = useState([]);
  const options = { query, limit: 20 };
  useEffect(() => {
    search(options).then(setRows);
  }, [options, search]);
  return <p>{rows.length} results</p>;
}`,
    fix: `
export function Results({ query, search }) {
  const [rows, setRows] = useState([]);
  useEffect(() => {
    let ignore = false;
    search({ query, limit: 20 }).then((r) => {
      if (!ignore) setRows(r);
    });
    return () => {
      ignore = true;
    };
  }, [query, search]);
  return <p>{rows.length} results</p>;
}`,
    test: `
async function run(Results, ms) {
  let calls = 0;
  const search = async () => {
    calls++;
    return [{ id: 1 }];
  };
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const took = await freeRun(<Results query="shoes" search={search} />, ms, () => calls >= 200);
  const logged = errors.mock.calls.length;
  errors.mockRestore();
  return [calls, logged, took];
}
test("effect-object-dep", async () => {
  const bad = await run(bug.Results, 3000);
  const good = await run(fix.Results, 100);
  note("search() ran " + bad[0] + " times in " + bad[2] + " ms, still going when the test unmounted it, with " + bad[1] + " console errors; with [query, search] and the object built inside the effect it ran " + good[0] + " time in " + good[2] + " ms");
  expect(bad[0]).toBeGreaterThanOrEqual(200);
  expect(bad[1]).toBe(0);
  expect(good[0]).toBe(1);
});`,
  },
  {
    name: "effect-missing-cleanup",
    lint: [],
    bug: `
export function LivePrice({ poll }) {
  useEffect(() => {
    setInterval(poll, 1000);
    window.addEventListener("online", poll);
  }, [poll]);
  return <p>Live</p>;
}`,
    fix: `
export function LivePrice({ poll }) {
  useEffect(() => {
    const id = setInterval(poll, 1000);
    window.addEventListener("online", poll);
    return () => {
      clearInterval(id);
      window.removeEventListener("online", poll);
    };
  }, [poll]);
  return <p>Live</p>;
}`,
    test: `
function run(LivePrice) {
  vi.useFakeTimers();
  const poll = vi.fn();
  const { unmount } = render(<LivePrice poll={poll} />);
  unmount();
  vi.advanceTimersByTime(5000);
  const ticks = poll.mock.calls.length;
  window.dispatchEvent(new Event("online"));
  const listener = poll.mock.calls.length - ticks;
  vi.useRealTimers();
  return [ticks, listener];
}
test("effect-missing-cleanup", () => {
  const bad = run(bug.LivePrice);
  const good = run(fix.LivePrice);
  note("5 s after unmount the interval had called poll " + bad[0] + " times and an online event called it " + bad[1] + " more; with cleanup " + good[0] + " and " + good[1]);
  expect(bad).toEqual([5, 1]);
  expect(good).toEqual([0, 0]);
});`,
  },
  {
    name: "strict-effect-twice",
    lint: [],
    bug: `
export function Checkout({ placeOrder }) {
  useEffect(() => {
    placeOrder({ sku: "A1" });
  }, [placeOrder]);
  return <p>Thanks for your order</p>;
}`,
    fix: `
export function Checkout({ placeOrder }) {
  const [placed, setPlaced] = useState(false);
  function handleClick() {
    placeOrder({ sku: "A1" });
    setPlaced(true);
  }
  if (placed) return <p>Thanks for your order</p>;
  return <button onClick={handleClick}>Place order</button>;
}`,
    test: `
test("strict-effect-twice", () => {
  const post = vi.fn();
  render(<StrictMode><bug.Checkout placeOrder={post} /></StrictMode>);
  const strict = post.mock.calls.length;
  cleanup();
  post.mockClear();
  render(<bug.Checkout placeOrder={post} />).unmount();
  render(<bug.Checkout placeOrder={post} />);
  const remount = post.mock.calls.length;
  cleanup();
  post.mockClear();
  render(<StrictMode><fix.Checkout placeOrder={post} /></StrictMode>);
  const onMount = post.mock.calls.length;
  fireEvent.click(screen.getByText("Place order"));
  const onClick = post.mock.calls.length;
  note("POST in an effect ran " + strict + " times on one StrictMode mount, and " + remount + " times without StrictMode when the page mounted again; in the click handler " + onMount + " on mount, " + onClick + " after one click");
  expect(strict).toBe(2);
  expect(remount).toBe(2);
  expect(onMount).toBe(0);
  expect(onClick).toBe(1);
});`,
  },
  {
    name: "effect-stale-interval",
    lint: ["react-hooks/exhaustive-deps"],
    bug: `
export function Timer() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setSeconds(seconds + 1), 1000);
    return () => clearInterval(id);
  }, []);
  return <p>{seconds}</p>;
}`,
    fix: `
export function Timer() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(id);
  }, []);
  return <p>{seconds}</p>;
}`,
    test: `
function run(Timer) {
  vi.useFakeTimers();
  const { container } = render(<Timer />);
  act(() => vi.advanceTimersByTime(5000));
  const text = container.textContent;
  cleanup();
  vi.useRealTimers();
  return text;
}
test("effect-stale-interval", () => {
  const bad = run(bug.Timer);
  const good = run(fix.Timer);
  note("after 5 one-second ticks the timer showed " + q(bad) + "; with setSeconds((s) => s + 1) it showed " + q(good));
  expect(bad).toBe("1");
  expect(good).toBe("5");
});`,
  },
  {
    name: "effect-reset-on-prop",
    lint: ["react-hooks/set-state-in-effect"],
    bug: `
function Draft({ userId }) {
  const [text, setText] = useState("");
  useEffect(() => {
    setText("");
  }, [userId]);
  return <textarea aria-label="draft" value={text} onChange={(e) => setText(e.target.value)} />;
}
export function Page({ userId }) {
  return <Draft userId={userId} />;
}`,
    fix: `
function Draft() {
  const [text, setText] = useState("");
  return <textarea aria-label="draft" value={text} onChange={(e) => setText(e.target.value)} />;
}
export function Page({ userId }) {
  return <Draft key={userId} />;
}`,
    test: `
function run(Page) {
  const r = renderLogged(<Page userId="ann" />, (c) => c.querySelector("textarea").value);
  fireEvent.change(screen.getByLabelText("draft"), { target: { value: "note for Ann" } });
  r.commits.length = 0;
  r.rerender(<Page userId="bob" />);
  const out = [...r.commits];
  cleanup();
  return out;
}
test("effect-reset-on-prop", () => {
  const bad = run(bug.Page);
  const good = run(fix.Page);
  note("after switching to bob the textarea commits were " + q(bad) + "; with key={userId} " + q(good));
  expect(bad).toEqual(["note for Ann", ""]);
  expect(good).toEqual([""]);
});`,
  },
  {
    name: "effect-for-event",
    lint: [],
    bug: `
export function Product({ product, addToCart, notify }) {
  useEffect(() => {
    if (product.isInCart) notify("Added " + product.name + " to the cart");
  }, [product, notify]);
  return <button onClick={() => addToCart(product)}>Buy</button>;
}`,
    fix: `
export function Product({ product, addToCart, notify }) {
  function handleBuy() {
    addToCart(product);
    notify("Added " + product.name + " to the cart");
  }
  return <button onClick={handleBuy}>Buy</button>;
}`,
    test: `
function run(Product) {
  const notify = vi.fn();
  render(<Product product={{ name: "Lamp", isInCart: true }} addToCart={() => {}} notify={notify} />);
  const onLoad = notify.mock.calls.length;
  fireEvent.click(screen.getByText("Buy"));
  const afterClick = notify.mock.calls.length;
  cleanup();
  return [onLoad, afterClick];
}
test("effect-for-event", () => {
  const bad = run(bug.Product);
  const good = run(fix.Product);
  note("reloading a page with the lamp already in the cart showed the toast " + bad[0] + " time with no click; in the handler " + good[0] + " on load, " + good[1] + " after the click");
  expect(bad[0]).toBe(1);
  expect(good).toEqual([0, 1]);
});`,
  },
  {
    name: "effect-function-prop-dep",
    lint: [],
    bug: `
export function ChatRoom({ roomId, connect, onMessage }) {
  useEffect(() => {
    const conn = connect(roomId, onMessage);
    return () => conn.close();
  }, [roomId, connect, onMessage]);
  return null;
}`,
    fix: `
export function ChatRoom({ roomId, connect, onMessage }) {
  const onReceive = useEffectEvent((msg) => onMessage(msg));
  useEffect(() => {
    const conn = connect(roomId, (msg) => onReceive(msg));
    return () => conn.close();
  }, [roomId, connect]);
  return null;
}`,
    test: `
function run(ChatRoom) {
  let connects = 0;
  let closes = 0;
  let deliver;
  const connect = (room, handler) => {
    connects++;
    deliver = handler;
    return { close: () => { closes++; } };
  };
  function Page() {
    const [last, setLast] = useState("none");
    return <div><p>{last}</p><ChatRoom roomId="general" connect={connect} onMessage={(m) => setLast(m)} /></div>;
  }
  const { container } = render(<Page />);
  for (const m of ["hi", "lunch?", "bye"]) act(() => deliver(m));
  const out = [connects, closes, container.textContent];
  cleanup();
  return out;
}
test("effect-function-prop-dep", () => {
  const bad = run(bug.ChatRoom);
  const good = run(fix.ChatRoom);
  note("3 incoming messages with an inline onMessage prop: " + bad[0] + " connects, " + bad[1] + " closes; with useEffectEvent " + good[0] + " connect, " + good[1] + " closes, last message " + q(good[2]));
  expect(bad).toEqual([4, 3, "bye"]);
  expect(good).toEqual([1, 0, "bye"]);
});`,
  },
  {
    name: "effect-chain",
    lint: ["react-hooks/set-state-in-effect"],
    bug: `
const cities = { US: ["Boston", "Denver"], FR: ["Paris", "Lyon"] };
const zones = { Boston: "America/New_York", Denver: "America/Denver", Paris: "Europe/Paris", Lyon: "Europe/Paris" };
export function ShippingForm() {
  const [country, setCountry] = useState("US");
  const [city, setCity] = useState("Boston");
  const [zone, setZone] = useState("America/New_York");
  useEffect(() => {
    setCity(cities[country][0]);
  }, [country]);
  useEffect(() => {
    setZone(zones[city]);
  }, [city]);
  return <div><button onClick={() => setCountry("FR")}>France</button><p>{country} {city} {zone}</p></div>;
}`,
    fix: `
const cities = { US: ["Boston", "Denver"], FR: ["Paris", "Lyon"] };
const zones = { Boston: "America/New_York", Denver: "America/Denver", Paris: "Europe/Paris", Lyon: "Europe/Paris" };
export function ShippingForm() {
  const [country, setCountry] = useState("US");
  const [city, setCity] = useState("Boston");
  const zone = zones[city];
  function chooseCountry(next) {
    setCountry(next);
    setCity(cities[next][0]);
  }
  return <div><button onClick={() => chooseCountry("FR")}>France</button><p>{country} {city} {zone}</p></div>;
}`,
    test: `
function run(ShippingForm) {
  const r = renderLogged(<ShippingForm />, (c) => c.querySelector("p").textContent);
  r.commits.length = 0;
  fireEvent.click(screen.getByText("France"));
  const out = [...r.commits];
  cleanup();
  return out;
}
test("effect-chain", () => {
  const bad = run(bug.ShippingForm);
  const good = run(fix.ShippingForm);
  note("one click on France committed " + q(bad) + "; set together in the handler: " + q(good));
  expect(bad).toEqual(["FR Boston America/New_York", "FR Paris America/New_York", "FR Paris Europe/Paris"]);
  expect(good).toEqual(["FR Paris Europe/Paris"]);
});`,
  },
  {
    name: "effect-ref-guard",
    lint: [],
    bug: `
export function Chat({ connect }) {
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    connect();
  }, [connect]);
  return <p>Chat</p>;
}`,
    fix: `
export function Chat({ connect }) {
  useEffect(() => {
    const conn = connect();
    return () => conn.close();
  }, [connect]);
  return <p>Chat</p>;
}`,
    test: `
function run(Chat) {
  let open = 0;
  let connects = 0;
  const connect = () => {
    open++;
    connects++;
    return { close: () => { open--; } };
  };
  render(<StrictMode><Chat connect={connect} /></StrictMode>).unmount();
  const firstMount = connects;
  for (let i = 0; i < 2; i++) render(<StrictMode><Chat connect={connect} /></StrictMode>).unmount();
  return [firstMount, open];
}
test("effect-ref-guard", () => {
  const bad = run(bug.Chat);
  const good = run(fix.Chat);
  note("the ref guard cut StrictMode to " + bad[0] + " connect per mount, and after 3 mounts and unmounts " + bad[1] + " connections were still open; with cleanup " + good[0] + " connects per mount and " + good[1] + " open");
  expect(bad).toEqual([1, 3]);
  expect(good).toEqual([2, 0]);
});`,
  },
  {
    name: "effect-cleanup-every-change",
    lint: [],
    bug: `
export function Editor({ saveDraft, onClose }) {
  const [text, setText] = useState("");
  useEffect(() => {
    return () => saveDraft(text);
  }, [text, saveDraft]);
  return (
    <div>
      <textarea aria-label="body" value={text} onChange={(e) => setText(e.target.value)} />
      <button onClick={onClose}>Close</button>
    </div>
  );
}`,
    fix: `
export function Editor({ saveDraft, onClose }) {
  const [text, setText] = useState("");
  function handleClose() {
    saveDraft(text);
    onClose();
  }
  return (
    <div>
      <textarea aria-label="body" value={text} onChange={(e) => setText(e.target.value)} />
      <button onClick={handleClose}>Close</button>
    </div>
  );
}`,
    test: `
function run(Editor) {
  const saves = [];
  const saveDraft = (t) => saves.push(t);
  function Page() {
    const [open, setOpen] = useState(true);
    return open ? <Editor saveDraft={saveDraft} onClose={() => setOpen(false)} /> : <p>closed</p>;
  }
  render(<Page />);
  for (const t of ["H", "Hi", "Hi!"]) fireEvent.change(screen.getByLabelText("body"), { target: { value: t } });
  const whileTyping = [...saves];
  fireEvent.click(screen.getByText("Close"));
  const out = [whileTyping, [...saves]];
  cleanup();
  return out;
}
test("effect-cleanup-every-change", () => {
  const bad = run(bug.Editor);
  const good = run(fix.Editor);
  note("save-on-unmount cleanup saved " + q(bad[0]) + " while typing and " + q(bad[1]) + " in total; saving in the close handler: " + q(good[0]) + " while typing, " + q(good[1]) + " in total");
  expect(bad).toEqual([["", "H", "Hi"], ["", "H", "Hi", "Hi!"]]);
  expect(good).toEqual([[], ["Hi!"]]);
});`,
  },
  {
    name: "effect-setstate-loop",
    lint: ["react-hooks/exhaustive-deps", "react-hooks/set-state-in-effect"],
    prod: true,
    bug: `
export function OpenTasks({ tasks }) {
  const [open, setOpen] = useState([]);
  useEffect(() => {
    setOpen(tasks.filter((t) => !t.done));
  });
  return <p>{open.length} open</p>;
}`,
    fix: `
export function OpenTasks({ tasks }) {
  const open = tasks.filter((t) => !t.done);
  return <p>{open.length} open</p>;
}`,
    test: `
test("effect-setstate-loop", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const bad = countedTasks();
  const took = await freeRun(<bug.OpenTasks tasks={bad.tasks} />, 3000, () => bad.count() >= 200);
  const logged = errors.mock.calls.length;
  const good = countedTasks();
  await freeRun(<fix.OpenTasks tasks={good.tasks} />, 100);
  errors.mockRestore();
  note("dev: the effect ran " + bad.count() + " times in " + took + " ms, still going after React logged 'Maximum update depth exceeded' (" + logged + "x); computed during render the filter ran " + good.count() + " time");
  expect(bad.count()).toBeGreaterThanOrEqual(200);
  expect(logged).toBeGreaterThan(0);
  expect(good.count()).toBe(1);
});`,
    prodTest: `
test("effect-setstate-loop", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const bad = countedTasks();
  const took = await freeRun(<bug.OpenTasks tasks={bad.tasks} />, 3000, () => bad.count() >= 200);
  const logged = errors.mock.calls.length;
  errors.mockRestore();
  note("prod: " + bad.count() + " runs in " + took + " ms, " + logged + " console errors");
  expect(process.env.NODE_ENV).toBe("production");
  expect(bad.count()).toBeGreaterThanOrEqual(200);
  expect(logged).toBe(0);
});`,
  },
  {
    name: "effect-event-skips-deps",
    lint: [],
    bug: `
export function Profile({ id, fetchUser }) {
  const [user, setUser] = useState("loading");
  const load = useEffectEvent(() => {
    fetchUser(id).then(setUser);
  });
  useEffect(() => {
    load();
  }, []);
  return <p>{user}</p>;
}`,
    fix: `
export function Profile({ id, fetchUser }) {
  const [user, setUser] = useState("loading");
  useEffect(() => {
    let ignore = false;
    fetchUser(id).then((u) => {
      if (!ignore) setUser(u);
    });
    return () => {
      ignore = true;
    };
  }, [id, fetchUser]);
  return <p>{user}</p>;
}`,
    test: `
async function run(Profile) {
  const fetchUser = vi.fn(async (id) => "user " + id);
  const { container, rerender } = render(<Profile id={1} fetchUser={fetchUser} />);
  await act(async () => {});
  rerender(<Profile id={2} fetchUser={fetchUser} />);
  await act(async () => {});
  const out = [container.textContent, fetchUser.mock.calls.length];
  cleanup();
  return out;
}
test("effect-event-skips-deps", async () => {
  const bad = await run(bug.Profile);
  const good = await run(fix.Profile);
  note("fetch wrapped in useEffectEvent with []: id went 1 to 2, screen kept " + q(bad[0]) + " after " + bad[1] + " fetch; with id in the deps " + q(good[0]));
  expect(bad).toEqual(["user 1", 1]);
  expect(good).toEqual(["user 2", 2]);
});`,
  },

  // ---------- state updates ----------
  {
    name: "stale-state",
    lint: [],
    bug: `
export function Counter() {
  const [n, setN] = useState(0);
  function handleClick() {
    setN(n + 1);
    setN(n + 1);
  }
  return <button onClick={handleClick}>{n}</button>;
}`,
    fix: `
export function Counter() {
  const [n, setN] = useState(0);
  function handleClick() {
    setN((v) => v + 1);
    setN((v) => v + 1);
  }
  return <button onClick={handleClick}>{n}</button>;
}`,
    test: `
function run(Counter) {
  render(<Counter />);
  fireEvent.click(screen.getByRole("button"));
  const text = screen.getByRole("button").textContent;
  cleanup();
  return text;
}
test("stale-state", () => {
  const bad = run(bug.Counter);
  const good = run(fix.Counter);
  note("setN(n + 1) twice in one click moved 0 to " + bad + "; setN((v) => v + 1) twice moved it to " + good);
  expect(bad).toBe("1");
  expect(good).toBe("2");
});`,
  },
  {
    name: "state-read-after-set",
    lint: [],
    bug: `
export function Quantity({ save }) {
  const [qty, setQty] = useState(1);
  function handleAdd() {
    setQty(qty + 1);
    save(qty);
  }
  return <button onClick={handleAdd}>{qty}</button>;
}`,
    fix: `
export function Quantity({ save }) {
  const [qty, setQty] = useState(1);
  function handleAdd() {
    const next = qty + 1;
    setQty(next);
    save(next);
  }
  return <button onClick={handleAdd}>{qty}</button>;
}`,
    test: `
function run(Quantity) {
  const save = vi.fn();
  render(<Quantity save={save} />);
  fireEvent.click(screen.getByRole("button"));
  const out = [screen.getByRole("button").textContent, save.mock.calls[0][0]];
  cleanup();
  return out;
}
test("state-read-after-set", () => {
  const bad = run(bug.Quantity);
  const good = run(fix.Quantity);
  note("after one click the screen showed " + bad[0] + " and save() got " + bad[1] + "; computing next first sent " + good[1]);
  expect(bad).toEqual(["2", 1]);
  expect(good).toEqual(["2", 2]);
});`,
  },
  {
    name: "mutate-state",
    lint: [],
    bug: `
export function Cart() {
  const [items, setItems] = useState([]);
  function add() {
    items.push("lamp");
    setItems(items);
  }
  return <div><button onClick={add}>Add</button><p>{items.length} items</p></div>;
}`,
    fix: `
export function Cart() {
  const [items, setItems] = useState([]);
  function add() {
    setItems([...items, "lamp"]);
  }
  return <div><button onClick={add}>Add</button><p>{items.length} items</p></div>;
}`,
    test: `
function run(Cart) {
  const { container } = render(<Cart />);
  fireEvent.click(screen.getByText("Add"));
  const text = container.querySelector("p").textContent;
  cleanup();
  return text;
}
test("mutate-state", () => {
  const bad = run(bug.Cart);
  const good = run(fix.Cart);
  note("items.push then setItems(items) left " + q(bad) + " on screen; setItems([...items, x]) showed " + q(good));
  expect(bad).toBe("0 items");
  expect(good).toBe("1 items");
});`,
  },
  {
    name: "nested-mutation",
    lint: [],
    bug: `
const Row = memo(function Row({ message }) {
  return <li>{message.subject}: {message.read ? "read" : "unread"}</li>;
});
export function Inbox({ initial }) {
  const [messages, setMessages] = useState(initial);
  function markRead(id) {
    const next = [...messages];
    const m = next.find((x) => x.id === id);
    m.read = true;
    setMessages(next);
  }
  return <div><button onClick={() => markRead(1)}>Mark read</button><ul>{messages.map((m) => <Row key={m.id} message={m} />)}</ul></div>;
}`,
    fix: `
const Row = memo(function Row({ message }) {
  return <li>{message.subject}: {message.read ? "read" : "unread"}</li>;
});
export function Inbox({ initial }) {
  const [messages, setMessages] = useState(initial);
  function markRead(id) {
    setMessages(messages.map((m) => (m.id === id ? { ...m, read: true } : m)));
  }
  return <div><button onClick={() => markRead(1)}>Mark read</button><ul>{messages.map((m) => <Row key={m.id} message={m} />)}</ul></div>;
}`,
    test: `
function run(Inbox) {
  const initial = [{ id: 1, subject: "Invoice", read: false }];
  const { container } = render(<Inbox initial={initial} />);
  fireEvent.click(screen.getByText("Mark read"));
  const out = [container.querySelector("li").textContent, initial[0].read];
  cleanup();
  return out;
}
test("nested-mutation", () => {
  const bad = run(bug.Inbox);
  const good = run(fix.Inbox);
  note("copied the array, set m.read = true: memo row still showed " + q(bad[0]) + " and the caller's object now had read=" + bad[1] + "; with map and spread " + q(good[0]) + ", caller read=" + good[1]);
  expect(bad).toEqual(["Invoice: unread", true]);
  expect(good).toEqual(["Invoice: read", false]);
});`,
  },
  {
    name: "set-replaces-object",
    lint: [],
    bug: `
export function Filters({ search }) {
  const [filters, setFilters] = useState({ color: "any", size: "M" });
  return (
    <div>
      <button onClick={() => setFilters({ color: "red" })}>Red</button>
      <button onClick={() => search(filters)}>Search</button>
    </div>
  );
}`,
    fix: `
export function Filters({ search }) {
  const [filters, setFilters] = useState({ color: "any", size: "M" });
  return (
    <div>
      <button onClick={() => setFilters({ ...filters, color: "red" })}>Red</button>
      <button onClick={() => search(filters)}>Search</button>
    </div>
  );
}`,
    test: `
function run(Filters) {
  const search = vi.fn();
  render(<Filters search={search} />);
  fireEvent.click(screen.getByText("Red"));
  fireEvent.click(screen.getByText("Search"));
  const sent = search.mock.calls[0][0];
  cleanup();
  return sent;
}
test("set-replaces-object", () => {
  const bad = run(bug.Filters);
  const good = run(fix.Filters);
  note("setFilters({ color }) sent " + q(bad) + "; with ...filters it sent " + q(good));
  expect(bad).toEqual({ color: "red" });
  expect(good).toEqual({ color: "red", size: "M" });
});`,
  },
  {
    name: "sort-in-place",
    lint: [],
    bug: `
function Cheapest({ products }) {
  const sorted = products.sort((a, b) => a.price - b.price);
  return <p>Cheapest: {sorted[0].name}</p>;
}
export function Catalog({ products }) {
  return <div><Cheapest products={products} /><ol>{products.map((p) => <li key={p.name}>{p.name}</li>)}</ol></div>;
}`,
    fix: `
function Cheapest({ products }) {
  const sorted = products.toSorted((a, b) => a.price - b.price);
  return <p>Cheapest: {sorted[0].name}</p>;
}
export function Catalog({ products }) {
  return <div><Cheapest products={products} /><ol>{products.map((p) => <li key={p.name}>{p.name}</li>)}</ol></div>;
}`,
    test: `
function run(Catalog) {
  const products = [{ name: "Lamp", price: 40 }, { name: "Mug", price: 8 }, { name: "Desk", price: 120 }];
  const { container, rerender } = render(<Catalog products={products} />);
  rerender(<Catalog products={products} />);
  const out = [products.map((p) => p.name).join(","), container.querySelector("ol").textContent];
  cleanup();
  return out;
}
test("sort-in-place", () => {
  const bad = run(bug.Catalog);
  const good = run(fix.Catalog);
  note(".sort() in a child reordered the caller's array to " + bad[0] + " and the newest-first list rendered " + q(bad[1]) + "; toSorted left " + good[0]);
  expect(bad).toEqual(["Mug,Lamp,Desk", "MugLampDesk"]);
  expect(good).toEqual(["Lamp,Mug,Desk", "LampMugDesk"]);
});`,
  },
  {
    name: "function-in-state",
    lint: [],
    bug: `
export function DangerZone({ deleteAll }) {
  const [confirmAction, setConfirmAction] = useState(null);
  return (
    <div>
      <button onClick={() => setConfirmAction(deleteAll)}>Delete everything</button>
      {confirmAction && <button onClick={() => { confirmAction(); setConfirmAction(null); }}>Yes, delete</button>}
    </div>
  );
}`,
    fix: `
export function DangerZone({ deleteAll }) {
  const [confirmAction, setConfirmAction] = useState(null);
  return (
    <div>
      <button onClick={() => setConfirmAction(() => deleteAll)}>Delete everything</button>
      {confirmAction && <button onClick={() => { confirmAction(); setConfirmAction(null); }}>Yes, delete</button>}
    </div>
  );
}`,
    test: `
function run(DangerZone) {
  const deleteAll = vi.fn();
  render(<DangerZone deleteAll={deleteAll} />);
  fireEvent.click(screen.getByText("Delete everything"));
  const beforeConfirm = deleteAll.mock.calls.length;
  const confirm = screen.queryByText("Yes, delete");
  if (confirm) fireEvent.click(confirm);
  const out = [beforeConfirm, Boolean(confirm), deleteAll.mock.calls.length];
  cleanup();
  return out;
}
test("function-in-state", () => {
  const bad = run(bug.DangerZone);
  const good = run(fix.DangerZone);
  note("setConfirmAction(deleteAll) ran deleteAll " + bad[0] + " time before any confirm, and the confirm button showed: " + bad[1] + "; with () => deleteAll: " + good[0] + " before confirm, " + good[2] + " after");
  expect(bad).toEqual([1, false, 1]);
  expect(good).toEqual([0, true, 1]);
});`,
  },
  {
    name: "impure-updater",
    lint: [],
    bug: `
export function Cart({ saveCart }) {
  const [items, setItems] = useState([]);
  function add(item) {
    setItems((prev) => {
      const next = [...prev, item];
      saveCart(next);
      return next;
    });
  }
  return <button onClick={() => add("lamp")}>Add ({items.length})</button>;
}`,
    fix: `
export function Cart({ saveCart }) {
  const [items, setItems] = useState([]);
  function add(item) {
    const next = [...items, item];
    setItems(next);
    saveCart(next);
  }
  return <button onClick={() => add("lamp")}>Add ({items.length})</button>;
}`,
    test: `
function run(Cart) {
  const saveCart = vi.fn();
  render(<StrictMode><Cart saveCart={saveCart} /></StrictMode>);
  fireEvent.click(screen.getByRole("button"));
  const n = saveCart.mock.calls.length;
  cleanup();
  return n;
}
test("impure-updater", () => {
  const bad = run(bug.Cart);
  const good = run(fix.Cart);
  note("saveCart inside the updater ran " + bad + " times for one click under StrictMode; outside it ran " + good);
  expect(bad).toBe(2);
  expect(good).toBe(1);
});`,
  },
  {
    name: "side-effect-in-render",
    lint: [],
    bug: `
export function ProductPage({ id, track }) {
  track("product_view", id);
  return <h1>Product {id}</h1>;
}`,
    fix: `
export function ProductPage({ id, track }) {
  useEffect(() => {
    track("product_view", id);
  }, [id, track]);
  return <h1>Product {id}</h1>;
}`,
    test: `
function run(ProductPage) {
  const track = vi.fn();
  function Page() {
    const [n, setN] = useState(0);
    return <div><button onClick={() => setN(n + 1)}>Cart {n}</button><ProductPage id={7} track={track} /></div>;
  }
  render(<Page />);
  for (let i = 0; i < 3; i++) fireEvent.click(screen.getByRole("button"));
  const n = track.mock.calls.length;
  cleanup();
  return n;
}
test("side-effect-in-render", () => {
  const bad = run(bug.ProductPage);
  const good = run(fix.ProductPage);
  note("one product view plus 3 unrelated parent renders logged " + bad + " product_view events; in an effect keyed on id it logged " + good);
  expect(bad).toBe(4);
  expect(good).toBe(1);
});`,
  },

  // ---------- component identity, keys and rendering ----------
  {
    name: "state-from-prop",
    lint: [],
    bug: `
function EditName({ user }) {
  const [name, setName] = useState(user.name);
  return <input aria-label="name" value={name} onChange={(e) => setName(e.target.value)} />;
}
export function Page({ user }) {
  return <EditName user={user} />;
}`,
    fix: `
function EditName({ user }) {
  const [name, setName] = useState(user.name);
  return <input aria-label="name" value={name} onChange={(e) => setName(e.target.value)} />;
}
export function Page({ user }) {
  return <EditName key={user.id} user={user} />;
}`,
    test: `
function run(Page) {
  const { rerender } = render(<Page user={{ id: 1, name: "Alice" }} />);
  rerender(<Page user={{ id: 2, name: "Bob" }} />);
  const v = screen.getByLabelText("name").value;
  cleanup();
  return v;
}
test("state-from-prop", () => {
  const bad = run(bug.Page);
  const good = run(fix.Page);
  note("the user prop changed to Bob and the input still held " + q(bad) + "; with key={user.id} it held " + q(good));
  expect(bad).toBe("Alice");
  expect(good).toBe("Bob");
});`,
  },
  {
    name: "nested-component",
    lint: ["react-hooks/static-components"],
    bug: `
export function Settings() {
  const [saves, setSaves] = useState(0);
  function NameField() {
    const [name, setName] = useState("");
    return <input aria-label="name" value={name} onChange={(e) => setName(e.target.value)} />;
  }
  return <div><NameField /><button onClick={() => setSaves(saves + 1)}>Save ({saves})</button></div>;
}`,
    fix: `
function NameField() {
  const [name, setName] = useState("");
  return <input aria-label="name" value={name} onChange={(e) => setName(e.target.value)} />;
}
export function Settings() {
  const [saves, setSaves] = useState(0);
  return <div><NameField /><button onClick={() => setSaves(saves + 1)}>Save ({saves})</button></div>;
}`,
    test: `
function run(Settings) {
  render(<Settings />);
  fireEvent.change(screen.getByLabelText("name"), { target: { value: "Ada" } });
  fireEvent.click(screen.getByRole("button"));
  const v = screen.getByLabelText("name").value;
  cleanup();
  return v;
}
test("nested-component", () => {
  const bad = run(bug.Settings);
  const good = run(fix.Settings);
  note("typed Ada, clicked Save, and the field held " + q(bad) + "; declared at module level it held " + q(good));
  expect(bad).toBe("");
  expect(good).toBe("Ada");
});`,
  },
  {
    name: "zero-renders",
    lint: [],
    bug: `
export function Badge({ count }) {
  return <div>{count && <span>{count} new</span>}</div>;
}`,
    fix: `
export function Badge({ count }) {
  return <div>{count > 0 && <span>{count} new</span>}</div>;
}`,
    test: `
function run(Badge) {
  const { container } = render(<Badge count={0} />);
  const text = container.textContent;
  cleanup();
  return text;
}
test("zero-renders", () => {
  const bad = run(bug.Badge);
  const good = run(fix.Badge);
  note("{count && <span/>} with count 0 rendered " + q(bad) + "; count > 0 && rendered " + q(good));
  expect(bad).toBe("0");
  expect(good).toBe("");
});`,
  },
  {
    name: "key-index",
    lint: [],
    bug: `
export function Notes({ initial }) {
  const [rows, setRows] = useState(initial);
  return (
    <div>
      {rows.map((row, i) => <input key={i} aria-label={row.name} defaultValue={row.name + " note"} />)}
      <button onClick={() => setRows(rows.slice(1))}>Remove first</button>
    </div>
  );
}`,
    fix: `
export function Notes({ initial }) {
  const [rows, setRows] = useState(initial);
  return (
    <div>
      {rows.map((row) => <input key={row.id} aria-label={row.name} defaultValue={row.name + " note"} />)}
      <button onClick={() => setRows(rows.slice(1))}>Remove first</button>
    </div>
  );
}`,
    test: `
function run(Notes) {
  render(<Notes initial={[{ id: 1, name: "Ann" }, { id: 2, name: "Bob" }]} />);
  fireEvent.click(screen.getByText("Remove first"));
  const v = screen.getByLabelText("Bob").value;
  cleanup();
  return v;
}
test("key-index", () => {
  const bad = run(bug.Notes);
  const good = run(fix.Notes);
  note("removing Ann left Bob's input showing " + q(bad) + "; key={row.id} kept " + q(good));
  expect(bad).toBe("Ann note");
  expect(good).toBe("Bob note");
});`,
  },
  {
    name: "same-position-state",
    lint: [],
    bug: `
function Chat({ contact }) {
  const [text, setText] = useState("");
  return <textarea aria-label={"message to " + contact.name} value={text} onChange={(e) => setText(e.target.value)} />;
}
export function Messenger({ contacts }) {
  const [to, setTo] = useState(contacts[0]);
  return (
    <div>
      {contacts.map((c) => <button key={c.id} onClick={() => setTo(c)}>{c.name}</button>)}
      <Chat contact={to} />
    </div>
  );
}`,
    fix: `
function Chat({ contact }) {
  const [text, setText] = useState("");
  return <textarea aria-label={"message to " + contact.name} value={text} onChange={(e) => setText(e.target.value)} />;
}
export function Messenger({ contacts }) {
  const [to, setTo] = useState(contacts[0]);
  return (
    <div>
      {contacts.map((c) => <button key={c.id} onClick={() => setTo(c)}>{c.name}</button>)}
      <Chat key={to.id} contact={to} />
    </div>
  );
}`,
    test: `
function run(Messenger) {
  render(<Messenger contacts={[{ id: 1, name: "Ann" }, { id: 2, name: "Bob" }]} />);
  fireEvent.change(screen.getByLabelText("message to Ann"), { target: { value: "Ann, your code is 4411" } });
  fireEvent.click(screen.getByText("Bob"));
  const v = screen.getByLabelText("message to Bob").value;
  cleanup();
  return v;
}
test("same-position-state", () => {
  const bad = run(bug.Messenger);
  const good = run(fix.Messenger);
  note("after switching to Bob his message box held " + q(bad) + "; with key={to.id} it held " + q(good));
  expect(bad).toBe("Ann, your code is 4411");
  expect(good).toBe("");
});`,
  },
  {
    name: "unmount-loses-state",
    lint: [],
    bug: `
function ProfileForm() {
  const [bio, setBio] = useState("");
  return <textarea aria-label="bio" value={bio} onChange={(e) => setBio(e.target.value)} />;
}
function BillingForm() {
  return <p>Card on file</p>;
}
export function Tabs() {
  const [tab, setTab] = useState("profile");
  return (
    <div>
      <button onClick={() => setTab("profile")}>Profile</button>
      <button onClick={() => setTab("billing")}>Billing</button>
      {tab === "profile" ? <ProfileForm /> : <BillingForm />}
    </div>
  );
}`,
    fix: `
function ProfileForm() {
  const [bio, setBio] = useState("");
  return <textarea aria-label="bio" value={bio} onChange={(e) => setBio(e.target.value)} />;
}
function BillingForm() {
  return <p>Card on file</p>;
}
export function Tabs() {
  const [tab, setTab] = useState("profile");
  return (
    <div>
      <button onClick={() => setTab("profile")}>Profile</button>
      <button onClick={() => setTab("billing")}>Billing</button>
      <Activity mode={tab === "profile" ? "visible" : "hidden"}><ProfileForm /></Activity>
      <Activity mode={tab === "billing" ? "visible" : "hidden"}><BillingForm /></Activity>
    </div>
  );
}`,
    test: `
function run(Tabs) {
  render(<Tabs />);
  fireEvent.change(screen.getByLabelText("bio"), { target: { value: "Ten years in logistics" } });
  fireEvent.click(screen.getByText("Billing"));
  fireEvent.click(screen.getByText("Profile"));
  const v = screen.getByLabelText("bio").value;
  cleanup();
  return v;
}
test("unmount-loses-state", () => {
  const bad = run(bug.Tabs);
  const good = run(fix.Tabs);
  note("typed a bio, switched to Billing and back: the bio was " + q(bad) + "; inside <Activity> it was " + q(good));
  expect(bad).toBe("");
  expect(good).toBe("Ten years in logistics");
});`,
  },
  {
    name: "random-key",
    lint: [],
    bug: `
export function Rows({ rows }) {
  const [saved, setSaved] = useState(0);
  return (
    <div>
      {rows.map((row) => <input key={crypto.randomUUID()} aria-label={row.name} defaultValue="" />)}
      <button onClick={() => setSaved(saved + 1)}>Saved {saved}</button>
    </div>
  );
}`,
    fix: `
export function Rows({ rows }) {
  const [saved, setSaved] = useState(0);
  return (
    <div>
      {rows.map((row) => <input key={row.id} aria-label={row.name} defaultValue="" />)}
      <button onClick={() => setSaved(saved + 1)}>Saved {saved}</button>
    </div>
  );
}`,
    test: `
function run(Rows) {
  render(<Rows rows={[{ id: 1, name: "Ann" }]} />);
  fireEvent.change(screen.getByLabelText("Ann"), { target: { value: "half-typed" } });
  fireEvent.click(screen.getByRole("button"));
  const v = screen.getByLabelText("Ann").value;
  cleanup();
  return v;
}
test("random-key", () => {
  const bad = run(bug.Rows);
  const good = run(fix.Rows);
  note("one unrelated re-render turned " + q("half-typed") + " into " + q(bad) + "; with key={row.id} it stayed " + q(good));
  expect(bad).toBe("");
  expect(good).toBe("half-typed");
});`,
  },
  {
    name: "default-props-ignored",
    lint: [],
    bug: `
export function Button({ size, label }) {
  return <button className={"btn btn-" + size}>{label}</button>;
}
Button.defaultProps = { size: "md" };`,
    fix: `
export function Button({ size = "md", label }) {
  return <button className={"btn btn-" + size}>{label}</button>;
}`,
    test: `
function run(Button) {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  render(<Button label="Go" />);
  const out = [screen.getByRole("button").className, errors.mock.calls.length];
  errors.mockRestore();
  cleanup();
  return out;
}
test("default-props-ignored", () => {
  const bad = run(bug.Button);
  const good = run(fix.Button);
  note("Button.defaultProps gave className " + q(bad[0]) + " with " + bad[1] + " console errors; a default parameter gave " + q(good[0]));
  expect(bad).toEqual(["btn btn-undefined", 0]);
  expect(good[0]).toBe("btn btn-md");
});`,
  },

  // ---------- refs and memoized callbacks ----------
  {
    name: "callback-stale-deps",
    lint: ["react-hooks/exhaustive-deps"],
    bug: `
export function Newsletter({ subscribe }) {
  const [email, setEmail] = useState("");
  const handleSubmit = useCallback(() => {
    subscribe(email);
  }, []);
  return (
    <div>
      <input aria-label="email" value={email} onChange={(e) => setEmail(e.target.value)} />
      <button onClick={handleSubmit}>Subscribe</button>
    </div>
  );
}`,
    fix: `
export function Newsletter({ subscribe }) {
  const [email, setEmail] = useState("");
  const handleSubmit = useCallback(() => {
    subscribe(email);
  }, [email, subscribe]);
  return (
    <div>
      <input aria-label="email" value={email} onChange={(e) => setEmail(e.target.value)} />
      <button onClick={handleSubmit}>Subscribe</button>
    </div>
  );
}`,
    test: `
function run(Newsletter) {
  const subscribe = vi.fn();
  render(<Newsletter subscribe={subscribe} />);
  fireEvent.change(screen.getByLabelText("email"), { target: { value: "ann@example.com" } });
  fireEvent.click(screen.getByText("Subscribe"));
  const sent = subscribe.mock.calls[0][0];
  cleanup();
  return sent;
}
test("callback-stale-deps", () => {
  const bad = run(bug.Newsletter);
  const good = run(fix.Newsletter);
  note("typed ann@example.com and clicked: useCallback with [] sent " + q(bad) + "; with [email, subscribe] it sent " + q(good));
  expect(bad).toBe("");
  expect(good).toBe("ann@example.com");
});`,
  },
  {
    name: "ref-not-rendered",
    lint: ["react-hooks/refs"],
    bug: `
export function LikeButton() {
  const likes = useRef(0);
  return <button onClick={() => { likes.current += 1; }}>Likes: {likes.current}</button>;
}`,
    fix: `
export function LikeButton() {
  const [likes, setLikes] = useState(0);
  return <button onClick={() => setLikes(likes + 1)}>Likes: {likes}</button>;
}`,
    test: `
function run(LikeButton) {
  render(<LikeButton />);
  fireEvent.click(screen.getByRole("button"));
  fireEvent.click(screen.getByRole("button"));
  const text = screen.getByRole("button").textContent;
  cleanup();
  return text;
}
test("ref-not-rendered", () => {
  const bad = run(bug.LikeButton);
  const good = run(fix.LikeButton);
  note("two clicks on a ref counter showed " + q(bad) + "; with state " + q(good));
  expect(bad).toBe("Likes: 0");
  expect(good).toBe("Likes: 2");
});`,
  },
  {
    name: "ref-in-render",
    lint: ["react-hooks/refs"],
    bug: `
export function PriceTag({ price }) {
  const prev = useRef(price);
  const changed = prev.current !== price;
  prev.current = price;
  return <p>{changed ? "Price changed" : "Price"}: {price}</p>;
}`,
    fix: `
export function PriceTag({ price }) {
  const [prev, setPrev] = useState(price);
  const [changed, setChanged] = useState(false);
  if (prev !== price) {
    setPrev(price);
    setChanged(true);
  }
  return <p>{changed ? "Price changed" : "Price"}: {price}</p>;
}`,
    test: `
function run(PriceTag) {
  const { container, rerender } = render(<StrictMode><PriceTag price={10} /></StrictMode>);
  rerender(<StrictMode><PriceTag price={12} /></StrictMode>);
  const text = container.textContent;
  cleanup();
  return text;
}
test("ref-in-render", () => {
  const bad = run(bug.PriceTag);
  const good = run(fix.PriceTag);
  note("under StrictMode the price went 10 to 12 and the ref version showed " + q(bad) + "; the state version showed " + q(good));
  expect(bad).toBe("Price: 12");
  expect(good).toBe("Price changed: 12");
});`,
  },

  // ---------- context ----------
  {
    name: "context-no-provider",
    lint: [],
    bug: `
const AuthContext = createContext({ user: null });
function useAuth() {
  return useContext(AuthContext);
}
export function Header() {
  const { user } = useAuth();
  return <p>{user ? "Hi " + user.name : "Sign in"}</p>;
}`,
    fix: `
const AuthContext = createContext(null);
function useAuth() {
  const value = useContext(AuthContext);
  if (value === null) throw new Error("useAuth must be used inside <AuthContext>");
  return value;
}
export function Header() {
  const { user } = useAuth();
  return <p>{user ? "Hi " + user.name : "Sign in"}</p>;
}`,
    test: `
test("context-no-provider", () => {
  const { container } = render(<bug.Header />);
  const bad = container.textContent;
  cleanup();
  let thrown = "nothing";
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    render(<fix.Header />);
  } catch (e) {
    thrown = e.message;
  }
  errors.mockRestore();
  note("with no provider mounted the header rendered " + q(bad) + " and no error; a null default plus a throwing hook raised " + q(thrown));
  expect(bad).toBe("Sign in");
  expect(thrown).toBe("useAuth must be used inside <AuthContext>");
});`,
  },
  {
    name: "provider-same-component",
    lint: [],
    bug: `
const ThemeContext = createContext("light");
export function App() {
  const theme = useContext(ThemeContext);
  return <ThemeContext value="dark"><main className={theme}>Hi</main></ThemeContext>;
}`,
    fix: `
const ThemeContext = createContext("light");
function Main() {
  const theme = useContext(ThemeContext);
  return <main className={theme}>Hi</main>;
}
export function App() {
  return <ThemeContext value="dark"><Main /></ThemeContext>;
}`,
    test: `
function run(App) {
  const { container } = render(<App />);
  const cls = container.querySelector("main").className;
  cleanup();
  return cls;
}
test("provider-same-component", () => {
  const bad = run(bug.App);
  const good = run(fix.App);
  note("useContext in the component that renders the provider read " + q(bad) + "; from a child it read " + q(good));
  expect(bad).toBe("light");
  expect(good).toBe("dark");
});`,
  },

  // ---------- forms and actions ----------
  {
    name: "form-reset-on-error",
    lint: [],
    bug: `
export function Signup({ register }) {
  const [state, formAction] = useActionState(async (prev, formData) => {
    const result = await register(formData.get("email"));
    return result.error ? { error: result.error } : { ok: true };
  }, {});
  return (
    <form action={formAction}>
      <input name="email" aria-label="email" />
      <button>Sign up</button>
      {state.error && <p>{state.error}</p>}
    </form>
  );
}`,
    fix: `
export function Signup({ register }) {
  const [state, formAction] = useActionState(async (prev, formData) => {
    const email = formData.get("email");
    const result = await register(email);
    return result.error ? { error: result.error, email } : { ok: true };
  }, {});
  return (
    <form action={formAction}>
      <input name="email" aria-label="email" defaultValue={state.email} />
      <button>Sign up</button>
      {state.error && <p>{state.error}</p>}
    </form>
  );
}`,
    test: `
async function run(Signup) {
  const register = async () => ({ error: "Email already registered" });
  const { container } = render(<Signup register={register} />);
  fireEvent.change(screen.getByLabelText("email"), { target: { value: "ann@example.com" } });
  await act(async () => container.querySelector("form").requestSubmit());
  const out = [screen.getByLabelText("email").value, container.querySelector("p")?.textContent];
  cleanup();
  return out;
}
test("form-reset-on-error", async () => {
  const bad = await run(bug.Signup);
  const good = await run(fix.Signup);
  note("the action returned an error and the email box held " + q(bad[0]) + " under " + q(bad[1]) + "; returning email and using defaultValue={state.email} kept " + q(good[0]));
  expect(bad).toEqual(["", "Email already registered"]);
  expect(good).toEqual(["ann@example.com", "Email already registered"]);
});`,
  },
  {
    name: "form-status-same-component",
    lint: [],
    bug: `
export function SaveForm({ save }) {
  const { pending } = useFormStatus();
  return <form action={save}><button disabled={pending}>Save</button></form>;
}`,
    fix: `
function SaveButton() {
  const { pending } = useFormStatus();
  return <button disabled={pending}>Save</button>;
}
export function SaveForm({ save }) {
  return <form action={save}><SaveButton /></form>;
}`,
    test: `
async function run(SaveForm) {
  const waits = [];
  const save = vi.fn(() => {
    const d = deferred();
    waits.push(d);
    return d.promise;
  });
  render(<SaveForm save={save} />);
  await act(async () => fireEvent.click(screen.getByRole("button")));
  const disabled = screen.getByRole("button").disabled;
  await act(async () => fireEvent.click(screen.getByRole("button")));
  const calls = save.mock.calls.length;
  await act(async () => waits.forEach((d) => d.resolve()));
  cleanup();
  return [disabled, calls];
}
test("form-status-same-component", async () => {
  const bad = await run(bug.SaveForm);
  const good = await run(fix.SaveForm);
  note("useFormStatus in the form's own component: disabled=" + bad[0] + " while saving, 2 clicks called save " + bad[1] + " times; in a child button disabled=" + good[0] + ", " + good[1] + " call");
  expect(bad).toEqual([false, 2]);
  expect(good).toEqual([true, 1]);
});`,
  },
  {
    name: "formdata-fields",
    lint: [],
    bug: `
export function Preferences({ save }) {
  function submit(formData) {
    save({ email: formData.get("email"), newsletter: formData.get("newsletter") === "true" });
  }
  return (
    <form action={submit}>
      <input name="email" aria-label="email" defaultValue="ann@example.com" disabled />
      <input type="checkbox" name="newsletter" aria-label="newsletter" defaultChecked />
      <button>Save</button>
    </form>
  );
}`,
    fix: `
export function Preferences({ save }) {
  function submit(formData) {
    save({ email: formData.get("email"), newsletter: formData.has("newsletter") });
  }
  return (
    <form action={submit}>
      <input name="email" aria-label="email" defaultValue="ann@example.com" readOnly />
      <input type="checkbox" name="newsletter" aria-label="newsletter" defaultChecked />
      <button>Save</button>
    </form>
  );
}`,
    test: `
async function run(Preferences) {
  const save = vi.fn();
  render(<Preferences save={save} />);
  await act(async () => fireEvent.click(screen.getByText("Save")));
  const sent = save.mock.calls[0][0];
  cleanup();
  return sent;
}
test("formdata-fields", async () => {
  const bad = await run(bug.Preferences);
  const good = await run(fix.Preferences);
  note("a disabled email field and a checked box sent " + q(bad) + "; readOnly and formData.has() sent " + q(good));
  expect(bad).toEqual({ email: null, newsletter: false });
  expect(good).toEqual({ email: "ann@example.com", newsletter: true });
});`,
  },
  {
    name: "optimistic-reverts",
    lint: [],
    bug: `
export function Todos({ saveTodo }) {
  const [todos, setTodos] = useState([]);
  const [shown, addShown] = useOptimistic(todos, (list, title) => [...list, title]);
  async function addTodo(formData) {
    const title = formData.get("title");
    addShown(title);
    await saveTodo(title);
  }
  return (
    <form action={addTodo}>
      <input name="title" aria-label="title" />
      <button>Add</button>
      <ul>{shown.map((t) => <li key={t}>{t}</li>)}</ul>
    </form>
  );
}`,
    fix: `
export function Todos({ saveTodo }) {
  const [todos, setTodos] = useState([]);
  const [shown, addShown] = useOptimistic(todos, (list, title) => [...list, title]);
  async function addTodo(formData) {
    const title = formData.get("title");
    addShown(title);
    const saved = await saveTodo(title);
    setTodos((list) => [...list, saved]);
  }
  return (
    <form action={addTodo}>
      <input name="title" aria-label="title" />
      <button>Add</button>
      <ul>{shown.map((t) => <li key={t}>{t}</li>)}</ul>
    </form>
  );
}`,
    test: `
async function run(Todos) {
  let d;
  const saveTodo = (title) => {
    d = deferred();
    return d.promise.then(() => title);
  };
  const { container } = render(<Todos saveTodo={saveTodo} />);
  fireEvent.change(screen.getByLabelText("title"), { target: { value: "Buy milk" } });
  await act(async () => container.querySelector("form").requestSubmit());
  const during = container.querySelector("ul").textContent;
  await act(async () => {
    d.resolve();
    await sleep(20);
  });
  const after = container.querySelector("ul").textContent;
  cleanup();
  return [during, after];
}
test("optimistic-reverts", async () => {
  const bad = await run(bug.Todos);
  const good = await run(fix.Todos);
  note("the list showed " + q(bad[0]) + " while saving and " + q(bad[1]) + " after the save resolved; setting real state after the await kept " + q(good[1]));
  expect(bad).toEqual(["Buy milk", ""]);
  expect(good).toEqual(["Buy milk", "Buy milk"]);
});`,
  },

  // ---------- server rendering and hydration ----------
  {
    name: "hydration-attr-kept",
    lint: [],
    prod: true,
    bug: `
export function Shell() {
  const [theme] = useState(() => (typeof window === "undefined" ? "light" : localStorage.getItem("theme") ?? "light"));
  return <main className={theme}>Dashboard</main>;
}`,
    fix: `
function subscribe(onChange) {
  window.addEventListener("storage", onChange);
  return () => window.removeEventListener("storage", onChange);
}
export function Shell() {
  const theme = useSyncExternalStore(subscribe, () => localStorage.getItem("theme") ?? "light", () => "light");
  return <main className={theme}>Dashboard</main>;
}`,
    test: `
async function run(Shell) {
  localStorage.clear();
  const container = document.createElement("div");
  container.innerHTML = renderToString(<Shell />);
  localStorage.setItem("theme", "dark");
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  let root;
  await act(async () => {
    root = hydrateRoot(container, <Shell />);
  });
  const out = [container.firstChild.className, errors.mock.calls.length];
  errors.mockRestore();
  act(() => root.unmount());
  return out;
}
test("hydration-attr-kept", async () => {
  const bad = await run(bug.Shell);
  const good = await run(fix.Shell);
  note("dev: server HTML said light, the client read dark, and className stayed " + q(bad[0]) + " with " + bad[1] + " console error; useSyncExternalStore with a server snapshot ended " + q(good[0]) + " with " + good[1]);
  expect(bad).toEqual(["light", 1]);
  expect(good).toEqual(["dark", 0]);
});`,
    prodTest: `
test("hydration-attr-kept", async () => {
  localStorage.clear();
  const container = document.createElement("div");
  container.innerHTML = renderToString(<bug.Shell />);
  localStorage.setItem("theme", "dark");
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const root = hydrateRoot(container, <bug.Shell />);
  await sleep(50);
  const cls = container.firstChild.className;
  const logged = errors.mock.calls.length;
  errors.mockRestore();
  root.unmount();
  note("prod: className " + q(cls) + ", " + logged + " console errors");
  expect(process.env.NODE_ENV).toBe("production");
  expect(cls).toBe("light");
  expect(logged).toBe(0);
});`,
  },
  {
    name: "effect-fetch-not-in-html",
    lint: [],
    bug: `
export function Posts({ loadPosts }) {
  const [posts, setPosts] = useState(null);
  useEffect(() => {
    loadPosts().then(setPosts);
  }, [loadPosts]);
  if (!posts) return <p>Loading...</p>;
  return <ul>{posts.map((p) => <li key={p.id}>{p.title}</li>)}</ul>;
}`,
    fix: `
export function Posts({ posts }) {
  return <ul>{posts.map((p) => <li key={p.id}>{p.title}</li>)}</ul>;
}`,
    test: `
test("effect-fetch-not-in-html", async () => {
  const loadPosts = vi.fn(async () => [{ id: 1, title: "Launch notes" }]);
  const bad = renderToString(<bug.Posts loadPosts={loadPosts} />);
  const calls = loadPosts.mock.calls.length;
  const good = renderToString(<fix.Posts posts={await loadPosts()} />);
  note("server HTML was " + q(bad) + " and loadPosts ran " + calls + " times on the server; loading first and passing posts as a prop gave " + q(good));
  expect(bad).toBe("<p>Loading...</p>");
  expect(calls).toBe(0);
  expect(good).toContain("Launch notes");
});`,
  },
  {
    name: "suppress-hydration-keeps-server",
    lint: [],
    bug: `
export function OrderTime({ iso }) {
  return <time dateTime={iso} suppressHydrationWarning>{new Date(iso).toLocaleString("en-US")}</time>;
}`,
    fix: `
export function OrderTime({ iso, timeZone }) {
  return <time dateTime={iso}>{new Date(iso).toLocaleString("en-US", { timeZone })}</time>;
}`,
    test: `
async function run(OrderTime) {
  const iso = "2026-10-21T01:30:00Z";
  const userZone = "America/Los_Angeles";
  const before = process.env.TZ;
  process.env.TZ = "UTC";
  const container = document.createElement("div");
  container.innerHTML = renderToString(<OrderTime iso={iso} timeZone={userZone} />);
  process.env.TZ = userZone;
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const recoverable = [];
  let root;
  await act(async () => {
    root = hydrateRoot(container, <OrderTime iso={iso} timeZone={userZone} />, { onRecoverableError: (e) => recoverable.push(e) });
  });
  const out = [container.textContent, errors.mock.calls.length + recoverable.length];
  errors.mockRestore();
  act(() => root.unmount());
  process.env.TZ = before;
  return out;
}
test("suppress-hydration-keeps-server", async () => {
  const bad = await run(bug.OrderTime);
  const good = await run(fix.OrderTime);
  note("server in UTC, browser in Los Angeles: after hydration the page still said " + q(bad[0]) + " with " + bad[1] + " errors; formatting with an explicit timeZone gave " + q(good[0]) + " with " + good[1]);
  expect(bad).toEqual(["10/21/2026, 1:30:00 AM", 0]);
  expect(good).toEqual(["10/20/2026, 6:30:00 PM", 0]);
});`,
  },
];

function main() {
  // ---------- setup ----------

  write("package.json", JSON.stringify({ name: "fg-react", private: true, type: "module" }));
  let r = run("npm", ["install", "--no-audit", "--no-fund", "react", "react-dom", "vitest", "jsdom",
    "@testing-library/react", "@testing-library/dom", "@vitejs/plugin-react", "eslint", "eslint-plugin-react-hooks"]);
  if (r.code !== 0) throw new Error(`npm install failed: ${r.out.split("\n").filter((l) => /ERR/.test(l)).slice(0, 4).join(" ")}`);
  // A node built with library validation (a hardened-runtime launcher) refuses rolldown's unsigned
  // native binding. Rolldown then falls back to this WASM build, which the platform check would block.
  r = run("npm", ["install", "--no-audit", "--no-fund", "--force", "--no-save", "@rolldown/binding-wasm32-wasi"]);
  if (r.code !== 0) throw new Error(`npm install failed: ${r.out.split("\n").filter((l) => /ERR/.test(l)).slice(0, 4).join(" ")}`);
  console.log(`node ${process.version.slice(1)} | react ${version("react")} | react-dom ${version("react-dom")} | ` +
    `vitest ${version("vitest")} | jsdom ${version("jsdom")} | @testing-library/react ${version("@testing-library/react")} | ` +
    `eslint ${version("eslint")} | eslint-plugin-react-hooks ${version("eslint-plugin-react-hooks")} (temp project ${dir})`);

  const reactImports = `import { Activity, createContext, memo, useActionState, useCallback, useContext, useEffect, useEffectEvent, useOptimistic, useRef, useState, useSyncExternalStore } from "react";
import { useFormStatus } from "react-dom";
`;
  const testImports = (name) => `import { expect, test, vi } from "vitest";
import { Profiler, StrictMode, useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { countedTasks, deferred, freeRun, note, q, renderLogged, sleep } from "./helpers.jsx";
import * as bug from "./${name}.bug.jsx";
import * as fix from "./${name}.fix.jsx";
`;
  write("rows/note.js", `import { appendFileSync } from "node:fs";
import { expect } from "vitest";
export const q = (v) => JSON.stringify(v);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export function note(text) {
  appendFileSync(process.env.FG_SEEN, JSON.stringify({ name: expect.getState().currentTestName, prod: process.env.NODE_ENV === "production", text }) + "\\n");
}
export function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}
export function countedTasks() {
  let n = 0;
  const tasks = [{ id: 1, done: false }, { id: 2, done: true }];
  tasks.filter = function (...args) {
    n++;
    return Array.prototype.filter.apply(this, args);
  };
  return { tasks, count: () => n };
}
// Outside act, so React schedules work the way a browser does and a render loop cannot hang the test.
export async function freeRun(element, ms, until = () => false) {
  const { createRoot } = await import("react-dom/client");
  const before = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  const root = createRoot(document.createElement("div"));
  const start = Date.now();
  try {
    root.render(element);
    while (Date.now() - start < ms && !until()) await sleep(5);
    return Date.now() - start;
  } finally {
    root.unmount();
    globalThis.IS_REACT_ACT_ENVIRONMENT = before;
  }
}
`);
  write("rows/helpers.jsx", `import { Profiler } from "react";
import { render } from "@testing-library/react";
export * from "./note.js";
// Profiler.onRender fires once per commit, after the DOM is updated, so it sees what the user saw.
export function renderLogged(ui, read = (c) => c.textContent) {
  const container = document.body.appendChild(document.createElement("div"));
  const commits = [];
  const wrap = (el) => <Profiler id="log" onRender={() => commits.push(read(container))}>{el}</Profiler>;
  const result = render(wrap(ui), { container });
  return { commits, container, rerender: (el) => result.rerender(wrap(el)) };
}
`);
  write("rows/setup.js", `import { afterEach } from "vitest";
import { cleanup } from "@testing-library/react";
afterEach(() => cleanup());
`);
  for (const row of rows) {
    write(`rows/${row.name}.bug.jsx`, reactImports + row.bug.trimStart() + "\n");
    write(`rows/${row.name}.fix.jsx`, reactImports + row.fix.trimStart() + "\n");
    write(`rows/${row.name}.test.jsx`, testImports(row.name) + row.test + "\n");
    if (row.prodTest) {
      write(`prod/${row.name}.test.jsx`, `import { expect, test, vi } from "vitest";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { countedTasks, freeRun, note, q, sleep } from "../rows/note.js";
import * as bug from "../rows/${row.name}.bug.jsx";
` + row.prodTest + "\n");
    }
  }
  write("vitest.config.mjs", `import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
export default defineConfig({ plugins: [react()], test: { environment: "jsdom", include: ["rows/*.test.jsx"], setupFiles: ["rows/setup.js"] } });
`);
  write("vitest.prod.config.mjs", `import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
export default defineConfig({ mode: "production", plugins: [react()], test: { environment: "jsdom", include: ["prod/*.test.jsx"] } });
`);
  write("eslint.config.mjs", `import reactHooks from "eslint-plugin-react-hooks";
export default [{
  files: ["rows/*.jsx"],
  languageOptions: { ecmaVersion: "latest", sourceType: "module", parserOptions: { ecmaFeatures: { jsx: true } } },
  ...reactHooks.configs.flat.recommended,
}];
`);

  // ---------- run ----------

  const seenFile = join(dir, "seen.jsonl");
  writeFileSync(seenFile, "");
  const quiet = { FG_SEEN: seenFile, NODE_OPTIONS: "--no-warnings" };
  const vt = run("npx", ["vitest", "run", "--reporter=json", "--outputFile=vitest.json"], quiet);
  const vtProd = run("npx", ["vitest", "run", "--config", "vitest.prod.config.mjs", "--reporter=json", "--outputFile=vitest-prod.json"],
    { ...quiet, NODE_ENV: "production" });
  const lintFiles = rows.flatMap((row) => [`rows/${row.name}.bug.jsx`, `rows/${row.name}.fix.jsx`]);
  const lint = run("npx", ["eslint", "--format", "json", ...lintFiles]);
  const missingDepsLint = run("npx", ["eslint", "rows/effect-missing-deps.bug.jsx"]).code;
  const missingDepsStrict = run("npx", ["eslint", "--max-warnings", "0", "rows/effect-missing-deps.bug.jsx"]).code;

  function results(file, out) {
    const map = {};
    try {
      const report = JSON.parse(readFileSync(join(dir, file), "utf8"));
      for (const f of report.testResults) for (const a of f.assertionResults) map[a.title] = a;
    } catch {
      throw new Error(`vitest wrote no report: ${out.split("\n").find((l) => /Error/.test(l)) ?? "no output"}`);
    }
    return map;
  }
  const dev = results("vitest.json", vt.out);
  const prod = results("vitest-prod.json", vtProd.out);
  const notes = {};
  for (const line of readFileSync(seenFile, "utf8").split("\n").filter(Boolean)) {
    const n = JSON.parse(line);
    notes[(n.prod ? "prod:" : "") + n.name] = n.text;
  }
  const lintRules = {};
  let lintError = null;
  try {
    for (const f of JSON.parse(lint.stdout)) {
      const key = f.filePath.slice(f.filePath.indexOf("/rows/") + 6);
      lintRules[key] = [...new Set(f.messages.map((m) => m.ruleId ?? `parse: ${m.message}`))].sort();
    }
  } catch {
    lintError = `eslint failed: ${lint.out.split("\n").find((l) => l.trim() && !/Oops|ESLint:/.test(l)) ?? "no output"}`;
  }

  function testStatus(map, name, key) {
    const a = map[name];
    if (!a) throw new Error(`vitest did not run ${key}`);
    if (a.status === "passed") return [true, notes[key]];
    const msg = String(a.failureMessages?.[0] ?? "");
    if (!/AssertionError/.test(msg)) throw new Error(`${key}: ${msg.split("\n")[0]}`);
    return [false, notes[key] ?? `changed: ${msg.split("\n")[0].slice(0, 120)}`];
  }
  const lintText = (rules) => (rules.length ? rules.map((x) => x.replace("react-hooks/", "")).join(", ") : "nothing");

  for (const row of rows) {
    check(row.name, () => {
      if (lintError) throw new Error(lintError);
      let [holds, seen] = testStatus(dev, row.name, row.name);
      if (row.prodTest) {
        const [prodHolds, prodSeen] = testStatus(prod, row.name, `prod:${row.name}`);
        holds = holds && prodHolds;
        seen = `${seen}; ${prodSeen}`;
      }
      const bugRules = lintRules[`${row.name}.bug.jsx`] ?? ["not linted"];
      const fixRules = lintRules[`${row.name}.fix.jsx`] ?? ["not linted"];
      const lintHolds = JSON.stringify(bugRules) === JSON.stringify(row.lint) && fixRules.length === 0;
      seen = `${seen}; lint on bug: ${lintText(bugRules)}, on fix: ${lintText(fixRules)}`;
      if (row.name === "effect-missing-deps") {
        seen += `; eslint exit ${missingDepsLint}, with --max-warnings 0 exit ${missingDepsStrict}`;
        holds = holds && missingDepsLint === 0 && missingDepsStrict === 1;
      }
      return [holds && lintHolds, seen];
    });
  }
}

// ---------- done ----------

try {
  main();
} catch (e) {
  statuses.push("ERROR");
  console.log(`ERROR  setup                            ${String(e.message).split("\n")[0].slice(0, 140)}`);
} finally {
  if (!keep) rmSync(dir, { recursive: true, force: true });
}
const held = statuses.filter((s) => s === "HOLDS").length;
console.log(`\n${held} of ${rows.length} footguns still hold. ${keep ? `Kept ${dir}` : "Temp project deleted."}`);
process.exit(statuses.length === rows.length && statuses.every((s) => s === "HOLDS" || s === "SKIP ") ? 0 : 1);
