import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { Stop, readJson } from './sh.mjs'

/** This machine's own patterns for personal data. They stay out of every repository, since a format can be private too. */
export const PRIVATE = join(homedir(), '.tstack', 'private-data.json')
// 000, 666 and 900 to 999 are never issued as a first group, so a made-up number can start with one of them.
const SSN = { name: 'Social Security number', match: /\b(?!000|666|9)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/gi }

export function rules() {
  if (!existsSync(PRIVATE)) return { patterns: [SSN], pictures: true }
  const no = (why) => { throw new Stop(`${PRIVATE} ${why}. Nothing was checked and nothing was sent.`) }
  const saved = readJson(PRIVATE, null)
  if (!Array.isArray(saved?.patterns) || !saved.patterns.length) no('has no list called "patterns", or can\'t be read')
  const patterns = saved.patterns.map(({ name, match, allow }) => {
    if (typeof name !== 'string' || !name || typeof match !== 'string') no('needs a "name" and a "match" in each pattern')
    try {
      const p = { name, match: new RegExp(match, 'gi'), allow: allow === undefined ? null : new RegExp(`^(?:${allow})$`, 'i') }
      if (new RegExp(match, 'i').test('')) no(`has a "match" for ${name} that matches everything`)
      return p
    } catch (e) { if (e instanceof Stop) throw e; return no(`has a pattern for ${name} that isn't a regular expression`) }
  })
  return { patterns: [...patterns.some((p) => p.name === SSN.name) ? [] : [SSN], ...patterns], pictures: saved.pictures === true }
}

const found = (text, p) => [...text.matchAll(p.match)].filter((m) => !p.allow?.test(m[0]))

/** The line number and kind of each piece of personal data in a text. Never the value. */
export const find = (text, r = rules()) => text.split('\n').flatMap((l, i) => r.patterns.filter((p) => found(l, p).length).map((p) => ({ line: i + 1, name: p.name })))

/** The same text with each value taken out, for anything printed or saved. */
export function mask(text) {
  let r; try { r = rules() } catch { return text } // The command that needs the rules reports what is wrong with them.
  for (const p of r.patterns) text = text.replace(p.match, (m) => p.allow?.test(m) ? m : `[${p.name} hidden]`)
  return text
}

/** Personal data anywhere in a diff, unchanged and removed lines included, since the reviewer reads those too. */
export function inPatch(patch, r = rules()) {
  const hits = []; const unread = []; let file = ''; let a = 0; let b = 0; let hunk = false
  for (const l of patch.split('\n')) {
    const see = (at, text, more = '') => { for (const h of find(text, r)) hits.push(`${at}: looks like a ${h.name}${more}`) }
    if (l.startsWith('diff --git ')) { hunk = false; file = ''; see('A file name', l); continue }
    if (!hunk && /^(---|\+\+\+) /.test(l)) { if (!l.endsWith('/dev/null')) file = l.slice(4).replace(/^"?[ab]\//, '').replace(/"?\t?$/, ''); continue }
    if (!hunk && l.startsWith('Binary files ')) { unread.push(l.slice(13).replace(/ differ$/, '').split(' and ').map((f) => f.replace(/^"?[ab]\//, '')).find((f) => f !== '/dev/null') ?? l); continue }
    const at = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l)
    if (at) { a = Number(at[1]); b = Number(at[2]); hunk = true; see(`${file}:${b}`, l); continue }
    if (!hunk) continue
    if (l[0] === '-') see(`${file}:${a++}`, l.slice(1), ', in a line this change removed')
    else if (l[0] === '+') see(`${file}:${b++}`, l.slice(1))
    else if (l[0] === ' ') { see(`${file}:${b++}`, l.slice(1)); a++ }
  }
  return { hits, unread }
}

const walk = (d) => existsSync(d) ? readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(join(d, e.name)) : e.isFile() ? [join(d, e.name)] : []) : []
const binary = (path) => /\.(png|jpe?g|gif|webp|pdf|zip|mp4|webm|mov)$/i.test(path) || readFileSync(path).subarray(0, 8000).includes(0)

/** Looks at a question and at each file in the folder that goes with it. Throws before anything reaches a model. */
export function guard(prompt, folder) {
  const r = rules(); const hits = find(prompt, r).map((h) => `the question, line ${h.line}: looks like a ${h.name}`)
  // An earlier stage's own log and answer hold only what that model was already shown. `seen` reports on those.
  for (const f of walk(folder)) if (!/^(review|judge)\.(log|answer|prompt\.md|schema\.json)$/.test(relative(folder, f)) && !binary(f)) for (const h of find(readFileSync(f, 'utf8'), r)) hits.push(`${f}:${h.line}: looks like a ${h.name}`)
  if (hits.length) throw new Stop(`This may hold a real person's data, so nothing was sent to a model:\n${hits.slice(0, 10).map((h) => `  ${h}`).join('\n')}${hits.length > 10 ? `\n  and ${hits.length - 10} more` : ''}\nPut made-up data there and run it again. If you think it is not personal data, the user decides.`, 3)
}

/** What a model came across while it read the repository by itself, which nothing here can stop. */
export function seen(log) {
  const names = existsSync(log) ? [...new Set(find(readFileSync(log, 'utf8')).map((h) => h.name))] : []
  return names.length ? [`WARNING: the reviewer read something in this repository that looks like a ${names.join(' and a ')}. Tell the user. The lines are in ${log}`] : []
}

/** Moves pictures and other files we can't read as text out of the folder a model opens. The person can still look at them. */
export function holdBack(evidence, to) {
  const held = walk(evidence).filter(binary)
  for (const f of held) { const next = join(to, relative(evidence, f)); mkdirSync(dirname(next), { recursive: true }); renameSync(f, next) }
  return held.length
}
