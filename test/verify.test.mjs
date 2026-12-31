import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { CLEAN, DISCOUNT, project, put, works } from './kit.mjs'

const blocking = { summary: 'x', earlier: [], findings: [{ severity: 'blocking', file: 'src/cart.mjs', line: 1, title: 'Wrong sum', why: 'w', fix: 'f' }] }
const edited = (n) => ({ 'src/cart.mjs': `${DISCOUNT['src/cart.mjs']}// ${n}\n` })
describe('tstack', { concurrency: 4 }, () => {
  test('a good change passes all four stages, and git sees no file of ours', (t) => {
    const p = project(t); p.commit('feat: percent off', DISCOUNT); const r = p.run('run')
    assert.equal(r.code, 0, r.text); assert.match(r.text, /PASS/); assert.match(r.text, /off\.test\.mjs: fails without the change, passes with it/)
    assert.equal(p.git('status', '--porcelain'), ''); assert.equal(p.run('status').code, 0)
    assert.deepEqual(p.calls().map((c) => c.kind), ['review', 'judge']); assert.ok(p.calls().every((c) => c.args.includes('read-only') && c.inner === '1'))
    assert.equal(p.git('worktree', 'list').trim().split('\n').length, 1); assert.deepEqual(readdirSync(join(p.home, '.tstack/work')), [])
    p.run('run'); assert.equal(p.calls().length, 2, 'a passed commit is not judged twice')
    p.commit('chore: more', edited('more')); assert.equal(p.run('status').code, 1, 'a new commit needs a new pass')
  })
  test('nothing to judge and uncommitted work are exit 2, never a pass', (t) => {
    const p = project(t); assert.equal(p.run('run').code, 2); put(p.dir, DISCOUNT); assert.equal(p.run('run').code, 2); assert.equal(p.calls().length, 0)
  })
  test('gates: a failing command, a secret, a focused test, an env file and a conflict marker each block', (t) => {
    const p = project(t); const key = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('')
    for (const [name, files, want] of [
      ['lint', { 'src/cart.mjs': 'export const total = (\n' }, /Gate lint failed/], ['secret', { 'src/key.mjs': `export const k = '${key}'\n` }, /key\.mjs:1: looks like an AWS/],
      ['only', { 'test/o.test.mjs': "import { test } from 'node:test'\ntest.only('x', () => {})\n" }, /focused test/], ['env', { '.env': 'A=1\n' }, /env file/], ['marker', { 'notes.md': '<<<<<<< HEAD\n' }, /conflict marker/],
    ]) { p.git('switch', '-qC', name, 'main'); p.commit(name, files); const r = p.run('gates'); assert.equal(r.code, 1, name); assert.match(r.text, want) }
  })
  test('gates: a command that edits tracked files, and a repository with no gate, block', (t) => {
    const p = project(t); p.commit('feat: x', DISCOUNT); p.run('gate', 'add', 'fmt', 'echo "//" >> src/cart.mjs'); assert.match(p.run('gates').text, /changed tracked files/)
    p.git('checkout', '-q', 'src/cart.mjs'); for (const g of ['fmt', 'lint', 'test']) p.run('gate', 'remove', g); const r = p.run('gates'); assert.equal(r.code, 1); assert.match(r.text, /No gate commands/)
  })
  test('prove: a new test that passes without the change blocks, unless the commit says why', (t) => {
    const p = project(t); const weak = { ...DISCOUNT, 'test/off.test.mjs': DISCOUNT['test/off.test.mjs'].replace('total([200], 10), 180', 'total([200]), 200') }
    p.commit('feat: off', weak); const r = p.run('prove'); assert.equal(r.code, 1); assert.match(r.text, /passes without your change/)
    p.git('commit', '--allow-empty', '-qm', 'test: why\n\nPasses-On-Base: it pins what must not change'); assert.equal(p.run('prove').code, 0)
  })
  test('review: a blocking finding fails, a round reads the last one, and three rounds stop', (t) => {
    const p = project(t); p.commit('feat: off', DISCOUNT); p.answer('review', blocking)
    assert.equal(p.run('run').code, 1); assert.equal(p.run('status').code, 1)
    p.commit('fix: 2', edited(2)); assert.equal(p.run('review').code, 1); assert.match(p.calls().at(-1).prompt, /round 2[\s\S]*Wrong sum/)
    p.commit('fix: 3', edited(3)); assert.equal(p.run('review').code, 1)
    const n = p.calls().length; assert.equal(p.run('review').code, 3); assert.equal(p.calls().length, n)
    p.answer('review', CLEAN); assert.equal(p.run('review', '--reset').code, 0)
  })
  test('review: no answer, or one that is not JSON, judges nothing and is exit 2', (t) => {
    const p = project(t); p.commit('feat: off', DISCOUNT)
    for (const bad of ['looks good to me', '']) { p.answer('review', bad); const r = p.run('run'); assert.equal(r.code, 2, r.text); assert.equal(p.run('status').code, 1) }
  })
  test('review: Claude reviews a change Codex wrote', (t) => {
    const p = project(t); p.commit('feat: off\n\nCo-Authored-By: Codex <noreply@openai.com>', DISCOUNT); assert.equal(p.run('review').code, 0); assert.deepEqual(p.calls().map((c) => c.kind), ['claude'])
  })
  test('verify: an uncovered file, a check never seen failing, a failing check and an unproven verdict each block', (t) => {
    const p = project(t); p.commit('feat: off', { ...DISCOUNT, 'lib/loose.mjs': 'export {}\n' }); assert.match(p.run('verify').text, /No feature covers these files[\s\S]*lib\/loose\.mjs/)
    p.run('feature', 'add', '--id', 'loose', '--title', 'L', '--paths', 'lib/**', '--proves', 'x', '--check', 'true'); assert.match(p.run('verify').text, /nobody has watched this check fail: true/)
    p.run('feature', 'remove', 'loose'); p.run('set', 'unmapped', 'note'); assert.equal(p.run('verify').code, 0)
    p.answer('judge', { summary: '', features: [{ id: 'cart', verdict: 'unproven', evidence: 'none', gap: 'never uses the discount' }] }); let r = p.run('verify'); assert.equal(r.code, 1); assert.match(r.text, /unproven\. never uses/)
    p.answer('judge', { summary: '', features: [] }); assert.match(p.run('verify').text, /gave no verdict/)
    const n = p.calls().length; p.commit('feat: break', { 'src/cart.mjs': 'export const total = () => 1\n' }); r = p.run('verify'); assert.equal(r.code, 1); assert.match(r.text, /its check failed/); assert.equal(p.calls().length, n, 'a failed check is not sent to the judge')
  })
  test('verify: the evidence is saved where the judge is told to look', (t) => {
    const p = project(t); p.commit('feat: off', DISCOUNT); p.answer('judge', works('cart')); assert.equal(p.run('verify').code, 0)
    const at = /is under (\S+)\. Open/.exec(p.calls().at(-1).prompt)[1]; assert.equal(readFileSync(join(at, 'cart/1/out.txt'), 'utf8'), 'Total: 100\n')
  })
  test('seen-failing refuses when nothing is broken, and when the check still passes', (t) => {
    const p = project(t); assert.equal(p.run('feature', 'seen-failing', 'cart').code, 2); put(p.dir, { 'src/cli.mjs': "console.log('Total: 100') // broken\n" }); const r = p.run('feature', 'seen-failing', 'cart'); assert.equal(r.code, 1); assert.match(r.text, /Still passes/)
  })
  test('a linked worktree uses the same settings and results, and gets no files of ours', (t) => {
    const p = project(t); const w = join(p.home, 'copy'); p.git('worktree', 'add', '-qb', 'side', w); put(w, DISCOUNT); p.git('-C', w, 'add', 'src', 'test'); p.git('-C', w, 'commit', '-qm', 'feat: off')
    const r = p.runIn(w, 'run'); assert.equal(r.code, 0, r.text); assert.equal(p.runIn(w, 'status').code, 0); assert.ok(!existsSync(join(w, '.tstack'))); assert.equal(p.git('-C', w, 'status', '--porcelain'), '')
  })
  test('Stop hook: asks once per unproven commit, and stays quiet after a pass, with no setup and in a loop', (t) => {
    const p = project(t); assert.equal(p.hook('stop', {}), ''); p.commit('feat: off', DISCOUNT)
    assert.equal(p.hook('stop', { stop_hook_active: true }), ''); assert.equal(JSON.parse(p.hook('stop', {})).decision, 'block'); assert.equal(p.hook('stop', {}), '')
    p.run('run'); assert.equal(p.hook('stop', { session_id: 'other' }), ''); assert.equal(p.hook('stop', { cwd: p.home }), '')
  })
  test('Start hook: turns tstack on, asks for setup only where there is none, and is quiet inside a review', (t) => {
    const p = project(t); const said = (cwd) => JSON.parse(p.hook('start', { cwd })).hookSpecificOutput.additionalContext
    const here = said(p.dir); assert.match(here, /tstack is on/); assert.ok(existsSync(/read (\S+tayler-mode\/SKILL\.md) in full/.exec(here)[1])); assert.doesNotMatch(here, /not set up/)
    const bare = join(p.home, 'bare'); execFileSync('git', ['init', '-q', bare]); assert.match(said(bare), /not set up for tstack yet/); assert.doesNotMatch(said(p.home), /not set up/)
    p.env.TSTACK_INNER = '1'; assert.equal(p.hook('start', {}), '')
  })
  test('Bash hook: refuses a merge and a push to the base, and lets the rest through', (t) => {
    const p = project(t); const no = (command) => p.hook('bash', { tool_input: { command } }).includes('"deny"')
    for (const c of ['gh pr merge 3', 'git push origin main', 'git push origin work:main', 'cd x && git push -f origin HEAD:refs/heads/main', 'git -C . push origin +main']) assert.ok(no(c), c)
    for (const c of ['git push origin work', 'git push -u origin work', 'git push', 'git commit -m "gh pr merge later"', 'gh pr view 3', 'echo hi']) assert.ok(!no(c), c)
    p.git('switch', '-q', 'main'); assert.ok(no('git push')); p.run('set', 'guard', 'false'); assert.ok(!no('git push'))
  })
  test('ask sends the file to Codex read-only and prints the answer', (t) => {
    const p = project(t); put(p.home, { 'q.md': 'why?' }); p.answer('ask', 'because'); const r = p.run('ask', join(p.home, 'q.md')); assert.equal(r.code, 0); assert.match(r.text, /because/); assert.ok(p.calls().at(-1).args.includes('read-only'))
  })
})
