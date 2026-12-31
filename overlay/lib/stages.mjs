import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, cpSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { JUDGE, REVIEW, ask, pick } from './ai.mjs'
import { find, holdBack, inPatch, rules, seen } from './private.mjs'
import { added, copyOf, features, git } from './repo.mjs'
import { Stop, matches, readJson, run, tail, writeJson } from './sh.mjs'

const PROMPTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'prompts')
const fill = (name, values) => readFileSync(join(PROMPTS, name), 'utf8').replace(/\{\{(\w+)\}\}/g, (_, k) => values[k] ?? '')
const quote = (path) => `'${path.replace(/'/g, `'\\''`)}'`
const DOCS = ['**/*.md', '**/*.mdx', '**/*.txt', '**/LICENSE*', '.github/**', 'docs/**']

// ---- Gates: the scan of the diff, then the repository's own commands ----

const SECRETS = [
  [/\bAKIA[0-9A-Z]{16}\b/, 'an AWS access key'], [/-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/, 'a private key'],
  [/\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{50,}\b/, 'a GitHub token'],
  [/\bsk-(?:ant|proj|live)-[A-Za-z0-9_-]{20,}/, 'an API key'], [/\bxox[abprs]-[A-Za-z0-9-]{20,}/, 'a Slack token'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, 'a Google key'], [/\b[sr]k_live_[A-Za-z0-9]{20,}/, 'a Stripe key'],
]
export function scan(change, config) {
  const block = []; const note = []
  for (const f of change.files) if (f.status !== 'D' && /(^|\/)\.env(\.(?!example|sample|template)[^/]*)?$/.test(f.path)) block.push(`${f.path}: an env file is in the change`)
  const { hits, unread } = inPatch(change.patch); block.push(...hits.map((h) => `${h}. Use made-up data`), ...find(change.messages).map((h) => `A commit message: looks like a ${h.name}. Use made-up data`))
  // A push sends every commit, so one that a later commit cleaned up still counts.
  if (!hits.length) block.push(...inPatch(change.history).hits.map((h) => `${h}, in an earlier commit on this branch. A later commit doesn't take it out of the history, so make the branch again without it`))
  if (unread.length) note.push(`tstack can't look for personal data in these files, which are not text: ${unread.join(', ')}`)
  const lines = added(change.patch)
  for (const l of lines) {
    const at = `${l.file}:${l.line}`
    for (const [re, what] of SECRETS) if (re.test(l.text)) block.push(`${at}: looks like ${what}`)
    if (/^(<{7} |>{7} |={7}$)/.test(l.text)) block.push(`${at}: a merge conflict marker`)
    if (matches(l.file, config.tests.globs)) {
      if (/\b(?:describe|it|test|context|suite)\.only\s*\(|\b(?:fdescribe|fit)\s*\(/.test(l.text)) block.push(`${at}: a focused test, which skips every other one`)
      if (/\b(?:describe|it|test)\.skip\s*\(|\bxit\s*\(|@pytest\.mark\.skip|\bt\.Skip\(/.test(l.text)) note.push(`${at}: a skipped test`)
    }
    if (/eslint-disable|@ts-ignore|@ts-expect-error|# type: ignore|#\s*noqa/.test(l.text)) note.push(`${at}: turns a check off`)
    if (/\b(?:TODO|FIXME|XXX)\b/.test(l.text)) note.push(`${at}: leaves a TODO`)
    if (/(?:password|passwd|secret|api_?key|token)["']?\s*[:=]\s*["'][^"'\s]{12,}["']/i.test(l.text)) note.push(`${at}: may hold a secret`)
  }
  const size = lines.length + change.patch.split('\n').filter((l) => /^-(?!--)/.test(l)).length
  if (size > config.sizeNote) note.push(`${size} changed lines, over ${config.sizeNote}. Split it if it holds more than one concern.`)
  return { block, note }
}

export async function gates({ repo, config, change, into, say }) {
  const { block, note } = scan(change, config)
  const problems = block.map((b) => `Scan: ${b}`)
  if (!config.gates.length) problems.push('No gate commands are set. Add the repository\'s typecheck, lint, test and build commands with: tstack gate add <name> "<command>"')
  for (const g of config.gates) {
    say(`  ${g.name}: ${g.run}`)
    const r = await run(g.run, [], { cwd: repo.top, shell: true, log: join(into, `gate-${g.name.replace(/\W+/g, '-')}.log`), minutes: g.minutes ?? 20, env: { CI: '1', TSTACK_INNER: '1' } })
    if (!r.ok) problems.push(`Gate ${g.name} failed (${r.timedOut ? 'timed out' : `exit ${r.status}`}). Log: ${r.log}\n${tail(r.log, 25)}`)
    const touched = git(repo.top, 'status', '--porcelain', '--untracked-files=no').trim()
    if (touched) { problems.push(`Gate ${g.name} changed tracked files, so what it checked is not what is committed. Commit or undo:\n${touched}`); break }
  }
  return { ok: problems.length === 0, problems, notes: note }
}

// ---- Prove: each new test fails without the change and passes with it ----

export async function prove({ repo, config, change, into, say }) {
  const tests = change.files.filter((f) => f.status !== 'D' && matches(f.path, config.tests.globs))
  const code = change.files.some((f) => !matches(f.path, config.tests.globs) && !matches(f.path, DOCS))
  if (!tests.length) return { ok: true, problems: [], notes: code ? ['The change adds or edits no test.'] : [], skipped: 'no test changed' }
  if (!config.tests.run) return { ok: false, notes: [], problems: ['Tests changed and tstack doesn\'t know how to run one file. Set it with: tstack set tests.run "<command> {files}"'] }
  const why = /^Passes-On-Base:\s*(\S.*)$/im.exec(change.messages)?.[1]
  const problems = []; const notes = []; const base = copyOf(repo, change.base, config)
  try {
    if (config.setup) {
      say(`  setting up a copy of the base: ${config.setup}`)
      const r = await run(config.setup, [], { cwd: base.dir, shell: true, log: join(into, 'prove-setup.log'), minutes: 20 })
      if (!r.ok) throw new Stop(`"${config.setup}" failed in the copy of the base, so no test was proven. Log: ${r.log}\n${tail(r.log)}`)
    }
    // Everything the change adds or edits under a test folder goes along, so a helper or fixture is not what fails.
    for (const f of change.files) if (f.status !== 'D' && (tests.includes(f) || /(^|\/)(tests?|__tests__|fixtures|spec|testdata)\//.test(f.path))) { mkdirSync(dirname(join(base.dir, f.path)), { recursive: true }); cpSync(join(repo.top, f.path), join(base.dir, f.path)) }
    for (const t of tests) {
      const cmd = config.tests.run.replaceAll('{files}', quote(t.path)); const id = t.path.replace(/\W+/g, '-')
      const [without, withIt] = await Promise.all([
        run(cmd, [], { cwd: base.dir, shell: true, log: join(into, `prove-${id}.base.log`), minutes: 10, env: { CI: '1', TSTACK_INNER: '1' } }),
        run(cmd, [], { cwd: repo.top, shell: true, log: join(into, `prove-${id}.head.log`), minutes: 10, env: { CI: '1', TSTACK_INNER: '1' } }),
      ])
      say(`  ${t.path}: ${without.ok ? 'passes' : 'fails'} without the change, ${withIt.ok ? 'passes' : 'fails'} with it`)
      if (!withIt.ok) problems.push(`${t.path} fails on your commit. Log: ${withIt.log}\n${tail(withIt.log, 20)}`)
      else if (without.timedOut) problems.push(`${t.path} timed out without the change, which proves nothing. Log: ${without.log}`)
      else if (without.ok && t.status === 'A' && !why) problems.push(`${t.path} is new and passes without your change, so it doesn't test it. Make it fail first, or say why it should pass in a commit line: Passes-On-Base: <why>`)
      else if (without.ok) notes.push(`${t.path} also passes without the change${why ? `. The author says: ${why}` : ''}`)
    }
  } finally { base.remove() }
  return { ok: problems.length === 0, problems, notes }
}

// ---- Review: another model reads the diff ----

export async function review({ repo, config, change, into, say, tool, reset, notes }) {
  const path = join(repo.dir, 'reviews.json'); const all = readJson(path, {}); const rounds = reset ? [] : all[change.branch] ?? []
  const last = rounds.at(-1)
  if (last?.print === change.print && last.blocking.length === 0) return { ok: true, problems: [], notes: last.notes, skipped: 'this exact diff already passed review' }
  const failed = rounds.filter((r) => r.blocking.length).length
  if (failed >= config.reviewer.maxRounds) throw new Stop(`Review has blocked this branch ${failed} times, the limit. Stop and show the user the open findings. They can start over with: tstack review --reset\n${last.blocking.map((b) => `- ${b.file}:${b.line} ${b.title}`).join('\n')}`, 3)
  const who = pick(tool ?? config.reviewer.tool, change.messages)
  writeFileSync(join(into, 'change.diff'), change.patch)
  const known = last && existsSync(join(repo.top, '.git')) && (() => { try { return git(repo.top, 'diff', last.head, change.head) } catch { return null } })()
  if (known) writeFileSync(join(into, 'since-last-round.diff'), known)
  say(`  ${who} is reading ${change.files.length} files`)
  const answer = await ask({
    ...config.reviewer, tool: who, schema: REVIEW, dir: repo.top, also: into, into, name: 'review',
    prompt: fill('review.md', {
      diff: join(into, 'change.diff'), base: change.base, head: change.head, messages: change.messages.trim(),
      notes: notes.length ? notes.map((n) => `- ${n}`).join('\n') : '- none',
      earlier: last?.blocking.length ? `This is round ${rounds.length + 1}. The last round blocked on these findings:\n${JSON.stringify(last.blocking, null, 1)}\n\nAnswer each one in "earlier", with the same title. List one that is not fixed as a blocking finding again. ${known ? `What changed since that round is in ${join(into, 'since-last-round.diff')}. ` : ''}Block on something new only when those later edits caused it, or when it loses data, opens a security hole or breaks the feature.` : 'This is the first round, so "earlier" is an empty list.',
    }),
  })
  const blocking = answer.findings.filter((f) => f.severity === 'blocking'); const small = [...seen(join(into, 'review.log')), ...answer.findings.filter((f) => f.severity === 'note').map((f) => `${f.file}:${f.line} ${f.title}. ${f.why}`)]
  writeJson(path, { ...all, [change.branch]: [...rounds, { at: new Date().toISOString(), by: who, head: change.head, print: change.print, blocking, notes: small }] })
  return { ok: blocking.length === 0, by: who, summary: answer.summary, notes: small, problems: blocking.map((f) => `${f.file}:${f.line} ${f.title}\n  Why: ${f.why}\n  Fix: ${f.fix}`) }
}

// ---- Verify: drive every feature the change touches, then have another model judge the evidence ----

const pictures = (dir) => existsSync(dir) ? readdirSync(dir, { recursive: true }).map((f) => join(dir, String(f))).filter((f) => /\.(png|jpe?g)$/i.test(f) && statSync(f).size < 5_000_000) : []

export async function verify({ repo, config, change, into, say, tool }) {
  const list = features(repo); const problems = []; const notes = []
  const code = change.files.filter((f) => !matches(f.path, DOCS) && !matches(f.path, config.tests.globs)).map((f) => f.path)
  const touched = list.filter((f) => change.files.some((c) => matches(c.path, f.paths)))
  const loose = code.filter((p) => !list.some((f) => matches(p, f.paths)))
  if (loose.length) (config.unmapped === 'block' ? problems : notes).push(`No feature covers these files, so nothing proves them:\n${loose.map((p) => `  ${p}`).join('\n')}\n  Build a check that drives the feature, then add it: tstack feature add --id <id> --title "<title>" --paths "<globs>" --proves "<what a user sees>" --check "<command>"`)
  if (!touched.length) return { ok: problems.length === 0, problems, notes, skipped: problems.length ? undefined : 'the change touches no feature' }
  const ran = []
  for (const f of touched) {
    if (!f.checks.length) { problems.push(`Feature ${f.id} has no check.`); continue }
    for (const [i, cmd] of f.checks.entries()) {
      if (config.requireSeenFailing && !f.seenFailing?.[cmd]) { problems.push(`Feature ${f.id}: nobody has watched this check fail: ${cmd}\n  Break what it guards, leave the break uncommitted, run: tstack feature seen-failing ${f.id}, then put the code back.`); continue }
      const evidence = join(into, 'evidence', f.id, String(i + 1)); mkdirSync(evidence, { recursive: true })
      const r = await run(cmd, [], { cwd: repo.top, shell: true, log: join(evidence, 'output.log'), minutes: f.minutes ?? 15, env: { TSTACK_EVIDENCE: evidence, TSTACK_INNER: '1' } })
      say(`  ${f.id}: ${r.ok ? 'passed' : 'FAILED'} in ${r.seconds}s: ${cmd}`)
      ran.push({ feature: f.id, command: cmd, exit: r.status, evidence })
      if (!r.ok) problems.push(`Feature ${f.id}: its check failed (${r.timedOut ? 'timed out' : `exit ${r.status}`}): ${cmd}\n  Log: ${r.log}\n${tail(r.log, 20)}`)
    }
  }
  const after = git(repo.top, 'status', '--porcelain', '--untracked-files=no').trim()
  if (after) problems.push(`The checks changed tracked files:\n${after}`)
  if (problems.length) return { ok: false, problems, notes }
  const who = pick(tool ?? config.judge.tool, change.messages)
  writeFileSync(join(into, 'change.diff'), change.patch)
  const aside = join(repo.dir, 'held', basename(into)); const held = rules().pictures ? 0 : holdBack(join(into, 'evidence'), aside)
  if (held) { notes.push(`${held} screenshot(s) or other file(s) were held back from the judge, since tstack can't look inside them: ${aside}`); say(`  ${notes.at(-1)}`) }
  say(`  ${who} is judging the evidence`)
  const answer = await ask({
    ...config.judge, tool: who, schema: JUDGE, dir: repo.top, also: into, into, name: 'judge', images: pictures(join(into, 'evidence')).slice(0, 8),
    prompt: fill('judge.md', { diff: join(into, 'change.diff'), messages: change.messages.trim(), evidence: join(into, 'evidence'), held: held ? 'The checks also saved pictures or other files that were held back, because they could show personal data. Judge from the text, and don\'t go looking for them.' : '', features: JSON.stringify(touched.map(({ id, title, proves, checks }) => ({ id, title, proves, checks })), null, 1), ran: JSON.stringify(ran, null, 1) }),
  })
  for (const w of seen(join(into, 'judge.log'))) { notes.push(w); say(`  ${w}`) }
  for (const f of touched) {
    const v = answer.features.find((a) => a.id === f.id)
    if (!v) problems.push(`Feature ${f.id}: the judge gave no verdict.`)
    else if (v.verdict !== 'works') problems.push(`Feature ${f.id} is ${v.verdict}. ${v.gap}\n  Evidence: ${v.evidence}`)
    else notes.push(`${f.id} works. ${v.evidence}`)
  }
  return { ok: problems.length === 0, by: who, summary: answer.summary, problems, notes }
}
