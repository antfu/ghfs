import type { PendingOp } from './types'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveActionName } from './actions'
import { compressOps } from './compress'
import { readAndValidateExecuteFile, writeExecuteFile } from './validate'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function createTempFile(content: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ghfs-reply-review-test-'))
  tempDirs.push(dir)
  const file = join(dir, 'execute.yml')
  await writeFile(file, content, 'utf8')
  return file
}

describe('reply-review-comment action', () => {
  it('resolves and validates the action', async () => {
    expect(resolveActionName('reply-review-comment')).toBe('reply-review-comment')
    const file = await createTempFile([
      '- action: reply-review-comment',
      '  number: 7',
      '  commentId: 123',
      '  body: Thanks, fixed!',
      '',
    ].join('\n'))
    await expect(readAndValidateExecuteFile(file)).resolves.toEqual([
      { action: 'reply-review-comment', number: 7, commentId: 123, body: 'Thanks, fixed!' },
    ])
  })

  it('requires positive commentId and non-empty body', async () => {
    const file = await createTempFile([
      '- action: reply-review-comment',
      '  number: 7',
      '  commentId: 0',
      '  body: ""',
      '',
    ].join('\n'))
    await expect(readAndValidateExecuteFile(file)).rejects.toThrow(/commentId/)
  })

  it('round-trips and compresses duplicate replies', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ghfs-reply-review-roundtrip-'))
    tempDirs.push(dir)
    const file = join(dir, 'execute.yml')
    const ops: PendingOp[] = [
      { action: 'reply-review-comment', number: 7, commentId: 123, body: 'Thanks!' },
      { action: 'reply-review-comment', number: 7, commentId: 123, body: 'Thanks!' },
      { action: 'reply-review-comment', number: 7, commentId: 123, body: 'One more detail' },
    ]
    await writeExecuteFile(file, ops)
    await expect(readAndValidateExecuteFile(file)).resolves.toEqual(ops)
    expect(compressOps(ops)).toEqual([
      ops[0],
      ops[2],
    ])
  })
})
