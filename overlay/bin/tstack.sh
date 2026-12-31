#!/bin/sh
# Runs tstack with a Node it can find. A desktop app, or a session opened before Node was installed, has none on its
# PATH, so this looks in the usual places too. When there is none, a hook says so, since a check that is off must never
# look like one that passed.
here=$(CDPATH= cd -- "${0%/*}" && pwd)
if ! command -v node >/dev/null 2>&1; then
  newest=$(ls -d "$HOME"/.nvm/versions/node/*/bin "$HOME"/.local/share/fnm/node-versions/*/installation/bin "$HOME/Library/Application Support/fnm/node-versions"/*/installation/bin 2>/dev/null | sort -V | tail -1)
  places=${TSTACK_NODE_PLACES-"/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.local/node/bin:$HOME/.volta/bin:$newest:$HOME/.local/share/mise/shims:$HOME/.asdf/shims"}
  IFS=:
  for p in $places; do
    if [ -n "$p" ] && [ -x "$p/node" ]; then PATH="$p:$PATH"; export PATH; break; fi
  done
  unset IFS
fi
if command -v node >/dev/null 2>&1; then exec node "$here/tstack.mjs" "$@"; fi

if [ "$1" != hook ]; then echo 'tstack: Node was not found. Open a new terminal window and try again. If that does not help, install Node 20 or newer.' >&2; exit 2; fi
[ -n "$TSTACK_INNER" ] && exit 0
off='tstack: its checks are off in this session, because Node was not found. Quit this app, open a new terminal window and start it from there. If that does not help, install Node 20 or newer.'
case "$2" in
  start) printf '{"systemMessage":"%s","hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"tstack checks are off in this session, because Node was not found. Say so in your first answer, and say how to fix it. Until then, do not push to the main branch, do not merge, and do not call a code change proven."}}\n' "$off" ;;
  bash) case "$(cat)" in *'git push'* | *'gh pr merge'*) printf '{"systemMessage":"%s"}\n' "$off" ;; esac ;;
esac
exit 0
