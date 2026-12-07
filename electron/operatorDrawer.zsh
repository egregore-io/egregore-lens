# Loaded once by the private startup file of a Lens operator-owned Zsh.
# The private socket is provided as an argument, not left in the environment.

function _lens_operator_drawer_install() {
  builtin emulate -L zsh
  [[ -o interactive && $# == 1 && -S "$1" ]] || return 1
  [[ -z "${_lens_operator_drawer_path-}" && -x /usr/bin/base64 ]] || return 1
  builtin zmodload zsh/net/socket || return 1
  builtin zmodload zsh/datetime || return 1
  builtin zmodload zsh/zselect || return 1
  builtin autoload -Uz add-zle-hook-widget || return 1
  builtin typeset -g _lens_operator_drawer_path=$1
  builtin typeset -gi _lens_operator_drawer_fd=0
  builtin typeset -gi _lens_operator_drawer_prompt=0 _lens_operator_drawer_ready_prompt=0
  builtin typeset -g _lens_operator_drawer_cwd='' _lens_operator_drawer_last_run=''

  # pwd -P proves the current physical directory rather than the directory
  # stored in the layout or a PWD value supplied by a startup script.
  function _lens_operator_drawer_physical_cwd() {
    builtin emulate -L zsh
    local physical
    physical="$(builtin pwd -P && builtin print -rn -- .)" || return 1
    [[ "$physical" == /*$'\n.' ]] || return 1
    builtin print -rn -- "${physical%$'\n.'}."
  }

  function _lens_operator_drawer_line_init() {
    builtin emulate -L zsh
    # Also retire any prior descriptor after an atypical ZLE interruption.
    _lens_operator_drawer_close_prompt
    [[ "$CONTEXT" == start && -z "$BUFFER" && ${PENDING:-0} == 0 ]] || return 0
    local physical encoded
    physical="$(_lens_operator_drawer_physical_cwd)" || return 0
    physical=${physical%.}
    encoded="$(builtin printf '%s' "$physical" | /usr/bin/base64 -w0)" || return 0
    local REPLY
    builtin zsocket "$_lens_operator_drawer_path" 2>/dev/null || return 0
    _lens_operator_drawer_fd=$REPLY
    if ! builtin zle -F -w "$_lens_operator_drawer_fd" _lens_operator_drawer_request; then
      _lens_operator_drawer_close_prompt
      return 0
    fi
    (( ++_lens_operator_drawer_prompt ))
    _lens_operator_drawer_cwd=$physical
    _lens_operator_drawer_ready_prompt=$_lens_operator_drawer_prompt
    builtin print -r -u "$_lens_operator_drawer_fd" -- \
      "READY"$'\t'"${_lens_operator_drawer_ready_prompt}"$'\t'"${encoded}" ||
      _lens_operator_drawer_close_prompt
  }

  function _lens_operator_drawer_close_prompt() {
    builtin emulate -L zsh
    local fd=$_lens_operator_drawer_fd
    _lens_operator_drawer_fd=0
    _lens_operator_drawer_ready_prompt=0
    _lens_operator_drawer_cwd=''
    (( fd > 0 )) || return 0
    builtin zle -F "$fd"
    builtin exec {fd}<&-
  }

  function _lens_operator_drawer_line_finish() {
    builtin emulate -L zsh
    local previous=$_lens_operator_drawer_ready_prompt
    if (( previous > 0 && _lens_operator_drawer_fd > 0 )); then
      builtin print -r -u "$_lens_operator_drawer_fd" -- "BUSY"$'\t'"${previous}" || true
    fi
    # The socket module marks its fd external. Close it before either the
    # typed or the submitted command runs so children do not inherit the channel.
    _lens_operator_drawer_close_prompt
  }

  # Prove the kernel PTY slave input queue has zero unread bytes waiting for ZLE.
  # Inside a ZLE widget fd 0 is redirected to /dev/null, so open /dev/tty explicitly.
  # zselect returns 1 on clean timeout (0 readable fds), 0 if bytes are waiting,
  # and >=2 on error (fail closed). Never consumes or injects any PTY bytes.
  function _lens_operator_drawer_tty_idle() {
    builtin emulate -L zsh
    local tty_fd
    local -A _lens_sel
    { builtin exec {tty_fd}</dev/tty; } 2>/dev/null || return 1
    local rc=2
    if [[ -t "$tty_fd" ]]; then
      builtin zselect -A _lens_sel -t 0 -r "$tty_fd" 2>/dev/null
      rc=$?
    fi
    builtin exec {tty_fd}<&-
    (( rc == 1 ))
  }

  # Prove ZLE is at a settled, empty top-level prompt with no unsettled key prefix
  # (KEYS), numeric prefix (NUMERIC), queued keys (KEYS_QUEUED_COUNT/PENDING), active
  # region, recursive edit, or unread kernel PTY bytes (/dev/tty zselect).
  function _lens_operator_drawer_zle_idle() {
    builtin emulate -L zsh
    [[ "$CONTEXT" == start && -z "$BUFFER" && -z "$PREBUFFER" &&
       -z "$KEYS" && -z "${NUMERIC-}" &&
       ${PENDING:-0} == 0 && ${KEYS_QUEUED_COUNT:-0} == 0 &&
       ${REGION_ACTIVE:-0} == 0 && ${ZLE_RECURSIVE:-0} == 0 ]] || return 1
    _lens_operator_drawer_tty_idle
  }

  function _lens_operator_drawer_request() {
    builtin emulate -L zsh
    local fd=$1 operation run prompt language encoded deadline extra physical command_text
    if [[ "${2-}" == hup ]] ||
       ! IFS=$'\t' builtin read -r -u "$fd" operation run prompt language encoded deadline extra; then
      _lens_operator_drawer_close_prompt
      return 0
    fi
    [[ -n "$run" && "${#run}" -le 80 && "$run" != *[^a-zA-Z0-9_-]* ]] || return 0
    physical="$(_lens_operator_drawer_physical_cwd)" || physical=''
    if [[ "$operation" != RUN || "${KEYMAP:-}" != (main|emacs|viins|vicmd) ||
          $_lens_operator_drawer_ready_prompt == 0 ||
          "$prompt" != "$_lens_operator_drawer_ready_prompt" ||
          "$physical" != "${_lens_operator_drawer_cwd}." ||
          "$run" == "$_lens_operator_drawer_last_run" ||
          "$deadline" != <-> || "${#deadline}" -gt 12 || -n "$extra" ||
          -z "$encoded" || "$encoded" == *[^A-Za-z0-9+/=]* ]] ||
       ! _lens_operator_drawer_zle_idle; then
      builtin print -r -u "$fd" -- "REJECT"$'\t'"${run}" || return 0
      return 0
    fi

    # The sentinel prevents command substitution from silently trimming
    # trailing newlines. No command bytes ever pass through PTY input.
    if ! command_text="$(builtin printf '%s' "$encoded" | /usr/bin/base64 -d && builtin print -rn -- .)"; then
      builtin print -r -u "$fd" -- "REJECT"$'\t'"${run}" || return 0
      return 0
    fi
    command_text=${command_text%.}
    physical="$(_lens_operator_drawer_physical_cwd)" || physical=''
    local now=$EPOCHSECONDS
    if [[ "$language" != (bash|sh|shell|zsh) ||
          "$physical" != "${_lens_operator_drawer_cwd}." ||
          "$run" == "$_lens_operator_drawer_last_run" ]] ||
       (( 10#$deadline < now || 10#$deadline > now + 5 )) ||
       ! _lens_operator_drawer_zle_idle; then
      builtin print -r -u "$fd" -- "REJECT"$'\t'"${run}" || return 0
      return 0
    fi
    builtin print -r -u "$fd" -- "SUBMITTED"$'\t'"${run}" || return 0
    _lens_operator_drawer_last_run=$run
    _lens_operator_drawer_line_finish
    # ZLE's fd callback cannot end its input wait with accept-line. Suspend
    # the editor display/tty mode and run from this very shell, with normal
    # foreground terminal input. Never send the command as tty keystrokes.
    builtin zle -I
    builtin print -r -- "$command_text"
    local cmd_file=''
    {
      # Gate private-script fallback on pure-ASCII base64 length (${#encoded} > 65536
      # ~= 49 KiB UTF-8 bytes) rather than UTF-8 character count, so multibyte blocks
      # below 65,536 chars never exceed Linux MAX_ARG_STRLEN (128 KiB) on execve -c.
      case "$language" in
        shell|zsh) builtin eval -- "$command_text" </dev/tty ;;
        bash)
          if (( ${#encoded} > 65536 )); then
            cmd_file="${_lens_operator_drawer_path:h}/run-${run}.sh"
            (builtin umask 077 && builtin print -rn -- "$command_text" >| "$cmd_file") &&
              /usr/bin/bash --noprofile --norc "$cmd_file" </dev/tty
          else
            /usr/bin/bash --noprofile --norc -c "$command_text" </dev/tty
          fi
          ;;
        sh)
          if (( ${#encoded} > 65536 )); then
            cmd_file="${_lens_operator_drawer_path:h}/run-${run}.sh"
            (builtin umask 077 && builtin print -rn -- "$command_text" >| "$cmd_file") &&
              /bin/sh "$cmd_file" </dev/tty
          else
            /bin/sh -c "$command_text" </dev/tty
          fi
          ;;
      esac
    } always {
      [[ -n "$cmd_file" ]] && /bin/rm -f -- "$cmd_file" 2>/dev/null || true
      TRY_BLOCK_INTERRUPT=0
      TRY_BLOCK_ERROR=0
      _lens_operator_drawer_line_init
    }
  }

  builtin zle -N _lens_operator_drawer_line_init
  builtin zle -N _lens_operator_drawer_line_finish
  builtin zle -N _lens_operator_drawer_request
  add-zle-hook-widget line-init _lens_operator_drawer_line_init
  add-zle-hook-widget line-finish _lens_operator_drawer_line_finish
}

_lens_operator_drawer_install "$@"
