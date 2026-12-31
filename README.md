# tstack

Tayler's agent workflows, renamed, set to run on one machine with no CI, and packed to move to another machine.

- `release/tstack-1.3.0.zip` is what you carry over. `START-HERE.md` inside it is for you, and `AGENT-GUIDE.md` is for the agent there.
- `upstream/` is the public release tstack is built from, untouched. It isn't in this repository. `upstream.lock.json` names its source and commit, and pins each file by hash.
- `overlay/` holds the files written for tstack, the `tstack` command among them. `build/edits.mjs` holds each hand edit to an upstream page.
- `home/` holds the other skills, agents, rules and settings that go beside the plugin.
- `plugin/` is built. Change `overlay/`, `build/edits.mjs` or `home/`, never `plugin/`.

```sh
node build/pack.mjs          # build, scan, zip
node --test test/*.test.mjs  # about a minute, with a stand-in Codex, plus one test that asks the real one what it loads
```

To only install tstack, unzip the file in `release/` and run `node install.mjs`. It sets up Claude Code, and Codex when that is on the machine. For Codex alone:

```sh
codex plugin marketplace add tayler-id/tstack
codex plugin add tstack@tstack
```

 Building needs `upstream/` in place, and the install tests need a build first.

To take a newer upstream release, replace `upstream/plugin`, update `upstream.lock.json`, and run the build. It stops at each hand edit whose text upstream has changed, and writes nothing until all of them fit.

## License

MIT. The notices of the work it is built from are in `plugin/LICENSE` and `THIRD-PARTY-NOTICES.md`, and each copy has to keep them.
