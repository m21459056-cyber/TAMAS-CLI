/** Shell completion scripts for the `tamas` command (Tier 1: autocomplete outside the REPL too). */

export const SHELLS = ['bash', 'zsh', 'fish', 'powershell'] as const;
export type Shell = (typeof SHELLS)[number];

const COMMANDS = ['init', 'doctor', 'config', 'gui', 'flow', 'serve', 'completion'];
const FLAGS = [
  '--model', '--provider', '--agent', '--permission-mode', '--prompt', '--continue', '--resume',
  '--output-format', '--json', '--max-steps', '--allowed-tools', '--disallowed-tools',
  '--no-animation', '--debug', '--help', '--version',
];

export function completionScript(shell: Shell): string {
  const cmds = COMMANDS.join(' ');
  const flags = FLAGS.join(' ');
  switch (shell) {
    case 'bash':
      return `# tamas completion for bash — add to ~/.bashrc:  source <(tamas completion bash)
_tamas_completions() {
  local cur="\${COMP_WORDS[COMP_CWORD]}"
  if [ "\${COMP_CWORD}" -eq 1 ]; then
    COMPREPLY=( $(compgen -W "${cmds} ${flags}" -- "$cur") )
  else
    COMPREPLY=( $(compgen -W "${flags}" -- "$cur") )
  fi
}
complete -F _tamas_completions tamas
`;
    case 'zsh':
      return `# tamas completion for zsh — add to ~/.zshrc:  source <(tamas completion zsh)
_tamas() {
  local -a cmds flags
  cmds=(${COMMANDS.map((c) => `'${c}'`).join(' ')})
  flags=(${FLAGS.map((f) => `'${f}'`).join(' ')})
  if (( CURRENT == 2 )); then
    _describe 'command' cmds
  else
    _describe 'flag' flags
  fi
}
compdef _tamas tamas
`;
    case 'fish':
      return `# tamas completion for fish — save with:  tamas completion fish > ~/.config/fish/completions/tamas.fish
${COMMANDS.map((c) => `complete -c tamas -n '__fish_use_subcommand' -a '${c}'`).join('\n')}
${FLAGS.map((f) => `complete -c tamas -l '${f.replace(/^--/, '')}'`).join('\n')}
`;
    case 'powershell':
      return `# tamas completion for PowerShell — add to $PROFILE:  tamas completion powershell | Out-String | Invoke-Expression
Register-ArgumentCompleter -Native -CommandName tamas -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)
  $items = @(${[...COMMANDS, ...FLAGS].map((x) => `'${x}'`).join(', ')})
  $items | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
    [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
  }
}
`;
    default:
      return '';
  }
}
