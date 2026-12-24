import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { afterEach, describe, expect, it } from 'vitest'
import { getProjectWriterLockPath, withProjectWriter } from './project-writer'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function createDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ghfs-project-writer-test-'))
  tempDirs.push(dir)
  return dir
}

describe('withProjectWriter', () => {
  it('serializes concurrent writers for one project', async () => {
    const dir = await createDir()
    const events: string[] = []

    const first = withProjectWriter(dir, async () => {
      events.push('first-start')
      await new Promise(resolve => setTimeout(resolve, 30))
      events.push('first-end')
    })
    await new Promise(resolve => setTimeout(resolve, 5))
    const second = withProjectWriter(dir, async () => {
      events.push('second-start')
      events.push('second-end')
    })

    await Promise.all([first, second])
    expect(events).toEqual(['first-start', 'first-end', 'second-start', 'second-end'])
  })

  it('is reentrant inside the same async context', async () => {
    const dir = await createDir()
    const result = await withProjectWriter(dir, async () => {
      return withProjectWriter(dir, () => 'nested')
    })
    expect(result).toBe('nested')
  })

  it('removes the lock file after completion and after errors', async () => {
    const dir = await createDir()
    await withProjectWriter(dir, () => 'ok')
    expect(await pathExists(getProjectWriterLockPath(dir))).toBe(false)

    await expect(withProjectWriter(dir, async () => {
      throw new Error('boom')
    })).rejects.toThrow('boom')
    expect(await pathExists(getProjectWriterLockPath(dir))).toBe(false)
  })

  it('times out when another writer holds the lock', async () => {
    const dir = await createDir()
    await mkdir(dir, { recursive: true })
    await writeFile(getProjectWriterLockPath(dir), JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8')

    await expect(withProjectWriter(dir, () => 'never', { timeoutMs: 40, retryMs: 10 }))
      .rejects
      .toThrow(/writer lock timed out/)
  })
})

async function pathExists(path: string): Promise<boolean> {
  try {
    await import('node:fs/promises').then(fs => fs.access(path))
    return true
  }
  catch {
    return false
  }
}
