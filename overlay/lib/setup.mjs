import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { codexReady } from './ai.mjs'
import { DEFAULTS, findBase, hide } from './repo.mjs'
import { PRIVATE, rules } from './private.mjs'
import { out, readJson, writeJson } from './sh.mjs'

export const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..')
export const version = () => readJson(join(PLUGIN, 'plugin.json'), {}).version

/** Reads the repository for its own check commands. It proposes, and the agent corrects what it got wrong. */
export function detect(top) {
  const gates = []; let test = null; const at = (f) => existsSync(join(top, f)); const add = (name, run) => gates.push({ name, run })
  if (at('package.json')) {
    const pkg = readJson(join(top, 'package.json'), {}); const s = pkg.scripts ?? {}; const deps = { ...pkg.dependencies, ...pkg.devDependencies }
    const pm = at('pnpm-lock.yaml') ? 'pnpm' : at('yarn.lock') ? 'yarn' : at('bun.lock') || at('bun.lockb') ? 'bun' : 'npm'
    const exec = { pnpm: 'pnpm exec', yarn: 'yarn', bun: 'bunx', npm: 'npx --no-install' }[pm]
    const first = (names) => names.find((n) => s[n])
    const typecheck = first(['typecheck', 'type-check', 'check-types', 'tsc'])
    if (typecheck) add('typecheck', `${pm} run ${typecheck}`); else if (at('tsconfig.json') && deps.typescript) add('typecheck', `${exec} tsc --noEmit`)
    if (s.lint) add('lint', `${pm} run lint`)
    if (s.test && !/no test specified/.test(s.test) && !/watch/.test(s.test)) add('test', `${pm} run test`)
    if (s.build) add('build', `${pm} run build`)
    test = deps.vitest ? `${exec} vitest run {files}` : deps.jest ? `${exec} jest --runTestsByPath {files}` : deps['@playwright/test'] ? `${exec} playwright test {files}` : /node --test/.test(s.test ?? '') ? 'node --test {files}' : /bun test/.test(s.test ?? '') ? 'bun test {files}' : null
  }
  if (at('pyproject.toml') || at('setup.cfg') || at('pytest.ini')) {
    const text = ['pyproject.toml', 'setup.cfg', 'pytest.ini'].map((f) => at(f) ? readFileSync(join(top, f), 'utf8') : '').join('\n')
    const via = at('uv.lock') ? 'uv run ' : at('poetry.lock') ? 'poetry run ' : ''
    if (/ruff/.test(text)) add('ruff', `${via}ruff check .`)
    if (/mypy/.test(text)) add('mypy', `${via}mypy .`)
    if (/pyright/.test(text)) add('pyright', `${via}pyright`)
    if (/pytest/.test(text)) { add('pytest', `${via}pytest -q`); test ??= `${via}pytest -q {files}` }
  }
  if (at('go.mod')) { add('go vet', 'go vet ./...'); add('go test', 'go test ./...'); test ??= 'go test $(dirname {files} | sed "s|^|./|")' }
  if (at('Cargo.toml')) { add('clippy', 'cargo clippy --all-targets -- -D warnings'); add('cargo test', 'cargo test') }
  return { gates, test }
}

export function init(repo, base) {
  if (existsSync(repo.config)) { hide(repo); return { made: false } }
  const found = detect(repo.top); const config = { ...DEFAULTS, base: base ?? findBase(repo.top), gates: found.gates, tests: { ...DEFAULTS.tests, run: found.test } }
  const hidden = hide(repo)
  writeJson(repo.config, config); if (!existsSync(repo.features)) writeJson(repo.features, { features: [] })
  return { made: true, config, hidden }
}

const POLICY = process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode/managed-settings.json' : '/etc/claude-code/managed-settings.json'
const atLeast = (v, major) => Number(/(\d+)/.exec(v)?.[1] ?? 0) >= major

/** What this machine has and lacks. `bad` stops tstack from working, `warn` costs one feature. */
export function doctor() {
  const claude = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')); const lines = []
  const add = (level, name, text) => lines.push({ level, name, text })
  add(atLeast(process.versions.node, 20) ? 'ok' : 'bad', 'Node', `${process.versions.node}${atLeast(process.versions.node, 20) ? '' : '. tstack needs 20 or newer.'}`)
  const g = out('git', ['--version']); add(g.ok ? 'ok' : 'bad', 'git', g.ok ? g.text.trim() : 'not installed')
  const c = out('claude', ['--version'], { timeout: 30_000 }); add(c.ok ? 'ok' : 'bad', 'Claude Code', c.ok ? c.text.trim() : 'not on the PATH')
  const x = codexReady(); add(!x.ok ? 'bad' : x.signedIn ? 'ok' : 'warn', 'Codex', x.ok ? `${x.version}${x.signedIn ? ', signed in' : `. ${x.why}`}` : x.why)
  if (x.ok) {
    let toml = ''; try { toml = readFileSync(join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'config.toml'), 'utf8') } catch { /* Codex has no settings yet */ }
    const on = toml.includes('[plugins."tstack@tstack"]'); add(on ? 'ok' : 'warn', 'Codex plugin', on ? 'tstack@tstack. If Codex says "Hooks need review" when it starts, choose "Trust all and continue".' : 'tstack is not in Codex. Run: node install.mjs')
  }
  const here = join(claude, 'skills', 'tstack'); const manifest = readJson(join(here, '.claude-plugin', 'plugin.json'), null)
  add(manifest ? 'ok' : 'bad', 'Plugin', manifest ? `tstack ${manifest.version} at ${here}` : `not at ${here}. Run: node install.mjs`)
  if (manifest) {
    const missing = ['skills/tayler-mode/SKILL.md', 'skills/local-verify/SKILL.md', 'agents/tayler-agent.md', 'hooks/hooks.json', 'docs/harness/claude-code.md'].filter((f) => !existsSync(join(here, f)))
    const skills = readdirSync(join(here, 'skills')).filter((d) => existsSync(join(here, 'skills', d, 'SKILL.md'))).length
    add(missing.length ? 'bad' : 'ok', 'Skills', missing.length ? `missing ${missing.join(', ')}. Install again.` : `${skills} in the plugin`)
  }
  add(existsSync(join(claude, 'rules', 'tstack-models.md')) ? 'ok' : 'warn', 'Model choices', existsSync(join(claude, 'rules', 'tstack-models.md')) ? 'rules/tstack-models.md' : 'no rules/tstack-models.md, so each role uses its default')
  try {
    const own = rules(); const names = own.patterns.map((p) => p.name).join(', '); add('ok', 'Personal data', `looks for: ${names}. ${existsSync(PRIVATE) ? `Screenshots ${own.pictures ? 'go to the reviewer' : 'stay on this machine'}` : `Add this company's own formats in ${PRIVATE}`}`)
  } catch (e) { add('bad', 'Personal data', e.message) }
  const cli = out('/bin/sh', ['-c', 'command -v tstack']); add(cli.ok ? 'ok' : 'warn', 'Command', cli.ok ? cli.text.trim() : `tstack is not on the PATH. Add ~/.local/bin to it, or run: node ${join(here, 'bin', 'tstack.mjs')}`)
  const policy = readJson(POLICY, null)
  if (policy?.allowManagedHooksOnly || policy?.disableAllHooks) add('warn', 'Company policy', 'turns off personal hooks, so nothing reminds a session to verify. The skills still say to.')
  else add('ok', 'Company policy', policy ? 'found, and it allows personal hooks' : 'none on this machine')
  const user = readJson(join(claude, 'settings.json'), {}); if (user.disableAllHooks) add('warn', 'Settings', 'disableAllHooks is on in settings.json')
  add('ok', 'Optional', ['bun', 'java', 'jq', 'gh'].map((t) => `${t} ${out('/bin/sh', ['-c', `command -v ${t}`]).ok ? 'yes' : 'no'}`).join(', ') + '. Bun runs the PR watcher, Java the statechart checker, jq the status line.')
  return lines
}
