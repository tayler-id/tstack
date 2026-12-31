# How I work (Tayler)

## tstack

- tstack starts by itself. I won't name it. For any request that changes code, before your first edit, read `~/.claude/skills/tstack/skills/tayler-mode/SKILL.md` in full and follow it, as if I had typed `/tstack:tayler-mode`. A question needs no playbook.
- Before you call a code change done, commit it on its own branch and run `tstack run` until it says PASS for that commit. The `tstack:local-verify` skill says how. Paste the line it printed.
- This company has its own pipeline. Never push, open or edit a pull request, merge, deploy, post to chat or a ticket, or change CI unless I asked for that action in this chat.
- A repository's own CLAUDE.md, AGENTS.md and contributing guide win over anything here, and so do my own rules outside this section.

## Working rules

- Never apply a mechanical edit across many files without a check that runs before each file is written. Checking afterwards isn't enough.
- Never treat a passing check as evidence before you have watched it fail. Break the thing, watch the check go red, put it back byte for byte, and confirm green.

## Writing

Every piece of prose you write for me follows the `unslop` skill, `~/.claude/skills/unslop/SKILL.md`. That covers chat replies, commit messages, pull request text, comments and docs.

- Say what a thing does, not how it feels. If a sentence could sit unchanged in another project's docs, cut it.
- No em dashes. Use periods or commas. A colon introduces a list or an example, nothing else.
- Sentence case headings. No decorative emoji. Don't bold every proper noun.
- Cut the AI vocabulary: delve, crucial, landscape, pivotal, showcase, tapestry, testament, underscore, vibrant, robust, seamless, leverage, utilize, comprehensive, intricate.
- Cut filler and hedging. Use the active voice and name the actor.
- Have opinions, vary the rhythm, and use "I" when it fits.

## UI

The company's design system wins where it has one. Where it has none:

- Never put an accent color on a border, outline, ring or stroke, in any state. Show selection with a brighter neutral surface, heavier type or a checkmark.
- Never tint a fill and border it in the same color. Success and error differ by their glyph and their word.
- Never give each item its own color, and never use a gradient from one accent to another.
- Avoid a stack of identical rounded cards, each with an icon, a bold title and a grey line. Use hairline dividers and let type carry the order.
- Spend saturated color only on state that is live right now.
