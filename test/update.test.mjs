import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { VERSION } from '../build/edits.mjs'
import { ROOT, fakes, temp } from './kit.mjs'

const PACKAGE = process.env.TSTACK_PACKAGE ?? join(ROOT, 'release', `tstack-${VERSION}`)
/** A machine with this version installed, and a git repository in place of GitHub that holds the version `next`. */
function machine(t, next, flags = []) {
  const d = temp(t); const home = join(d, 'home'); const from = join(d, 'source'); mkdirSync(home); mkdirSync(join(from, 'release'), { recursive: true }); mkdirSync(join(from, 'plugin'))
  const f = fakes(home); const env = { ...f.env, TSTACK_SOURCE: from }; delete env.CLAUDE_CONFIG_DIR; delete env.CODEX_HOME
  assert.equal(spawnSync(process.execPath, [join(PACKAGE, 'install.mjs'), ...flags], { env }).status, 0)
  const name = `tstack-${next}`; cpSync(PACKAGE, join(d, name), { recursive: true }); const file = join(d, name, 'plugin', 'plugin.json'); const old = readFileSync(file, 'utf8'); const text = old.replace(/"version": "[^"]+"/, `"version": "${next}"`)
  writeFileSync(file, text); writeFileSync(join(from, 'plugin', 'plugin.json'), text)
  const sums = join(d, name, 'SHA256SUMS'); const sum = execFileSync('shasum', ['-a', '256', file], { encoding: 'utf8' }).slice(0, 64)
  writeFileSync(sums, readFileSync(sums, 'utf8').replace(/^\w{64}(?= {2}plugin\/plugin\.json$)/m, sum))
  execFileSync('zip', ['-qrX', join(from, 'release', `${name}.zip`), name], { cwd: d })
  const git = (...a) => execFileSync('git', ['-C', from, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...a]); git('init', '-q', '-b', 'main'); git('add', 'plugin', 'release'); git('commit', '-qm', 'x')
  const run = (...a) => { const r = spawnSync(join(home, '.local/bin/tstack'), a, { env, encoding: 'utf8' }); return { code: r.status, text: r.stdout + r.stderr } }
  return { home, env, run }
}
test('update --check looks and changes nothing, and update installs the newer version', (t) => {
  const m = machine(t, '99.0.0'); const c = m.run('update', '--check'); assert.equal(c.code, 0, c.text); assert.match(c.text, /99\.0\.0 is out/); assert.equal(m.run('version').text.trim(), VERSION)
  const u = m.run('update'); assert.equal(u.code, 0, u.text); assert.match(u.text, new RegExp(`${VERSION.replaceAll('.', '\\.')} to 99\\.0\\.0`)); assert.equal(m.run('version').text.trim(), '99.0.0'); assert.match(u.text, /Hooks need review/)
})
test('update does nothing when there is nothing newer, unless asked to install again', (t) => {
  const m = machine(t, '0.9.0'); assert.match(m.run('update').text, /newest/); assert.equal(m.run('version').text.trim(), VERSION)
  const same = machine(t, VERSION, ['--no-codex', '--plugin-only']); assert.match(same.run('update').text, /newest/)
  const r = same.run('update', '--fresh'); assert.equal(r.code, 0, r.text); assert.match(r.text, /Installed/); assert.ok(!existsSync(join(same.home, '.codex')) && !existsSync(join(same.home, '.claude/CLAUDE.md')), 'the first install\'s options hold')
})
test('update that cannot reach the source changes nothing and says so', (t) => {
  const m = machine(t, '99.0.0'); m.env.TSTACK_SOURCE = join(m.home, 'gone'); const r = m.run('update'); assert.equal(r.code, 2); assert.match(r.text, /Nothing changed/); assert.equal(m.run('version').text.trim(), VERSION); assert.equal(m.run('update', '--nope').code, 2)
})
