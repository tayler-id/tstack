import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const BIN = process.env.TSTACK_BIN ?? join(ROOT, 'plugin', 'bin', 'tstack.mjs')
export const temp = (t) => { const d = realpathSync(mkdtempSync(join(tmpdir(), 'tstack-test-'))); t.after(() => rmSync(d, { recursive: true, force: true })); return d }
export const put = (dir, files) => { for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text) } }

/** A stand-in Codex and Claude: each saves what it was asked and answers with what the test put in answers/. */
export function fakes(dir) {
  const bin = join(dir, 'bin'); mkdirSync(join(dir, 'answers'), { recursive: true }); mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'codex'), `#!/usr/bin/env node
const fs = require('fs'), a = process.argv.slice(2), d = ${JSON.stringify(dir)}
if (a[0] === '--version') { console.log('codex-cli 0.0.1'); process.exit(0) }
if (a[0] === 'login') process.exit(0)
if (a[0] === 'plugin') { fs.appendFileSync(d + '/plugin.log', a.slice(1).join(' ') + '\\n'); process.exit(process.env.FAKE_PLUGIN === 'none' ? 2 : 0) }
if (a.includes('--help')) { console.log('--output-schema --ephemeral --color'); process.exit(0) }
const prompt = fs.readFileSync(0, 'utf8'), kind = prompt.startsWith('You are judging') ? 'judge' : prompt.startsWith('You are reviewing') ? 'review' : 'ask'
fs.appendFileSync(d + '/calls.jsonl', JSON.stringify({ kind, args: a, prompt, inner: process.env.TSTACK_INNER }) + '\\n')
const f = d + '/answers/' + kind; if (!fs.existsSync(f)) process.exit(7)
fs.writeFileSync(a[a.indexOf('-o') + 1], fs.readFileSync(f))
`)
  writeFileSync(join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('fs'), a = process.argv.slice(2), d = ${JSON.stringify(dir)}
if (a[0] === '--version') { console.log('0.0.1 (Claude Code)'); process.exit(0) }
if (a.includes('--help')) process.exit(0)
fs.readFileSync(0); fs.appendFileSync(d + '/calls.jsonl', JSON.stringify({ kind: 'claude', args: a }) + '\\n')
console.log(JSON.stringify({ type: 'result', result: '', structured_output: JSON.parse(fs.readFileSync(d + '/answers/review', 'utf8')) }))
`)
  for (const f of ['codex', 'claude']) chmodSync(join(bin, f), 0o755)
  return {
    env: { ...process.env, HOME: dir, PATH: `${bin}:${process.env.PATH}`, TSTACK_INNER: '' },
    answer: (kind, value) => writeFileSync(join(dir, 'answers', kind), typeof value === 'string' ? value : JSON.stringify(value)),
    calls: () => { try { return readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) } catch { return [] } },
  }
}
export const CLEAN = { summary: 'fine', findings: [], earlier: [] }
export const works = (id) => ({ summary: 'ok', features: [{ id, verdict: 'works', evidence: 'Total: 90', gap: '' }] })

/** A small project on main, set up with tstack, with a feature whose check was seen failing. */
export function project(t, { feature = true } = {}) {
  const home = temp(t); const dir = join(home, 'project'); mkdirSync(dir); const f = fakes(home)
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' })
  const runIn = (cwd, ...a) => { const r = spawnSync(process.execPath, [BIN, ...a], { cwd, env: f.env, encoding: 'utf8' }); return { code: r.status, text: r.stdout + r.stderr } }
  const run = (...a) => runIn(dir, ...a)
  const hook = (name, event) => spawnSync(process.execPath, [BIN, 'hook', name], { cwd: dir, env: f.env, encoding: 'utf8', input: JSON.stringify({ cwd: dir, session_id: 's', ...event }) }).stdout
  const commit = (message, files) => { put(dir, files); git('add', '-f', '--', ...Object.keys(files)); git('commit', '-qm', message) }
  git('init', '-q', '-b', 'main')
  commit('chore: start', {
    'package.json': '{"type":"module","scripts":{"test":"node --test test/*.test.mjs","lint":"node --check src/cart.mjs"}}',
    'src/cart.mjs': 'export const total = (items, off = 0) => items.reduce((s, i) => s + i, 0)\n',
    'src/cli.mjs': "import { total } from './cart.mjs'\nconsole.log('Total: ' + total([100], Number(process.argv[2] ?? 0)))\n",
    'test/cart.test.mjs': "import assert from 'node:assert/strict'\nimport { test } from 'node:test'\nimport { total } from '../src/cart.mjs'\ntest('adds', () => assert.equal(total([1, 2]), 3))\n",
  })
  if (run('init').code !== 0) throw new Error('init failed')
  put(dir, { '.tstack/check.sh': 'node src/cli.mjs 0 | tee "$TSTACK_EVIDENCE/out.txt" | grep -q "Total: 100"\n' })
  if (feature) {
    const check = `sh "${join(dir, '.tstack/check.sh')}"`
    run('feature', 'add', '--id', 'cart', '--title', 'Cart', '--paths', 'src/**', '--proves', 'the total prints', '--check', check)
    const src = readFileSync(join(dir, 'src/cart.mjs'), 'utf8'); put(dir, { 'src/cart.mjs': 'export const total = () => 7\n' })
    const seen = run('feature', 'seen-failing', 'cart'); if (seen.code !== 0) throw new Error(seen.text); put(dir, { 'src/cart.mjs': src })
  }
  f.answer('review', CLEAN); f.answer('judge', works('cart')); git('switch', '-qc', 'work')
  return { dir, home, git, run, runIn, hook, commit, ...f }
}
export const DISCOUNT = {
  'src/cart.mjs': 'export const total = (items, off = 0) => items.reduce((s, i) => s + i, 0) * (100 - off) / 100\n',
  'test/off.test.mjs': "import assert from 'node:assert/strict'\nimport { test } from 'node:test'\nimport { total } from '../src/cart.mjs'\ntest('percent off', () => assert.equal(total([200], 10), 180))\n",
}
