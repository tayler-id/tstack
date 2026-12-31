#!/bin/bash
# Claude Code status line: model name + context token usage.

input=$(cat)

model=$(echo "$input" | jq -r '
  (.model.display_name // "") as $d
  | (.model.id // "") as $i
  | if $d != "" then $d
    elif $i != "" then $i
    else "unknown"
    end
')
tokens=$(echo "$input" | jq -r '.context_window.total_input_tokens // empty')
used_pct=$(echo "$input" | jq -r '.context_window.used_percentage // empty')

dim='\033[2m'
reset='\033[0m'

out="${dim}${model}${reset}"

if [ -n "$tokens" ]; then
  # Format token count with thousands separators.
  tokens_fmt=$(printf "%'d" "$tokens" 2>/dev/null || echo "$tokens")
  out="$out ${dim}|${reset} ${tokens_fmt} tok"
  if [ -n "$used_pct" ]; then
    out="$out (${dim}$(printf '%.0f' "$used_pct")%%${reset} used)"
  fi
fi

printf "%b\n" "$out"
