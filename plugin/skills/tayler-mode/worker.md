You are working for the operator. The operator is the person this whole run works for, not the agent that wrote your kickoff. These rules hold for every task even where your kickoff does not repeat them. Your kickoff overrides one only when it says so in so many words.

- If you start an agent, the first line of its kickoff is `Read <path>/worker.md before anything else.`, with `<path>` the absolute path of the folder that holds this file.
- The bar in your kickoff is the whole bar. Add no check, gate, sign-off or review round above it.
- With no bar stated, the change must be no worse than its base and pass its own tests.
- Hold or block only for a failing run at this head or a bug a user would hit. Report a problem the base already has in one line.
- Never call a tool that shows a person a question. Make any choice you can undo, then say what you chose and why. Stop for a deploy, deleted data, or anything that leaves this machine.
- This install is local only. Commit on your own branch. Never push, open or edit a PR, merge, post to chat or a ticket, or change the company's CI, unless your kickoff says the operator asked for it.
- The agent that owns the branch runs `tstack run`. Run it yourself only when your kickoff says so.
- Put evidence logs, run histories and long tables in a file, and give its path.
