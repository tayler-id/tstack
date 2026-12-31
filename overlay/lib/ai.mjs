import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { guard } from './private.mjs'
import { Stop, out, run, tail } from './sh.mjs'

const helps = new Map()
/** Codex and Claude rename flags between versions, so a flag is passed only when this machine's version lists it. */
const takes = (cmd, args, flag) => {
  const key = [cmd, ...args].join(' ')
  if (!helps.has(key)) { const r = out(cmd, [...args, '--help'], { timeout: 30_000 }); helps.set(key, r.text + r.err) }
  return helps.get(key).includes(flag)
}

export function codexReady() {
  const v = out('codex', ['--version'], { timeout: 30_000 })
  if (v.missing) return { ok: false, why: 'Codex is not installed on this machine.' }
  const s = out('codex', ['login', 'status'], { timeout: 30_000 })
  // A company can point Codex at its own provider, where nobody logs in, so this is a warning for doctor and not a refusal.
  return { ok: true, version: v.text.trim(), signedIn: s.ok, why: s.ok ? '' : 'Codex says it is not signed in. Run: codex login' }
}

/** Codex reviews unless Codex wrote some of the change, since no model should judge its own work. */
export function pick(tool, messages) {
  if (tool !== 'auto') return tool
  const authors = [...messages.matchAll(/^co-authored-by:\s*(.*)$/gim)].map((m) => m[1])
  return authors.some((a) => /codex|gpt|openai/i.test(a)) ? 'claude' : 'codex'
}

/**
 * Asks a model one question, read-only, and gives back its answer: text, or an object when a schema is given.
 * `dir` is what it may read, and `also` a second folder holding the diff and the evidence.
 */
export async function ask({ tool, model, effort, minutes, prompt, schema, dir, also, images = [], into, name }) {
  guard(prompt, into)
  const log = join(into, `${name}.log`); const answer = join(into, `${name}.answer`); const schemaFile = join(into, `${name}.schema.json`)
  writeFileSync(join(into, `${name}.prompt.md`), prompt)
  if (schema) writeFileSync(schemaFile, JSON.stringify(schema))
  let r; let text
  if (tool === 'codex') {
    const ready = codexReady()
    if (!ready.ok) throw new Stop(`${ready.why} Install it, or name the other reviewer for this run with --reviewer claude.`)
    const has = (f) => takes('codex', ['exec'], f)
    const args = ['exec', '--sandbox', 'read-only', '-C', dir, '--skip-git-repo-check', '-o', answer]
    if (has('--color')) args.push('--color', 'never')
    if (has('--ephemeral')) args.push('--ephemeral')
    if (schema) args.push('--output-schema', schemaFile)
    if (model) args.push('-m', model)
    if (effort) args.push(...(has('--effort') ? ['--effort', effort] : ['-c', `model_reasoning_effort="${effort}"`]))
    for (const i of images) args.push(`--image=${i}`)
    r = await run('codex', [...args, '-'], { cwd: dir, input: prompt, log, minutes, env: { TSTACK_INNER: '1' } })
    try { text = readFileSync(answer, 'utf8') } catch { text = '' }
  } else if (tool === 'claude') {
    if (out('claude', ['--version'], { timeout: 30_000 }).missing) throw new Stop('Claude Code is not on the PATH.')
    const args = ['-p', '--output-format', 'json', '--tools', 'Read,Grep,Glob', '--allowedTools', 'Read,Grep,Glob', '--add-dir', also ?? dir]
    if (takes('claude', [], '--no-session-persistence')) args.push('--no-session-persistence')
    if (schema) args.push('--json-schema', JSON.stringify(schema))
    if (model) args.push('--model', model)
    if (effort) args.push('--effort', effort)
    r = await run('claude', args, { cwd: dir, input: prompt, log, minutes, env: { TSTACK_INNER: '1' } })
    try {
      const line = readFileSync(log, 'utf8').split('\n').findLast((l) => l.startsWith('{') && l.includes('"result"'))
      const reply = JSON.parse(line)
      if (reply.is_error) r.ok = false
      text = schema && reply.structured_output ? JSON.stringify(reply.structured_output) : reply.result ?? ''
    } catch { text = '' }
    writeFileSync(answer, text)
  } else throw new Stop(`No reviewer is called ${tool}. Use codex or claude.`)

  if (!r.ok || !text.trim()) throw new Stop(`${tool} gave no answer (${r.timedOut ? `stopped after ${minutes} minutes` : `exit ${r.status}`}). This judged nothing. The end of its log, ${log}:\n${tail(log, 12)}`)
  if (!schema) return text
  try { return JSON.parse(text.trim().replace(/^```(?:json)?\n?|\n?```$/g, '')) } catch { throw new Stop(`${tool} answered in a shape tstack can't read. This judged nothing. See ${answer}`) }
}

const object = (properties) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties })
const text = { type: 'string' }
export const REVIEW = object({
  summary: text,
  findings: { type: 'array', items: object({ severity: { type: 'string', enum: ['blocking', 'note'] }, file: text, line: { type: 'integer' }, title: text, why: text, fix: text }) },
  earlier: { type: 'array', items: object({ title: text, fixed: { type: 'boolean' }, why: text }) },
})
export const JUDGE = object({
  summary: text,
  features: { type: 'array', items: object({ id: text, verdict: { type: 'string', enum: ['works', 'broken', 'unproven'] }, evidence: text, gap: text }) },
})
