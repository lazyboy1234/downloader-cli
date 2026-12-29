// Static shell completion scripts, generated from the command/flag lists
// below so `completion <shell>` stays in sync with the CLI surface.
export const COMMANDS = [
  ['search', 'Ranked matches with stable IDs'],
  ['download', 'Download a title, URL, magnet or result ID'],
  ['get', 'Alias for download'],
  ['add', 'Alias for download'],
  ['list', 'List jobs, newest first'],
  ['status', 'See current progress and output path'],
  ['pause', 'Pause a job, keeping partial files'],
  ['resume', 'Resume a paused job'],
  ['forget', 'Remove an inactive record, keep its files'],
  ['inspect', 'Read duration and streams with ffprobe'],
  ['doctor', 'Check installed tools'],
  ['completion', 'Print a shell completion script (bash, zsh or fish)'],
  ['help', 'Show help'],
];
// [long, short, takesValue, description]
export const FLAGS = [
  ['quality', 'q', true, 'Filter by 480p, 720p, 1080p, 2160p or 4K'],
  ['year', 'y', true, 'Match a release year'],
  ['limit', 'l', true, 'Show up to 50 results'],
  ['dir', 'd', true, 'Save under this folder'],
  ['name', 'n', true, 'Name a direct HTTP download'],
  ['pick', 'p', true, 'Get a specific rank, starting at 1'],
  ['top', null, false, 'Get the first result'],
  ['background', 'b', false, 'Start a detached job and return its ID'],
  ['sha256', null, true, 'Verify a direct HTTP download against this SHA-256 digest'],
  ['dry-run', null, false, 'Preview the selected result without downloading'],
  ['json', null, false, 'Emit a single JSON value'],
  ['ndjson', null, false, 'Emit one JSON record per line'],
  ['help', 'h', false, 'Show help'],
  ['version', 'v', false, 'Print version'],
];
export const SHELLS = ['bash', 'zsh', 'fish'];

const flagWords = FLAGS.flatMap(([long, short]) => [`--${long}`, ...(short ? [`-${short}`] : [])]);

function bash() {
  return `# downloader-cli bash completion
_downloader_cli() {
  local cur prev words cword
  _init_completion -n : 2>/dev/null || { cur="\${COMP_WORDS[COMP_CWORD]}"; cword=$COMP_CWORD; }
  if [ "$cword" -eq 1 ]; then
    COMPREPLY=( $(compgen -W "${COMMANDS.map(([name]) => name).join(' ')} ${flagWords.join(' ')}" -- "$cur") )
  elif [ "\${COMP_WORDS[1]}" = "completion" ]; then
    COMPREPLY=( $(compgen -W "${SHELLS.join(' ')}" -- "$cur") )
  elif [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "${flagWords.join(' ')}" -- "$cur") )
  else
    COMPREPLY=( $(compgen -f -- "$cur") )
  fi
}
complete -F _downloader_cli downloader-cli
`;
}

function zsh() {
  const commands = COMMANDS.map(([name, desc]) => `    '${name}:${desc}'`).join('\n');
  const flags = FLAGS.map(([long, short, value, desc]) => {
    const spec = value ? ':value:' : '';
    const names = short ? `{-${short},--${long}}` : `--${long}`;
    return `    '${names}[${desc}]${spec}'`;
  }).join('\n');
  return `#compdef downloader-cli
_downloader_cli() {
  local -a commands
  commands=(
${commands}
  )
  _arguments -C \\
${flags} \\
    '1:command:->command' \\
    '*::arg:->args'
  case $state in
    command) _describe 'command' commands ;;
    args)
      if [[ $words[1] == completion ]]; then
        _values 'shell' ${SHELLS.join(' ')}
      else
        _files
      fi
      ;;
  esac
}
_downloader_cli "$@"
`;
}

function fish() {
  const lines = COMMANDS.map(([name, desc]) =>
    `complete -c downloader-cli -n __fish_use_subcommand -a ${name} -d '${desc}'`);
  for (const [long, short, value, desc] of FLAGS) {
    lines.push(`complete -c downloader-cli -l ${long}${short ? ` -s ${short}` : ''}${value ? ' -r' : ''} -d '${desc}'`);
  }
  lines.push(`complete -c downloader-cli -n '__fish_seen_subcommand_from completion' -a '${SHELLS.join(' ')}' -d 'Shell'`);
  return lines.join('\n') + '\n';
}

export function completionScript(shell) {
  if (shell === 'bash') return bash();
  if (shell === 'zsh') return zsh();
  if (shell === 'fish') return fish();
  throw new Error(`Unknown shell "${shell}". Use: downloader-cli completion <${SHELLS.join('|')}>`);
}
