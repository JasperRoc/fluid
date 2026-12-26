import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { userPrefix } from './linux-package.js';
import { readState, providerOrder } from './store.js';

export function candidates(words: string[], root: string, scoped = false) {
  if (!scoped && words.length > 1 && words[0] === 'cc') return candidates(words.slice(1), path.join(root, 'claude'), true);
  const prefix = words.at(-1) || '', before = words.slice(0, -1);
  let aliases: string[] = [];
  try {
    const state = readState(root);
    aliases = providerOrder(state).filter(alias => before[0] !== 'reload' || state.providers[alias]?.type === 'account');
  } catch { /* Completion works before setup. */ }
  let options: string[] = [];
  if (!before.length) options = ['add', 'edit', 'rm', 'ls', 'order', 'enable', 'disable', 'reload', 'sync', ...(!scoped ? ['cc', 'completion', 'update', 'uninstall'] : []), 'help', '-h', '--help', ...aliases];
  else if (before.length === 1 && before[0] === 'add') options = ['account', 'api'];
  else if (before.length === 1 && ['edit', 'rm', 'enable', 'disable', 'reload'].includes(before[0])) options = aliases;
  else if (before.length === 1 && before[0] === 'sync') options = ['session', 'set', 'setup'];
  else if (before.length === 2 && before[0] === 'sync' && before[1] === 'set') options = ['up'];
  else if (before.length === 2 && before[0] === 'sync' && before[1] === 'session') options = ['--archived'];
  else if (!scoped && before.length === 1 && before[0] === 'completion') options = ['install', 'bash', 'zsh'];
  return options.filter(option => option.startsWith(prefix));
}
export function completionScript(shell) {
  if (shell === 'bash') return `_fluid_complete() {
  local candidate
  COMPREPLY=()
  while IFS= read -r candidate; do
    [[ -n "$candidate" ]] && COMPREPLY+=("$candidate")
  done < <(FLUID_COMPLETION=1 command fd "\${COMP_WORDS[@]:1:COMP_CWORD}" 2>/dev/null)
}
complete -F _fluid_complete fd
`;
  return `autoload -Uz compinit
(( $+functions[compdef] )) || compinit
_fluid_complete() {
  local -a candidates
  candidates=("\${(@f)$(FLUID_COMPLETION=1 command fd "\${words[@]:1:$((CURRENT - 1))}" 2>/dev/null)}")
  (( \${#candidates[@]} )) || return 1
  compadd -- "\${candidates[@]}"
}
compdef _fluid_complete fd
`;
}
const start = '# >>> fluid completion >>>';
const end = '# <<< fluid completion <<<';
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
export function installCompletion(userHome = os.homedir(), zshHome = process.env.ZDOTDIR || userHome) {
  const dir = path.join(userPrefix(userHome), 'completions');
  fs.mkdirSync(dir, { recursive: true });
  // SSH login shells read the first available profile, not .bashrc itself.
  const profile = ['.bash_profile', '.bash_login', '.profile'].map(name => path.join(userHome, name)).find(file => fs.existsSync(file)) || path.join(userHome, '.profile');
  for (const [shell, rc] of [['bash', path.join(userHome, '.bashrc')], ['bash', profile], ['zsh', path.join(zshHome, '.zshrc')]]) {
    const file = path.join(dir, `${shell}.sh`);
    fs.writeFileSync(file, completionScript(shell));
    const original = fs.existsSync(rc) ? fs.readFileSync(rc, 'utf8') : '';
    const source = `[ -r ${quote(file)} ] && . ${quote(file)}`;
    const load = rc === profile ? `if [ -n "\${BASH_VERSION:-}" ]; then\n  case $- in *i*) ${source} ;; esac\nfi` : source;
    const block = `${start}\nexport PATH=${quote(path.join(userHome, '.local', 'bin'))}:"$PATH"\n${load}\n${end}`;
    const from = original.indexOf(start), to = original.indexOf(end, from);
    if (from >= 0 && to < 0) throw new Error(`Incomplete fluid completion block in ${rc}`);
    const result = from < 0 ? `${original}${original.endsWith('\n') || !original ? '' : '\n'}\n${block}\n`
      : original.slice(0, from) + block + original.slice(to + end.length);
    fs.mkdirSync(path.dirname(rc), { recursive: true });
    fs.writeFileSync(rc, result);
  }
}
export function removeCompletion(userHome = os.homedir(), zshHome = process.env.ZDOTDIR || userHome) {
  for (const rc of ['.bashrc', '.bash_profile', '.bash_login', '.profile'].map(name => path.join(userHome, name)).concat(path.join(zshHome, '.zshrc'))) {
    if (!fs.existsSync(rc)) continue;
    const original = fs.readFileSync(rc, 'utf8'), from = original.indexOf(start), to = original.indexOf(end, from);
    if (from < 0) continue;
    if (to < 0) throw new Error(`Incomplete fluid completion block in ${rc}`);
    const tail = to + end.length;
    fs.writeFileSync(rc, original.slice(0, from) + original.slice(tail + (original[tail] === '\n' ? 1 : 0)));
  }
  const directory = userPrefix(userHome);
  fs.rmSync(path.join(directory, 'completions'), { recursive: true, force: true });
  try { fs.rmdirSync(directory); } catch (error) { if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error; }
}
