// Points the bundled tr-* skills at the names they are installed under. Checks each file before it is written.
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
const HOME = join(fileURLToPath(import.meta.url), '..', '..', 'home')
const NAMES = { 'spec-driven-development': 'tr-spec', 'planning-and-task-breakdown': 'tr-plan', 'incremental-implementation': 'tr-slice', 'test-driven-development': 'tr-tdd', 'debugging-and-error-recovery': 'tr-debug', 'context-engineering': 'tr-context', 'code-review-and-quality': 'tr-review', 'security-and-hardening': 'tr-harden', 'performance-optimization': 'tr-perf', 'git-workflow-and-versioning': 'tr-git', 'idea-refine': 'tr-refine', 'interview-me': 'tr-interview', 'doubt-driven-development': 'tr-doubt', 'source-driven-development': 'tr-sources', 'frontend-ui-engineering': 'tr-frontend', 'api-and-interface-design': 'tr-api-design', 'browser-testing-with-devtools': 'tr-browser-test', 'ci-cd-and-automation': 'tr-ci', 'deprecation-and-migration': 'tr-migrate', 'documentation-and-adrs': 'tr-adr', 'shipping-and-launch': 'tr-ship', 'code-simplification': 'tr-simplify', 'using-agent-skills': 'tr-skills' }
const RE = new RegExp(`(?<![\\w-])(${Object.keys(NAMES).join('|')})(?![\\w-]|\\.sh)`, 'g')
let files = 0; let count = 0
for (const f of readdirSync(HOME, { recursive: true }).map(String).filter((f) => /\.(md|sh)$/.test(f) && statSync(join(HOME, f)).isFile())) {
  const before = readFileSync(join(HOME, f), 'utf8'); let n = 0
  const after = before.replace(RE, (m) => { n++; return NAMES[m] })
  if (!n) continue
  // Undoing it must give the first text back, and nothing but the names may have moved.
  if (after.split('\n').length !== before.split('\n').length) throw new Error(`${f}: lines changed`)
  const parts = before.split(RE); let rebuilt = parts[0]; for (let i = 1; i < parts.length; i += 2) rebuilt += NAMES[parts[i]] + parts[i + 1]
  if (rebuilt !== after || after.includes('\uFFFD') !== before.includes('\uFFFD')) throw new Error(`${f}: more than the names changed`)
  if (process.argv.includes('--write')) writeFileSync(join(HOME, f), after)
  files++; count += n
}
console.log(`${count} names in ${files} files${process.argv.includes('--write') ? ', written' : ' would change'}`)
