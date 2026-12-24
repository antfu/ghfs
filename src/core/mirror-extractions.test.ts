import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { afterEach, describe, expect, it } from 'vitest'
import { renderIssueMarkdown } from '../sync/markdown'
import { loadSyncState, saveSyncState } from '../sync/state'
import {
  analyzeMirrorEdits,
  confirmMirrorExtraction,
  createMirrorBaseline,
  readMirrorSections,
} from './mirror-extractions'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function renderSample(body = 'Original body', commentBody = 'Existing comment'): string {
  return renderIssueMarkdown({
    repo: 'owner/repo',
    number: 1,
    kind: 'issue',
    state: 'open',
    title: 'Sample',
    body,
    author: 'alice',
    labels: [],
    assignees: [],
    milestone: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    closedAt: null,
    lastSyncedAt: '2026-01-03T00:00:00.000Z',
    comments: [
      {
        id: 99,
        author: 'bob',
        body: commentBody,
        createdAt: '2026-01-02T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    ],
  })
}

describe('mirror sections and extraction', () => {
  it('extracts description and comments using explicit markers', () => {
    const markdown = renderSample()
    expect(markdown).toContain('<!-- ghfs:description:start -->')
    expect(markdown).toContain('<!-- ghfs:comments:end -->')
    const sections = readMirrorSections(markdown)
    expect(sections?.description).toBe('Original body')
    expect(sections?.comments).toContain('Existing comment')
  })

  it('detects a description edit as a set-body candidate', () => {
    const canonical = renderSample()
    const baseline = createMirrorBaseline(canonical)
    const edited = canonical.replace('Original body', 'Edited body')

    const analysis = analyzeMirrorEdits({ number: 1, markdown: edited, baseline })
    expect(analysis.warnings).toEqual([])
    expect(analysis.candidates).toHaveLength(1)
    expect(analysis.candidates[0]).toMatchObject({
      number: 1,
      action: 'set-body',
      body: 'Edited body',
    })
  })

  it('detects appended comment text as an add-comment candidate', () => {
    const canonical = renderSample()
    const baseline = createMirrorBaseline(canonical)
    const edited = canonical.replace('<!-- ghfs:comments:end -->', 'A new appended comment\n\n<!-- ghfs:comments:end -->')

    const analysis = analyzeMirrorEdits({ number: 1, markdown: edited, baseline })
    expect(analysis.warnings).toEqual([])
    expect(analysis.candidates).toHaveLength(1)
    expect(analysis.candidates[0]).toMatchObject({
      number: 1,
      action: 'add-comment',
      body: 'A new appended comment',
    })
  })

  it('warns instead of extracting when existing comment content was modified', () => {
    const canonical = renderSample()
    const baseline = createMirrorBaseline(canonical)
    const edited = canonical.replace('Existing comment', 'Rewritten comment')

    const analysis = analyzeMirrorEdits({ number: 1, markdown: edited, baseline })
    expect(analysis.candidates).toEqual([])
    expect(analysis.warnings).toHaveLength(1)
    expect(analysis.warnings[0]).toMatch(/unsupported/i)
  })

  it('confirms an extraction into execute.yml and restores the mirror', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ghfs-mirror-extract-test-'))
    tempDirs.push(dir)
    const storageDir = join(dir, '.ghfs')
    const issuesDir = join(storageDir, 'issues')
    await mkdir(issuesDir, { recursive: true })
    const canonical = renderSample()
    const baseline = createMirrorBaseline(canonical)
    const filePath = 'issues/00001-sample.md'
    await writeFile(join(storageDir, filePath), canonical.replace('Original body', 'Edited body'), 'utf8')
    await saveSyncState(storageDir, {
      version: 2,
      items: {
        1: {
          number: 1,
          kind: 'issue',
          state: 'open',
          lastUpdatedAt: '2026-01-02T00:00:00.000Z',
          lastSyncedAt: '2026-01-03T00:00:00.000Z',
          filePath,
          mirrorBaseline: baseline,
          data: {
            item: {
              number: 1,
              kind: 'issue',
              state: 'open',
              updatedAt: '2026-01-02T00:00:00.000Z',
              createdAt: '2026-01-01T00:00:00.000Z',
              closedAt: null,
              title: 'Sample',
              body: 'Original body',
              author: 'alice',
              labels: [],
              assignees: [],
              milestone: null,
            },
            comments: [{
              id: 99,
              body: 'Existing comment',
              createdAt: '2026-01-02T00:00:00.000Z',
              updatedAt: '2026-01-02T00:00:00.000Z',
              author: 'bob',
            }],
          },
        },
      },
      executions: [],
    })
    const executeFilePath = join(storageDir, 'execute.yml')
    const analysis = analyzeMirrorEdits({
      number: 1,
      markdown: await readFile(join(storageDir, filePath), 'utf8'),
      baseline,
    })
    expect(analysis.candidates).toHaveLength(1)

    await confirmMirrorExtraction({
      storageDirAbsolute: storageDir,
      executeFilePath,
      candidate: analysis.candidates[0],
      repo: 'owner/repo',
    })

    const executeYml = await readFile(executeFilePath, 'utf8')
    expect(executeYml).toContain('action: set-body')
    expect(executeYml).toContain('body: Edited body')
    const restored = await readFile(join(storageDir, filePath), 'utf8')
    expect(restored).toContain('Original body')
    const state = await loadSyncState(storageDir)
    expect(state.items['1']?.mirrorBaseline?.description).toBe('Original body')
    const recheck = analyzeMirrorEdits({
      number: 1,
      markdown: restored,
      baseline: state.items['1']?.mirrorBaseline,
    })
    expect(recheck.candidates).toEqual([])
  })
  it('preserves unconfirmed edits when confirming one extraction', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ghfs-mirror-extract-partial-'))
    tempDirs.push(dir)
    const storageDir = join(dir, '.ghfs')
    const issuesDir = join(storageDir, 'issues')
    await mkdir(issuesDir, { recursive: true })
    const canonical = renderSample()
    const baseline = createMirrorBaseline(canonical)
    const filePath = 'issues/00001-sample.md'
    const edited = canonical
      .replace('Original body', 'Edited body')
      .replace('<!-- ghfs:comments:end -->', 'Keep this new comment\n\n<!-- ghfs:comments:end -->')
    await writeFile(join(storageDir, filePath), edited, 'utf8')
    await saveSyncState(storageDir, {
      version: 2,
      items: {
        1: {
          number: 1,
          kind: 'issue',
          state: 'open',
          lastUpdatedAt: '2026-01-02T00:00:00.000Z',
          lastSyncedAt: '2026-01-03T00:00:00.000Z',
          filePath,
          mirrorBaseline: baseline,
          data: {
            item: {
              number: 1,
              kind: 'issue',
              state: 'open',
              updatedAt: '2026-01-02T00:00:00.000Z',
              createdAt: '2026-01-01T00:00:00.000Z',
              closedAt: null,
              title: 'Sample',
              body: 'Original body',
              author: 'alice',
              labels: [],
              assignees: [],
              milestone: null,
            },
            comments: [{
              id: 99,
              body: 'Existing comment',
              createdAt: '2026-01-02T00:00:00.000Z',
              updatedAt: '2026-01-02T00:00:00.000Z',
              author: 'bob',
            }],
          },
        },
      },
      executions: [],
    })
    const candidate = analyzeMirrorEdits({
      number: 1,
      markdown: edited,
      baseline,
    }).candidates.find(item => item.action === 'set-body')!
    await confirmMirrorExtraction({
      storageDirAbsolute: storageDir,
      executeFilePath: join(storageDir, 'execute.yml'),
      candidate,
    })
    const restored = await readFile(join(storageDir, filePath), 'utf8')
    expect(restored).toContain('Original body')
    expect(restored).not.toContain('Edited body')
    expect(restored).toContain('Keep this new comment')
    const next = analyzeMirrorEdits({ number: 1, markdown: restored, baseline })
    expect(next.candidates).toHaveLength(1)
    expect(next.candidates[0]?.action).toBe('add-comment')
  })
})
