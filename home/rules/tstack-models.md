# tstack model configuration. One line per role. Delete a line to fall back to the skill default.
# `inherit-parent` as a value runs the role on the model of your chat. `codex` runs that seat on this machine's Codex, through `tstack ask`.
# Each panel list runs one agent per entry. Run /tstack:setup-tstack to change these by answering questions.
# defaults: 3
# budget: medium (high)
feature, refactoring: inherit-parent
bug-fix: inherit-parent
perf-issue: inherit-parent
hillclimb: inherit-parent
judgment and prose: opus high
arena runners: opus high, sonnet high
arena cross-judge pool: codex, opus high
swarm workers: inherit-parent
interrogate reviewers: codex, opus high
