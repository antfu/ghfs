import { expect, test } from '@playwright/test'

// Intentionally minimal — see tests/e2e/TODO.md for the assertions we want to
// restore once the hub surface stops moving every other day.

const BASE = 'http://127.0.0.1:7911'

function captureErrors(page: import('@playwright/test').Page): string[] {
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  return errors
}

test.describe('hub smoke', () => {
  test('GET / renders project cards', async ({ page }) => {
    const errors = captureErrors(page)
    await page.goto(`${BASE}/`)
    await expect(page.locator('[data-testid="navbar"]')).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('[data-testid="hub-project-card"]').first()).toBeVisible({ timeout: 15_000 })
    expect(errors).toEqual([])
  })

  test('GET /recent renders', async ({ page }) => {
    const errors = captureErrors(page)
    await page.goto(`${BASE}/recent`)
    await expect(page.locator('[data-testid="navbar"]')).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('[data-testid="hub-recent-page"]')).toBeVisible({ timeout: 10_000 })
    expect(errors).toEqual([])
  })

  test('saved replies use the current card after switching repositories', async ({ page }) => {
    const errors = captureErrors(page)
    await page.goto(`${BASE}/cards`)
    await page.getByTestId('cards-empty-create').click()
    await page.getByTestId('cards-start-exclude-seen').uncheck()
    await page.getByTestId('cards-start-confirm').click()

    // Only project A has repository replies. The most recent issue belongs to B.
    const stack = page.getByTestId('card-stack')
    const repo = stack.getByTestId('detail-repo-line')
    await expect(repo).toHaveText(['ghfs-test/project-b'])
    await page.keyboard.press('c')
    const composer = page.getByRole('dialog').locator('[data-shortcut="comment-draft"]')
    await composer.fill('Draft: ')
    await page.getByRole('button', { name: 'Close with comment' }).focus()
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByTestId('command-palette-input').fill('Insert saved reply')
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('comment-template-menu')).toHaveAttribute('aria-busy', 'false')
    await expect(page.getByTestId('comment-template-item')).toHaveCount(1)
    await expect(composer).toBeFocused()
    await page.keyboard.press('Tab')
    await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    await expect(composer).toHaveValue('Draft: Thanks, @octocat!')
    await composer.clear()
    await page.keyboard.press('Escape')
    await expect(composer).toBeHidden()

    await page.keyboard.press('n')
    await expect(page.getByTestId('cards-previous')).toBeEnabled()
    await expect(repo).toHaveText(['ghfs-test/project-a'])
    const title = await stack.getByTestId('detail-title').textContent()
    await page.keyboard.press('c')
    await composer.press('ControlOrMeta+Period')
    await expect(page.getByTestId('comment-template-scope-repo')).toBeVisible()
    await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    await expect(composer).toHaveValue(`Welcome to ${title}!`)
    await composer.clear()
    await page.keyboard.press('Escape')
    await page.getByTestId('cards-dismiss').click()
    await expect(page.getByTestId('navbar')).toBeVisible()
    expect(errors).toEqual([])
  })

  test('clicking a card opens /{owner}/{repo}', async ({ page }) => {
    const errors = captureErrors(page)
    await page.goto(`${BASE}/`)
    const card = page.locator('[data-testid="hub-project-card"]').first()
    const repo = await card.getAttribute('data-project-repo')
    expect(repo).toBeTruthy()
    await card.click()
    await expect(page).toHaveURL(`${BASE}/${repo}`)
    await expect(page.locator('[data-testid="navbar"]')).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('[data-testid="item-row"]').first()).toBeVisible({ timeout: 10_000 })
    expect(errors).toEqual([])
  })

  test('deep link to /{owner}/{repo}/{number} renders with selection', async ({ page }) => {
    const errors = captureErrors(page)
    // Discover a real project repo by visiting hub home first.
    await page.goto(`${BASE}/`)
    const repo = await page.locator('[data-testid="hub-project-card"]').first().getAttribute('data-project-repo')
    expect(repo).toBeTruthy()
    await page.goto(`${BASE}/${repo}/1`)
    await expect(page.locator('[data-testid="navbar"]')).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('[data-testid="item-row"][data-item-number="1"]')).toBeVisible({ timeout: 10_000 })
    expect(errors).toEqual([])
  })

  test('serves the favicon from a project deep link', async ({ page }) => {
    await page.goto(`${BASE}/ghfs-test/project-a/1`)

    const href = await page.locator('link[rel="icon"]').evaluate((link: HTMLLinkElement) => link.href)
    const favicon = await page.request.get(href)
    await expect(favicon).toBeOK()
    expect(favicon.headers()['content-type']).toContain('image/svg+xml')
  })

  test('legacy /hub* URLs redirect to new paths', async ({ page }) => {
    const errors = captureErrors(page)
    await page.goto(`${BASE}/hub`)
    await expect(page).toHaveURL(`${BASE}/`)
    await expect(page.locator('[data-testid="hub-project-card"]').first()).toBeVisible({ timeout: 15_000 })

    await page.goto(`${BASE}/hub/recent`)
    await expect(page).toHaveURL(`${BASE}/recent`)
    await expect(page.locator('[data-testid="hub-recent-page"]')).toBeVisible({ timeout: 10_000 })

    expect(errors).toEqual([])
  })

  test('GitHub-shaped /{owner}/{repo}/{issues|pull|pulls}/{n} URLs redirect', async ({ page }) => {
    const errors = captureErrors(page)
    await page.goto(`${BASE}/`)
    const repo = await page.locator('[data-testid="hub-project-card"]').first().getAttribute('data-project-repo')
    expect(repo).toBeTruthy()

    await page.goto(`${BASE}/${repo}/issues/1`)
    await expect(page).toHaveURL(`${BASE}/${repo}/1`)
    await expect(page.locator('[data-testid="item-row"][data-item-number="1"]')).toBeVisible({ timeout: 10_000 })

    await page.goto(`${BASE}/${repo}/pull/1`)
    await expect(page).toHaveURL(`${BASE}/${repo}/1`)

    await page.goto(`${BASE}/${repo}/pulls/1`)
    await expect(page).toHaveURL(`${BASE}/${repo}/1`)

    expect(errors).toEqual([])
  })
})
