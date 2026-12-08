import process from 'node:process'
import { describe, expect, it } from 'vitest'
import { launchEditor, listEditorOptions, resolveEditorById, resolveEditorCommand, splitCommandLine } from './editor'

const only = (...commands: string[]) => (command: string) => commands.includes(command) ? `/usr/bin/${command}` : null

describe('splitCommandLine', () => {
  it('splits on whitespace', () => {
    expect(splitCommandLine('code -r -g')).toEqual(['code', '-r', '-g'])
  })

  it('collapses repeated whitespace', () => {
    expect(splitCommandLine('  code   -r  ')).toEqual(['code', '-r'])
  })

  it('keeps double-quoted segments in one token', () => {
    expect(splitCommandLine('"/Applications/Code Insiders/bin/code" -r'))
      .toEqual(['/Applications/Code Insiders/bin/code', '-r'])
  })

  it('keeps single-quoted segments in one token', () => {
    expect(splitCommandLine(`'/opt/my editor/run' `)).toEqual(['/opt/my editor/run'])
  })

  it('escapes inside double quotes', () => {
    expect(splitCommandLine('"/opt/a \\"b\\"/run"')).toEqual(['/opt/a "b"/run'])
  })

  it('returns an empty list for blank input', () => {
    expect(splitCommandLine('   ')).toEqual([])
  })
})

describe('resolveEditorCommand', () => {
  it('uses GHFS_EDITOR', () => {
    expect(resolveEditorCommand({ env: { GHFS_EDITOR: 'hx' } })).toEqual({ command: 'hx', args: [] })
  })

  it('prefers GHFS_EDITOR over EDITOR', () => {
    expect(resolveEditorCommand({ env: { GHFS_EDITOR: 'hx', EDITOR: 'nvim' } })?.command).toBe('hx')
  })

  it('falls back to EDITOR and then VISUAL', () => {
    expect(resolveEditorCommand({ env: { EDITOR: 'nvim', VISUAL: 'vim' } })?.command).toBe('nvim')
    expect(resolveEditorCommand({ env: { VISUAL: 'vim' } })?.command).toBe('vim')
  })

  it('ignores blank values', () => {
    expect(resolveEditorCommand({ env: { GHFS_EDITOR: '   ', EDITOR: '', VISUAL: 'subl -w' } }))
      .toEqual({ command: 'subl', args: ['-w'] })
  })

  it('keeps arguments carried by the env var', () => {
    expect(resolveEditorCommand({ env: { EDITOR: 'code -r' } })).toEqual({ command: 'code', args: ['-r'] })
  })

  it('detects the running editor', () => {
    const result = resolveEditorCommand({
      env: {},
      runningProcesses: ['/sbin/launchd', '/Applications/Cursor.app/Contents/MacOS/Cursor'],
      findExecutable: only('cursor', 'code'),
    })
    expect(result).toEqual({ command: '/usr/bin/cursor', args: [], id: 'grok-build' })
  })

  it('prefers the running editor over an installed one', () => {
    const result = resolveEditorCommand({
      env: {},
      runningProcesses: ['/Applications/Visual Studio Code.app/Contents/MacOS/Electron'],
      findExecutable: only('zed', 'code'),
    })
    expect(result).toEqual({ command: '/usr/bin/code', args: [], id: 'code' })
  })

  it('uses the editor already running in preference order', () => {
    const result = resolveEditorCommand({
      env: {},
      runningProcesses: ['/Applications/Zed.app/Contents/MacOS/zed', '/Applications/Visual Studio Code.app/Contents/MacOS/Electron'],
      findExecutable: only('zed', 'code'),
    })
    expect(result).toEqual({ command: '/usr/bin/zed', args: [], id: 'zed' })
  })

  it('skips a running editor whose CLI is not installed', () => {
    const result = resolveEditorCommand({
      env: {},
      runningProcesses: ['/Applications/Zed.app/Contents/MacOS/zed'],
      findExecutable: only('code'),
    })
    expect(result).toEqual({ command: '/usr/bin/code', args: [], id: 'code' })
  })

  it('falls back to the first installed editor', () => {
    const result = resolveEditorCommand({
      env: {},
      runningProcesses: ['/sbin/launchd'],
      findExecutable: only('cursor', 'code'),
    })
    expect(result).toEqual({ command: '/usr/bin/code', args: [], id: 'code' })
  })

  it('returns null when no editor is available', () => {
    expect(resolveEditorCommand({ env: {}, runningProcesses: [], findExecutable: () => null })).toBeNull()
  })

  it('prefers the editor picked in the UI over the env vars', () => {
    const result = resolveEditorCommand({
      env: { EDITOR: 'nvim' },
      runningProcesses: [],
      findExecutable: only('cursor', 'nvim'),
      preferred: 'cursor',
    })
    expect(result).toEqual({ command: '/usr/bin/cursor', args: [], id: 'grok-build' })
  })

  it('falls back when the picked editor is gone', () => {
    const result = resolveEditorCommand({
      env: { EDITOR: 'nvim' },
      runningProcesses: [],
      findExecutable: only('nvim'),
      preferred: 'cursor',
    })
    expect(result).toEqual({ command: 'nvim', args: [] })
  })

  it('opens Grok Build through the CLI inside the app bundle', () => {
    const bundle = '/Applications/Cursor.app/Contents/Resources/app/bin/grok-build'
    const findExecutable = (command: string) => {
      if (command === bundle)
        return bundle
      // The agent installer's shim shadows the app CLI on $PATH.
      if (command === 'cursor')
        return '/Users/me/.local/bin/cursor'
      return null
    }
    expect(resolveEditorCommand({
      env: {},
      runningProcesses: ['/Applications/Cursor.app/Contents/MacOS/Cursor'],
      findExecutable,
    })).toEqual({ command: bundle, args: [], id: 'grok-build' })
    expect(resolveEditorById('grok-build', { findExecutable })).toEqual({ command: bundle, args: [] })
    expect(resolveEditorById('missing-editor', { findExecutable })).toBeNull()
  })

  it('resolves a stored Grok Build preference to the bundle CLI', () => {
    const bundle = '/Applications/Cursor.app/Contents/Resources/app/bin/grok-build'
    const findExecutable = (command: string) => command === bundle ? bundle : null
    expect(resolveEditorCommand({ env: {}, runningProcesses: [], findExecutable, preferred: 'grok-build' }))
      .toEqual({ command: bundle, args: [], id: 'grok-build' })
  })
})

describe('listEditorOptions', () => {
  it('reports installed and running state per editor', () => {
    const options = listEditorOptions({
      runningProcesses: ['/Applications/Zed.app/Contents/MacOS/zed', '/Applications/Cursor.app/Contents/MacOS/Cursor'],
      findExecutable: only('zed', 'code'),
    })
    const byCommand = Object.fromEntries(options.map(option => [option.command, option]))
    expect(byCommand.zed).toEqual({ command: 'zed', label: 'Zed', installed: true, running: true })
    expect(byCommand.code).toEqual({ command: 'code', label: 'VS Code', installed: true, running: false })
    expect(byCommand.cursor).toBeUndefined()
    expect(byCommand['grok-build']).toEqual({ command: 'grok-build', label: 'Grok Build', installed: false, running: true })
    expect(byCommand.nonexistent).toBeUndefined()
  })
})

describe('launchEditor', () => {
  it('resolves once the editor process spawned', async () => {
    const editor = { command: process.execPath, args: ['-e', '0'] }
    await expect(launchEditor('/tmp/ghfs-editor-target.md', { editor })).resolves.toBeUndefined()
  })

  it('rejects when the editor command is missing', async () => {
    await expect(launchEditor('/nonexistent/file.md', { editor: { command: 'ghfs-missing-editor-binary', args: [] } }))
      .rejects
      .toThrowError(/ENOENT/)
  })

  it('rejects when no editor can be resolved', async () => {
    await expect(launchEditor('/tmp/ghfs-editor-target.md', { env: {}, runningProcesses: [], findExecutable: () => null }))
      .rejects
      .toThrowError(/No editor found/)
  })
})
