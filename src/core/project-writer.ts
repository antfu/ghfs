import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdir, open, readFile, stat, unlink, utimes } from 'node:fs/promises'
import process from 'node:process'
import { join } from 'pathe'

export interface ProjectWriterOptions {
  timeoutMs?: number
  retryMs?: number
  staleMs?: number
}

const heldWriters = new AsyncLocalStorage<Set<string>>()
const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_RETRY_MS = 25
const DEFAULT_STALE_MS = 120_000

export function getProjectWriterLockPath(storageDir: string): string {
  return join(storageDir, '.write.lock')
}

export async function withProjectWriter<T>(
  storageDir: string,
  fn: () => Promise<T> | T,
  options: ProjectWriterOptions = {},
): Promise<T> {
  const held = heldWriters.getStore()
  if (held?.has(storageDir))
    return await fn()

  const { lockPath, token } = await acquireProjectWriterLock(storageDir, options)
  const nextHeld = new Set(held ?? [])
  nextHeld.add(storageDir)
  const heartbeat = setInterval(() => {
    const now = new Date()
    void utimes(lockPath, now, now).catch(() => {})
  }, Math.max(1000, Math.floor((options.staleMs ?? DEFAULT_STALE_MS) / 3)))
  heartbeat.unref?.()
  try {
    return await heldWriters.run(nextHeld, fn)
  }
  finally {
    clearInterval(heartbeat)
    await releaseLock(lockPath, token)
  }
}

async function releaseLock(lockPath: string, token: string): Promise<void> {
  try {
    const raw = await readFile(lockPath, 'utf8')
    const parsed = JSON.parse(raw) as { token?: string }
    if (parsed.token && parsed.token !== token)
      return
  }
  catch {
    return
  }
  await unlink(lockPath).catch(() => {})
}

async function acquireProjectWriterLock(storageDir: string, options: ProjectWriterOptions): Promise<{ lockPath: string, token: string }> {
  const lockPath = getProjectWriterLockPath(storageDir)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const retryMs = options.retryMs ?? DEFAULT_RETRY_MS
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS
  const startedAt = Date.now()

  await mkdir(storageDir, { recursive: true })

  while (true) {
    try {
      const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
      const handle = await open(lockPath, 'wx')
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }), 'utf8')
      }
      finally {
        await handle.close()
      }
      return { lockPath, token }
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
        throw error
    }

    if (await isStaleLock(lockPath, staleMs)) {
      await unlink(lockPath).catch(() => {})
      continue
    }

    if (Date.now() - startedAt >= timeoutMs)
      throw new Error(`Project writer lock timed out after ${timeoutMs}ms: ${lockPath}`)

    await new Promise(resolve => setTimeout(resolve, retryMs))
  }
}

async function isStaleLock(lockPath: string, staleMs: number): Promise<boolean> {
  try {
    const raw = await readFile(lockPath, 'utf8')
    const parsed = JSON.parse(raw) as { pid?: number }
    if (typeof parsed.pid === 'number') {
      try {
        process.kill(parsed.pid, 0)
        return false
      }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH')
          return true
      }
    }
  }
  catch {
    // Fall back to mtime when the lock body cannot be read.
  }
  try {
    const stats = await stat(lockPath)
    return Date.now() - stats.mtimeMs > staleMs
  }
  catch {
    return false
  }
}
