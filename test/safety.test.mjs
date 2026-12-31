// The checks must never be off without a word, and personal data must never reach a model.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { BIN, DISCOUNT, project, put, temp } from './kit.mjs'

const PLUGIN = join(dirname(BIN), '..')
// Made up, and split so no scanner takes them for real ones.
const ID = ['ACME', '9999999'].join(''); const FAKE = ['ACME', '0000007'].join(''); const SSN = ['219', '45', '6789'].join('-')
const RULES = { patterns: [{ name: 'customer ID', match: 'ACME\\d{7}', allow: 'ACME00000\\d\\d' }] }
const guarded = (t, rules = RULES) => { const p = project(t); put(p.home, { '.tstack/private-data.json': typeof rules === 'string' ? rules : JSON.stringify(rules) }); return p }
const stops = (p, r, code, want) => { assert.equal(r.code, code, r.text); assert.match(r.text, want); for (const v of [ID, SSN]) assert.ok(!r.text.includes(v), 'the value is never printed'); assert.deepEqual(p.calls(), [], 'nothing was sent') }

/** Runs a hook the way Claude Code and Codex do: its own command line, through sh. */
function hook(event, { path, places, home, input = {}, env = {} }) {
  const command = JSON.parse(readFileSync(join(PLUGIN, 'hooks', 'hooks.json'), 'utf8')).hooks[event][0].hooks[0].command
  const r = spawnSync('/bin/sh', ['-c', command], { env: { HOME: home, PATH: path, CLAUDE_PLUGIN_ROOT: PLUGIN, TSTACK_NODE_PLACES: places, ...env }, encoding: 'utf8', input: JSON.stringify({ cwd: home, ...input }) })
  return r.stdout.trim() ? JSON.parse(r.stdout) : null
}

describe('safety', { concurrency: 4 }, () => {
  test('no Node on the PATH: the hooks find it in the usual places', (t) => {
    const home = temp(t); const bin = join(home, 'some where'); mkdirSync(bin); symlinkSync(process.execPath, join(bin, 'node'))
    const said = hook('SessionStart', { home, path: '/usr/bin:/bin', places: `/nowhere:${bin}` })
    assert.match(said?.hookSpecificOutput.additionalContext ?? '', /tstack is on/)
  })
  test('no Node anywhere: the session is told the checks are off, and so is a push', (t) => {
    const home = temp(t); const at = { home, path: '/usr/bin:/bin', places: '/nowhere' }
    const said = hook('SessionStart', at); assert.match(said?.systemMessage ?? '', /checks are off/); assert.match(said.hookSpecificOutput.additionalContext, /checks are off/)
    assert.match(hook('PreToolUse', { ...at, input: { tool_input: { command: 'git push origin main' } } })?.systemMessage ?? '', /checks are off/)
    assert.equal(hook('PreToolUse', { ...at, input: { tool_input: { command: 'ls' } } }), null); assert.equal(hook('SessionStart', { ...at, env: { TSTACK_INNER: '1' } }), null)
  })
  test('a repository that is not set up: the person is told the checks are off', (t) => {
    const p = project(t); const bare = join(p.home, 'bare'); execFileSync('git', ['init', '-q', bare]); const said = (cwd) => JSON.parse(p.hook('start', { cwd })).systemMessage
    assert.match(said(bare) ?? '', /checks are off in this repository/); assert.equal(said(p.dir), undefined); assert.equal(said(p.home), undefined)
  })
  test('both names for a verification skill stay out of git, in a repository set up earlier too', (t) => {
    const p = project(t); const skills = { '.claude/skills/shop-verify/SKILL.md': 'x', '.claude/skills/verify-shop/SKILL.md': 'x' }; put(p.dir, skills)
    assert.equal(p.git('status', '--porcelain', '-uall'), '')
    writeFileSync(join(p.dir, '.git/info/exclude'), '/.tstack/\n/.claude/skills/verify-*/\n'); assert.match(p.git('status', '--porcelain', '-uall'), /shop-verify/)
    p.hook('start', {}); assert.equal(p.git('status', '--porcelain', '-uall'), '')
  })
  test('personal data in a change stops the run before any review, and names the place and kind only', (t) => {
    const p = guarded(t)
    p.commit('feat: off', { ...DISCOUNT, 'src/who.mjs': `// made up\nexport const who = '${ID}'\n` }); stops(p, p.run('run'), 1, /src\/who\.mjs:2: .*customer ID/)
    p.git('switch', '-qC', 'two', 'main'); p.commit('feat: ssn', { 'src/who.mjs': `export const ssn = '${SSN}'\n` }); stops(p, p.run('run'), 1, /src\/who\.mjs:1: .*Social Security number/)
    p.git('switch', '-qC', 'three', 'main'); p.commit(`feat: for ${ID.toLowerCase()}`, DISCOUNT); stops(p, p.run('run'), 1, /commit message.*customer ID/)
    p.git('switch', '-q', 'main'); p.commit('chore: old', { 'src/old.mjs': `// a\n// ${ID}\n` }); p.git('switch', '-qC', 'four'); p.commit('fix: remove it', { 'src/old.mjs': '// a\n' }); stops(p, p.run('run'), 1, /src\/old\.mjs:2: .*customer ID.*removed/)
    stops(p, p.run('review'), 3, /customer ID/)
  })
  test('personal data added and then removed on the branch still stops it, since a push sends every commit', (t) => {
    const p = guarded(t); p.commit('feat: off', { ...DISCOUNT, 'src/who.mjs': `const who = '${ID}'\n` }); p.commit('fix: take it out', { 'src/who.mjs': 'const who = 1\n' })
    stops(p, p.run('run'), 1, /src\/who\.mjs:1: .*customer ID.*earlier commit/)
  })
  test('a machine can allow its own made-up Social Security numbers', (t) => {
    const p = guarded(t, { patterns: [{ name: 'Social Security number', match: '\\b\\d{3}-\\d{2}-\\d{4}\\b', allow: SSN }] }); p.commit('feat: off', { ...DISCOUNT, 'src/a.mjs': `// ${SSN}\n` }); assert.equal(p.run('gates').code, 0)
    p.commit('feat: b', { 'src/b.mjs': '// 212-33-4455\n' }); assert.equal(p.run('gates').code, 1)
  })
  test('made-up data inside the allowed range passes', (t) => {
    const p = guarded(t); p.commit('feat: off', { ...DISCOUNT, 'src/cart.mjs': `${DISCOUNT['src/cart.mjs']}// ${FAKE}, 000-12-3456\n` }); const r = p.run('run'); assert.equal(r.code, 0, r.text)
  })
  test('personal data in a test log, or in a question for Codex, is never sent', (t) => {
    const p = guarded(t); put(p.dir, { '.tstack/check.sh': `echo "${ID}"; node src/cli.mjs 0 | grep -q "Total: 100"\n` }); p.commit('feat: off', DISCOUNT)
    const r = p.run('verify'); stops(p, r, 3, /output\.log:1: .*customer ID/); assert.match(r.text, /nothing was sent/i)
    put(p.home, { 'q.md': `why?\nis ${ID} ok` }); p.answer('ask', 'x'); stops(p, p.run('ask', join(p.home, 'q.md')), 3, /line 2: .*customer ID/)
  })
  test('a failing check that prints personal data is shown with the value hidden', (t) => {
    const p = guarded(t); p.commit('feat: off', DISCOUNT); p.run('gate', 'add', 'loud', `echo ${ID.slice(0, 4)}'${ID.slice(4)}'; exit 1`); const r = p.run('gates'); stops(p, r, 1, /\[customer ID hidden\]/)
    assert.ok(!readdirSync(join(p.dir, '.tstack/runs')).some((d) => readFileSync(join(p.dir, '.tstack/runs', d, 'report.md'), 'utf8').includes(ID)))
  })
  test('screenshots stay here once private patterns are set, and go to the judge when there are none', (t) => {
    const shoot = 'printf "\\211PNG\\000\\001" > "$TSTACK_EVIDENCE/shot.png"; node src/cli.mjs 0 | grep -q "Total: 100"\n'
    for (const [p, sent] of [[project(t), true], [guarded(t), false], [guarded(t, { ...RULES, pictures: true }), true]]) {
      put(p.dir, { '.tstack/check.sh': shoot }); p.commit('feat: off', DISCOUNT); const r = p.run('verify'); assert.equal(r.code, 0, r.text)
      const [judge] = p.calls(); assert.equal(judge.args.some((a) => a.includes('shot.png')), sent); const run = join(p.dir, '.tstack/runs', readdirSync(join(p.dir, '.tstack/runs'))[0])
      assert.equal(existsSync(join(run, 'evidence/cart/1/shot.png')), sent, 'a held picture is out of the folder the judge opens'); assert.equal(/held back/.test(judge.prompt), !sent)
      if (!sent) assert.ok(readdirSync(join(p.dir, '.tstack/held'), { recursive: true }).some((f) => String(f).endsWith('shot.png')), 'and the person can still look at it')
    }
  })
  test('a private-data.json that tstack cannot use stops the run', (t) => {
    for (const bad of ['{ nope', '{}', '{"patterns":[]}', '{"patterns":[{"name":"x","match":"("}]}', '{"patterns":[{"name":"x","match":"a*"}]}', '{"patterns":[{"match":"ACME"}]}']) {
      const p = guarded(t, bad); p.commit('feat: off', DISCOUNT); const r = p.run('run'); assert.equal(r.code, 2, `${bad}\n${r.text}`); assert.match(r.text, /private-data\.json/); assert.deepEqual(p.calls(), [])
    }
    const p = guarded(t); chmodSync(join(p.home, '.tstack/private-data.json'), 0); p.commit('feat: off', DISCOUNT); assert.equal(p.run('run').code, 2); assert.deepEqual(p.calls(), [])
  })
  test('a session is told that the person\'s own rules win', (t) => {
    const p = project(t); assert.match(JSON.parse(p.hook('start', {})).hookSpecificOutput.additionalContext, /rules .*win over tstack/)
  })
})
