#!/usr/bin/env node
// Builds the plugin, gathers what ships, scans it, and writes release/tstack-<version>.zip. The upstream copy and the
// build scripts stay here, since they hold the old names.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { VERSION } from './edits.mjs'

const ROOT = join(fileURLToPath(import.meta.url), '..', '..'); const NAME = `tstack-${VERSION}`; const OUT = join(ROOT, 'release', NAME)
const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)])
export const SECRET = /AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{30,}|sk-(?:ant|proj|live)-[\w-]{16,}|xox[abprs]-[\w-]{16,}|AIza[\w-]{35}/
// Names of people, projects and hosts that must not ship, one regular expression a line. The list is private too, so git
// ignores it.
const LIST = join(ROOT, 'build', 'private-names.txt')
const own = existsSync(LIST) ? readFileSync(LIST, 'utf8').split('\n').filter(Boolean) : []
const PRIVATE = new RegExp([userInfo().username, homedir(), ...own].join('|'), 'i')
const BRAND = /(^|[^a-z])pstack|poteto|potato/i

/** Every problem in a folder about to ship. */
export function problems(dir) {
  const bad = []
  for (const path of walk(dir)) {
    const f = relative(dir, path); const text = readFileSync(path, 'utf8')
    if (/\.DS_Store|__pycache__|\.pyc$|(^|\/)\.env/.test(f)) bad.push(`${f}: does not belong in a package`)
    if (SECRET.test(text)) bad.push(`${f}: looks like it holds a secret`)
    if (PRIVATE.test(text)) bad.push(`${f}: private name: ${text.match(PRIVATE)[0]}`)
    if (!/(^|\/)LICENSE$/.test(f) && (BRAND.test(text) || BRAND.test(f))) bad.push(`${f}: old brand`)
  }
  return bad
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  execFileSync(process.execPath, [join(ROOT, 'build', 'build.mjs')], { stdio: 'inherit' })
  rmSync(OUT, { recursive: true, force: true }); mkdirSync(OUT, { recursive: true })
  for (const p of ['.agents', 'plugin', 'home', 'install.mjs', 'uninstall.mjs', 'START-HERE.md', 'THIRD-PARTY-NOTICES.md']) cpSync(join(ROOT, p), join(OUT, p), { recursive: true, filter: (s) => !/\.DS_Store$|__pycache__/.test(s) })
  cpSync(join(OUT, 'plugin', 'docs', 'AGENT-GUIDE.md'), join(OUT, 'AGENT-GUIDE.md'))
  const files = walk(OUT).map((f) => relative(OUT, f)).sort()
  writeFileSync(join(OUT, 'SHA256SUMS'), files.map((f) => `${createHash('sha256').update(readFileSync(join(OUT, f))).digest('hex')}  ${f}`).join('\n') + '\n')
  if (!own.length) console.warn('build/private-names.txt is missing, so only your user name and home folder are looked for.')
  const bad = problems(OUT)
  for (const f of ['START-HERE.md', 'README.md']) if (!readFileSync(join(ROOT, f), 'utf8').includes(NAME)) bad.push(`${f}: does not name ${NAME}`)
  if (bad.length) { console.error(bad.join('\n')); console.error(`\n${bad.length} problem(s). No zip was made.`); process.exit(1) }
  const zip = join(ROOT, 'release', `${NAME}.zip`); if (existsSync(zip)) rmSync(zip)
  execFileSync('zip', ['-qrX', zip, NAME], { cwd: join(ROOT, 'release') })
  console.log(`${relative(ROOT, zip)}: ${files.length + 1} files, ${Math.round(statSync(zip).size / 1024)} KB, sha256 ${createHash('sha256').update(readFileSync(zip)).digest('hex')}`)
}
