import type { ChildProcess } from 'node:child_process'
import { execFileSync, spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import process from 'node:process'
import { join } from 'pathe'

export interface EditorCommand {
  /** Executable to spawn, without arguments. */
  command: string
  /** Arguments that precede the file path. */
  args: string[]
  /** Canonical editor id (`zed`, `grok-build`), when the command is a known editor. */
  id?: string
}

/**
 * Env vars that name an editor explicitly, in priority order. `GHFS_EDITOR`
 * lets a project pin one without touching the shell-wide `EDITOR`.
 */
const EDITOR_ENV_VARS = ['GHFS_EDITOR', 'LAUNCH_EDITOR', 'EDITOR', 'VISUAL'] as const

interface KnownEditor {
  label: string
  /** Canonical id, usually the CLI name. This is what the UI stores. */
  command: string
  /** Absolute CLI paths, tried before `command` on `$PATH`. */
  paths?: string[]
  /** Alternative CLI names on `$PATH`. */
  aliases?: string[]
  /** Process names as `ps -o comm=` reports them, matched by suffix. */
  processes: string[]
}

/**
 * Editors ghfs can open a directory in, in preference order. GUI editors only:
 * a terminal editor spawned from the long-running server would attach to the
 * server's stdio instead of the user's shell.
 */
const KNOWN_EDITORS: KnownEditor[] = [
  { label: 'Zed', command: 'zed', processes: ['Zed.app/Contents/MacOS/zed', 'zeditor', 'zed'] },
  { label: 'VS Code', command: 'code', processes: ['Visual Studio Code.app/Contents/MacOS/Code', 'Visual Studio Code.app/Contents/MacOS/Electron', 'code'] },
  {
    label: 'Grok Build',
    command: 'grok-build',
    // The editor ships its CLI inside the app bundle. The `cursor` shim that
    // the agent installer puts on `$PATH` refuses to open a window when it
    // cannot find the app's own CLI, so the bundle paths come first.
    paths: [
      '/Applications/Cursor.app/Contents/Resources/app/bin/grok-build',
      '/Applications/Cursor.app/Contents/Resources/app/bin/cursor',
    ],
    aliases: ['cursor'],
    processes: ['Cursor.app/Contents/MacOS/Cursor', 'cursor'],
  },
  { label: 'VSCodium', command: 'codium', processes: ['VSCodium.app/Contents/MacOS/Electron', 'codium'] },
  { label: 'Trae', command: 'trae', processes: ['Trae.app/Contents/MacOS/Electron', 'trae'] },
  { label: 'Antigravity', command: 'antigravity', processes: ['Antigravity.app/Contents/MacOS/Electron', 'antigravity'] },
  { label: 'Sublime Text', command: 'subl', processes: ['Sublime Text.app/Contents/MacOS/sublime_text', 'subl'] },
]

/** The env var that pins the editor, if one is set. */
function findEditorEnv(env: Record<string, string | undefined> = process.env): { name: string, value: string } | null {
  for (const name of EDITOR_ENV_VARS) {
    const value = env[name]?.trim()
    if (value)
      return { name, value }
  }
  return null
}

export interface EditorOption {
  command: string
  label: string
  /** The CLI is reachable, so ghfs can launch it. */
  installed: boolean
  /** The editor process is running right now. */
  running: boolean
}

/**
 * Split a command line into tokens, honoring single and double quotes.
 * `$EDITOR` values are commonly written as `"code -r"` or as an absolute path
 * that contains spaces, so a plain `split(' ')` is not enough.
 */
export function splitCommandLine(input: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | '\'' | null = null
  let started = false

  for (let i = 0; i < input.length; i++) {
    const char = input[i]!
    if (quote) {
      if (char === '\\' && quote === '"' && i + 1 < input.length) {
        current += input[++i]!
        continue
      }
      if (char === quote) {
        quote = null
        continue
      }
      current += char
      continue
    }
    if (char === '"' || char === '\'') {
      quote = char
      started = true
      continue
    }
    if (char === ' ' || char === '\t' || char === '\n') {
      if (started) {
        tokens.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += char
    started = true
  }

  if (started)
    tokens.push(current)

  return tokens
}

/** Resolve a bare command to an executable path, or `null` when it is absent. */
function findExecutable(command: string, env: Record<string, string | undefined>): string | null {
  if (command.includes('/') || command.includes('\\')) {
    try {
      accessSync(command, constants.X_OK)
      return command
    }
    catch {
      return null
    }
  }
  const extensions = process.platform === 'win32'
    ? [...(env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';'), '']
    : ['']
  const delimiter = process.platform === 'win32' ? ';' : ':'
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir)
      continue
    for (const extension of extensions) {
      const candidate = join(dir, `${command}${extension}`)
      try {
        accessSync(candidate, constants.X_OK)
        return candidate
      }
      catch {}
    }
  }
  return null
}

/** Process names of the editors currently running, as reported by `ps`. */
function listRunningProcesses(): string[] {
  if (process.platform === 'win32')
    return []
  const args = process.platform === 'darwin'
    ? ['x', '-o', 'comm=']
    : ['x', '--no-heading', '-o', 'comm']
  try {
    return execFileSync('ps', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
  }
  catch {
    return []
  }
}

function isEditorRunning(editor: KnownEditor, processes: string[]): boolean {
  return editor.processes.some(name => processes.some(line => line === name || line.endsWith(`/${name}`)))
}

/** Look up an editor by its id or one of its CLI aliases. */
function findKnownEditor(command: string): KnownEditor | undefined {
  return KNOWN_EDITORS.find(editor => editor.command === command || editor.aliases?.includes(command))
}

/** First known editor that is running right now. */
function firstRunningEditor(processes: string[]): KnownEditor | null {
  return KNOWN_EDITORS.find(editor => isEditorRunning(editor, processes)) ?? null
}

export interface ResolveEditorOptions {
  /** Defaults to `process.env`. */
  env?: Record<string, string | undefined>
  /** Defaults to the processes of this machine. */
  runningProcesses?: string[]
  /** Defaults to a `$PATH` lookup; returns an executable path or `null`. */
  findExecutable?: (command: string) => string | null
  /** A command the user picked in the UI. Wins over the env vars. */
  preferred?: string | null
}

function resolveProbes(options: ResolveEditorOptions) {
  const env = options.env ?? process.env
  return {
    env,
    find: options.findExecutable ?? ((command: string) => findExecutable(command, env)),
    processes: options.runningProcesses ?? listRunningProcesses(),
  }
}

/** Resolve the CLI for one known editor, bundle paths first. */
function resolveEditorExecutable(editor: KnownEditor, find: (command: string) => string | null): string | null {
  const candidates = [...(editor.paths ?? []), editor.command, ...(editor.aliases ?? [])]
  for (const candidate of candidates) {
    const executable = find(candidate)
    if (executable)
      return executable
  }
  return null
}

/** Every editor ghfs knows how to open, with its availability right now. */
export function listEditorOptions(options: ResolveEditorOptions = {}): EditorOption[] {
  const { find, processes } = resolveProbes(options)
  return KNOWN_EDITORS.map(editor => ({
    command: editor.command,
    label: editor.label,
    installed: Boolean(resolveEditorExecutable(editor, find)),
    running: isEditorRunning(editor, processes),
  }))
}

/** Resolve one editor by its canonical id, for a choice made in the UI. */
export function resolveEditorById(command: string, options: ResolveEditorOptions = {}): EditorCommand | null {
  const { find } = resolveProbes(options)
  const editor = findKnownEditor(command)
  const executable = editor
    ? resolveEditorExecutable(editor, find)
    : find(command)
  return executable ? { command: executable, args: [] } : null
}

/**
 * Pick the editor for a file or directory: the one picked in the UI first, then
 * an explicit env var, then the editor already running, then the first one
 * installed.
 */
export function resolveEditorCommand(options: ResolveEditorOptions = {}): EditorCommand | null {
  const { env, find, processes } = resolveProbes(options)

  const preferred = options.preferred?.trim()
  if (preferred) {
    const known = findKnownEditor(preferred)
    const executable = known ? resolveEditorExecutable(known, find) : find(preferred)
    if (executable)
      return { command: executable, args: [], id: known?.command ?? preferred }
  }

  const envEditor = findEditorEnv(env)
  if (envEditor) {
    const [command, ...args] = splitCommandLine(envEditor.value)
    if (command)
      return { command, args }
  }

  const running = firstRunningEditor(processes)
  const ordered = running
    ? [running, ...KNOWN_EDITORS.filter(editor => editor !== running)]
    : KNOWN_EDITORS
  for (const editor of ordered) {
    const executable = resolveEditorExecutable(editor, find)
    if (executable)
      return { command: executable, args: [], id: editor.command }
  }
  return null
}

export interface LaunchEditorOptions extends ResolveEditorOptions {
  /** Skips resolution entirely. */
  editor?: EditorCommand
}

/**
 * Open a file or directory in the editor. Resolves once the editor process has
 * spawned, rejects when no editor is available or the process cannot start.
 */
export function launchEditor(filePath: string, options: LaunchEditorOptions = {}): Promise<void> {
  const editor = options.editor ?? resolveEditorCommand(options)
  if (!editor) {
    return Promise.reject(new Error(
      `No editor found. Install one of ${KNOWN_EDITORS.map(item => item.command).join(', ')}, or set GHFS_EDITOR.`,
    ))
  }
  return new Promise<void>((resolve, reject) => {
    let child: ChildProcess
    try {
      child = spawn(editor.command, [...editor.args, filePath], {
        stdio: 'ignore',
        detached: true,
      })
    }
    catch (error) {
      reject(error)
      return
    }
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}
