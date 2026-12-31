import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** A problem the person can fix. Printed as one line, never as a stack trace. */
export class Stop extends Error { constructor(message, code = 2) { super(message); this.code = code } }

export const readJson = (path, otherwise) => {
  let text
  try { text = readFileSync(path, 'utf8') } catch { return otherwise }
  try { return JSON.parse(text) } catch (e) { throw new Stop(`${path} is not valid JSON: ${e.message}`) }
}

/** Written beside the file and moved into place, so a run that dies never leaves half a file. */
export const writeJson = (path, value) => {
  mkdirSync(dirname(path), { recursive: true })
  const next = `${path}.${process.pid}.tmp`
  writeFileSync(next, JSON.stringify(value, null, 2) + '\n'); renameSync(next, path)
}

export function out(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...options })
  return { ok: r.status === 0, status: r.status, text: r.stdout ?? '', err: r.stderr ?? '', missing: r.error?.code === 'ENOENT' }
}

export const has = (cmd) => !out(cmd, ['--version'], { timeout: 20_000 }).missing

const live = new Set()
const stopGroup = (child, signal) => { try { process.kill(-child.pid, signal) } catch { try { child.kill(signal) } catch { /* it has ended */ } } }
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { for (const c of live) stopGroup(c, 'SIGKILL'); process.exit(130) })

/**
 * Runs one program in a process group of its own and writes all it prints to a log. On a timeout the whole group stops.
 * NODE_TEST_CONTEXT goes, since a `node --test` that inherits it exits 0 even when a test fails.
 */
export function run(cmd, args, { cwd, env, input, log, minutes = 20, shell = false }) {
  return new Promise((done) => {
    mkdirSync(dirname(log), { recursive: true })
    const fd = openSync(log, 'w'); const started = Date.now(); let timedOut = false
    const child = spawn(cmd, args, { cwd, shell, detached: process.platform !== 'win32', env: { ...process.env, NODE_TEST_CONTEXT: undefined, ...env }, stdio: [input === undefined ? 'ignore' : 'pipe', fd, fd] })
    live.add(child)
    const timer = setTimeout(() => { timedOut = true; stopGroup(child, 'SIGTERM'); setTimeout(() => stopGroup(child, 'SIGKILL'), 5000).unref() }, minutes * 60_000)
    const end = (status) => {
      clearTimeout(timer); live.delete(child); closeSync(fd)
      if (timedOut) appendFileSync(log, `\n[tstack stopped this after ${minutes} minutes]\n`)
      done({ ok: status === 0 && !timedOut, status, timedOut, seconds: Math.round((Date.now() - started) / 1000), log })
    }
    child.on('error', (e) => { appendFileSync(log, `${e.message}\n`); end(127) })
    child.on('close', end)
    if (input !== undefined) { child.stdin.on('error', () => {}); child.stdin.end(input) }
  })
}

export const tail = (path, lines = 30) => { try { return readFileSync(path, 'utf8').trimEnd().split('\n').slice(-lines).join('\n') } catch { return '' } }

/** Path globs: ** crosses folders, * and ? stay inside one, {a,b} is either. */
export function glob(pattern) {
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '*' && pattern[i + 1] === '*') { i++; if (pattern[i + 1] === '/') { i++; re += '(?:.*/)?' } else re += '.*' }
    else if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else if (c === '{') re += '(?:'
    else if (c === '}') re += ')'
    else if (c === ',' && pattern.lastIndexOf('{', i) > pattern.lastIndexOf('}', i)) re += '|'
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}
export const matches = (path, globs) => globs.some((g) => glob(g).test(path))
