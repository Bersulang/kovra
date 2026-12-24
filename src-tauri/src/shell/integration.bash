# Kovra shell integration for bash (VS Code style OSC 633), used as the --rcfile of an interactive Git Bash.
if [ -f /etc/profile ]; then . /etc/profile; fi
if [ -f "$HOME/.bash_profile" ]; then . "$HOME/.bash_profile"
elif [ -f "$HOME/.profile" ]; then . "$HOME/.profile"
elif [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi
__thk_ran=0
# 1 while the prompt is being made (PROMPT_COMMAND), 0 once it is shown: only what runs after a prompt is a command. It starts at 1,
# so the rest of this file and the first prompt are not reported as a command (that made every new shell look as if it had run one).
__thk_inprompt=1
__thk_osc() { printf '\033]633;%s\007' "$1"; }
__thk_precmd() {
  local c=$?
  __thk_inprompt=1
  if [ "$__thk_ran" = 1 ]; then __thk_ran=0; __thk_osc "D;$c"; fi
  __thk_osc A
  return $c
}
__thk_postcmd() { __thk_inprompt=0; }
# The line that was typed, into __thk_line. BASH_COMMAND is only its first simple command (`cd app` of `cd app && npm run dev`); the
# history has all of it. Not every line gets there (HISTCONTROL, a history that is off): the last entry is this line when its number
# is new or when it contains the command that runs, else BASH_COMMAND has to do. (No [[ =~ ]]: it would overwrite the user's BASH_REMATCH.)
__thk_typed() {
  local h n
  __thk_line=$BASH_COMMAND
  h=$(HISTTIMEFORMAT= builtin history 1 2>/dev/null)
  h=${h#"${h%%[![:space:]]*}"}
  n=${h%%[!0-9]*}
  [ -n "$n" ] || return
  h=${h#"$n"}; h=${h#\*}
  h=${h#"${h%%[![:space:]]*}"}
  if [ -n "$__thk_hist" ] && [ "$n" != "$__thk_hist" ]; then __thk_line=$h
  else case "$h" in *"$BASH_COMMAND"*) __thk_line=$h;; esac; fi
  __thk_hist=$n
}
__thk_preexec() {
  [ "$__thk_inprompt" = 1 ] && return
  [ -n "$COMP_LINE" ] && return
  [ "$__thk_ran" = 1 ] && return
  case "$BASH_COMMAND" in __thk_*|*__thk_precmd*) return;; esac
  __thk_ran=1
  __thk_typed
  __thk_osc "E;$(printf '%s' "$__thk_line" | base64 | tr -d '\r\n')"
  __thk_osc C
}
if [[ "$(declare -p PROMPT_COMMAND 2>/dev/null)" == "declare -a"* ]]; then
  PROMPT_COMMAND=(__thk_precmd "${PROMPT_COMMAND[@]}" __thk_postcmd)
else
  __thk_pc="$PROMPT_COMMAND"
  while [[ "$__thk_pc" == *[[:space:]\;] ]]; do __thk_pc="${__thk_pc%?}"; done
  while [[ "$__thk_pc" == [[:space:]\;]* ]]; do __thk_pc="${__thk_pc#?}"; done
  PROMPT_COMMAND="__thk_precmd${__thk_pc:+;$__thk_pc};__thk_postcmd"
  unset __thk_pc
fi
PS1="${PS1}\[\033]633;B\007\]"
# last: nothing of this file runs under the trap
trap '__thk_preexec' DEBUG
