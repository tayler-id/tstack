// Asks the real Codex what it finds in the package. A stand-in can't show that Codex skips something. Skipped when Codex is not here.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { test } from 'node:test'
import { VERSION } from '../build/edits.mjs'
import { ROOT, temp } from './kit.mjs'

const PACKAGE = process.env.TSTACK_PACKAGE ?? join(ROOT, 'release', `tstack-${VERSION}`)
const missing = spawnSync('codex', ['--version']).status !== 0

/** One question to Codex's app server, in a Codex folder of its own. */
const asks = (env, cwd, method, params) => new Promise((done, fail) => {
  const c = spawn('codex', ['app-server'], { env, cwd, stdio: ['pipe', 'pipe', 'ignore'] }); let text = ''
  const timer = setTimeout(() => { c.kill(); fail(new Error('Codex gave no answer in 30 seconds')) }, 30_000)
  const send = (m) => c.stdin.write(JSON.stringify(m) + '\n')
  c.stdout.on('data', (d) => {
    text += d
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n')) {
      const m = JSON.parse(text.slice(0, i)); text = text.slice(i + 1)
      if (m.id === 1) { send({ method: 'initialized' }); send({ id: 2, method, params }) }
      if (m.id === 2) { clearTimeout(timer); c.kill(); if (m.error) fail(new Error(m.error.message)); else done(m.result) }
    }
  })
  send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'tstack-test', version: '1' }, capabilities: { experimentalApi: true } } })
})

test('the real Codex finds all three hooks and the skills in the package', { skip: missing && 'Codex is not installed' }, async (t) => {
  const home = temp(t); const env = { ...process.env, CODEX_HOME: home }; const codex = (...a) => spawnSync('codex', a, { env, cwd: home, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] })
  for (const a of [['marketplace', 'add', PACKAGE], ['add', 'tstack@tstack']]) { const r = codex('plugin', ...a); assert.equal(r.status, 0, r.stderr) }
  const { data } = await asks(env, home, 'hooks/list', { cwds: [home] })
  assert.deepEqual(data.flatMap((d) => d.hooks).filter((h) => h.pluginId === 'tstack@tstack').map((h) => h.eventName).sort(), ['preToolUse', 'sessionStart', 'stop'])
  assert.match(codex('debug', 'prompt-input', 'hi').stdout, /tstack:tayler-mode/)
})
