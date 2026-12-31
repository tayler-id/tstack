import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { VERSION } from '../build/edits.mjs'
import { problems } from '../build/pack.mjs'
import { ROOT, fakes, put, temp } from './kit.mjs'

const PACKAGE = process.env.TSTACK_PACKAGE ?? join(ROOT, 'release', `tstack-${VERSION}`)
const at = (t) => {
  const home = join(temp(t), 'home with space'); mkdirSync(home); const f = fakes(home); const env = { ...f.env }; delete env.CLAUDE_CONFIG_DIR; delete env.CODEX_HOME
  const run = (script, ...a) => { const r = spawnSync(process.execPath, [join(PACKAGE, script), ...a], { env, encoding: 'utf8' }); return { code: r.status, text: r.stdout + r.stderr } }
  return { home, env, run, read: (p) => readFileSync(join(home, p), 'utf8'), all: () => readdirSync(home, { recursive: true }).map(String).filter((p) => !/^(bin|answers|\.tstack)(\/|$)/.test(p)).sort() }
}
describe('install', { concurrency: 4 }, () => {
  test('into an empty home: doctor is clean, a second run changes nothing, and uninstall takes it all back', (t) => {
    const h = at(t); assert.equal(h.run('install.mjs', '--dry-run').code, 0); assert.deepEqual(h.all(), [], 'a dry run writes nothing')
    const r = h.run('install.mjs'); assert.equal(r.code, 0, r.text); assert.match(h.read('.claude/CLAUDE.md'), /tayler-mode/); assert.match(h.read('.codex/AGENTS.md'), /Codex/)
    const d = spawnSync(join(h.home, '.local/bin/tstack'), ['doctor'], { env: h.env, encoding: 'utf8' }); assert.equal(d.status, 0, d.stdout + d.stderr); assert.doesNotMatch(d.stdout, /BAD/)
    const before = h.all(); assert.equal(h.run('install.mjs').code, 0); assert.deepEqual(h.all(), before); assert.equal(h.read('.claude/CLAUDE.md').split('tstack:start').length, 2)
    assert.equal(h.run('uninstall.mjs').code, 0); assert.deepEqual(h.all().filter((p) => /\.(md|json|mjs|sh)$|bin\/tstack/.test(p)), [])
  })
  test('over an existing setup: keeps their words, their skills and their settings', (t) => {
    const h = at(t); const theirs = { env: { A: '1' }, statusLine: { type: 'command', command: 'mine' }, skillOverrides: { 'tr-spec': 'on' }, permissions: { allow: ['Read'] } }
    put(h.home, { '.claude/CLAUDE.md': '# Company rules\nBe kind.\n', '.claude/settings.json': JSON.stringify(theirs), '.claude/skills/tr-review/SKILL.md': 'their own', '.claude/agents/other.md': 'x' })
    const r = h.run('install.mjs'); assert.equal(r.code, 0); assert.match(r.text, /kept yours.*tr-review/); assert.equal(h.read('.claude/skills/tr-review/SKILL.md'), 'their own')
    const s = JSON.parse(h.read('.claude/settings.json')); assert.equal(s.statusLine.command, 'mine'); assert.equal(s.skillOverrides['tr-spec'], 'on'); assert.equal(s.env.A, '1'); assert.equal(s.env.CLAUDE_CODE_ENABLE_TODO_TOOLS, '1'); assert.match(h.read('.claude/CLAUDE.md'), /^# Company rules\nBe kind\.\n/)
    appendFileSync(join(h.home, '.claude/skills/tr-adr/SKILL.md'), 'my edit\n')
    const u = h.run('uninstall.mjs'); assert.match(u.text, /tr-adr\/SKILL\.md/); assert.deepEqual(JSON.parse(h.read('.claude/settings.json')), theirs); assert.equal(h.read('.claude/CLAUDE.md').trim(), '# Company rules\nBe kind.'); assert.equal(h.read('.claude/skills/tr-review/SKILL.md'), 'their own'); assert.equal(h.read('.claude/agents/other.md'), 'x')
  })
  test('an update keeps model choices and backs up an edited file', (t) => {
    const h = at(t); h.run('install.mjs'); appendFileSync(join(h.home, '.claude/rules/tstack-models.md'), 'mine: opus high\n'); appendFileSync(join(h.home, '.claude/skills/tstack/README.md'), 'edited\n')
    const r = h.run('install.mjs'); assert.match(r.text, /backed up/); assert.match(h.read('.claude/rules/tstack-models.md'), /mine: opus high/); assert.doesNotMatch(h.read('.claude/skills/tstack/README.md'), /edited/)
    const stamps = readdirSync(join(h.home, '.tstack/backup')); assert.ok(stamps.some((s) => existsSync(join(h.home, '.tstack/backup', s, '.claude/skills/tstack/README.md')) && /edited/.test(h.read(`.tstack/backup/${s}/.claude/skills/tstack/README.md`))))
  })
  test('a damaged package installs nothing, and a settings.json that is not JSON is left alone', (t) => {
    const h = at(t); const copy = join(h.home, '..', 'broken'); cpSync(PACKAGE, copy, { recursive: true }); appendFileSync(join(copy, 'plugin/README.md'), 'x')
    const r = spawnSync(process.execPath, [join(copy, 'install.mjs')], { env: h.env, encoding: 'utf8' }); assert.equal(r.status, 2); assert.match(r.stderr, /damaged/); assert.ok(!existsSync(join(h.home, '.claude')))
    put(h.home, { '.claude/settings.json': '{ // note\n}' }); assert.equal(h.run('install.mjs').code, 0); assert.equal(h.read('.claude/settings.json'), '{ // note\n}')
  })
  test('the package scan sees each kind of thing that must not ship', (t) => {
    const d = temp(t); assert.deepEqual(problems(PACKAGE), [])
    writeFileSync(join(d, 'a.md'), 'use ' + 'ps' + 'tack'); writeFileSync(join(d, 'b.md'), 'an up' + 'stack branch'); writeFileSync(join(d, 'c.md'), 'gh' + 'p_' + 'a'.repeat(36)); writeFileSync(join(d, 'd.md'), `by ${userInfo().username}`); writeFileSync(join(d, '.env'), 'A=1')
    assert.deepEqual(problems(d).map((p) => p.split(':')[0]).sort(), ['.env', 'a.md', 'c.md', 'd.md'])
  })
})
