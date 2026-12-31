import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { version } from './setup.mjs'
import { Stop, out, readJson } from './sh.mjs'

const order = (a, b) => { const [x, y] = [a, b].map((v) => v.split('.').map(Number)); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] }

/** Fetches the newest package from its repository into a temporary folder and runs the installer in it. */
export function update(args, say) {
  const unknown = args.filter((a) => !['--check', '--fresh'].includes(a)); if (unknown.length) throw new Stop(`Unknown option ${unknown.join(' ')}. Use: tstack update [--check] [--fresh]`)
  const have = version(); const source = process.env.TSTACK_SOURCE ?? 'https://github.com/tayler-id/tstack'; const work = mkdtempSync(join(tmpdir(), 'tstack-update-'))
  try {
    const got = out('git', ['clone', '--quiet', '--depth', '1', source, join(work, 'repo')], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeout: 180_000 })
    if (!got.ok) throw new Stop(`Could not get tstack from ${source}. Nothing changed.\n${got.err.trim() || 'It took too long.'}`)
    const next = readJson(join(work, 'repo', 'plugin', 'plugin.json'), {}).version
    if (!/^\d+\.\d+\.\d+$/.test(next ?? '')) throw new Stop(`${source} holds no tstack version. Nothing changed.`)
    if (order(next, have) <= 0 && !args.includes('--fresh')) { say(`tstack ${have} is the newest.`); return 0 }
    if (args.includes('--check')) { say(`tstack ${next} is out, and you have ${have}. To get it: tstack update`); return 0 }
    const zip = out('unzip', ['-q', join(work, 'repo', 'release', `tstack-${next}.zip`), '-d', work])
    if (!zip.ok) throw new Stop(`Could not open the ${next} package. Nothing changed.\n${zip.missing ? 'unzip is not installed.' : zip.err.trim()}`)
    say(`Going from ${have} to ${next}`)
    const r = out(process.execPath, [join(work, `tstack-${next}`, 'install.mjs'), ...readJson(join(homedir(), '.tstack', 'manifest.json'), {}).options ?? []])
    say((r.text + r.err).trimEnd()); return r.ok ? 0 : 2
  } finally { rmSync(work, { recursive: true, force: true }) }
}
