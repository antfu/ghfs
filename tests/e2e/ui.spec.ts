import { expect, test } from '@playwright/test'

// Intentionally minimal — see tests/e2e/TODO.md for the assertions we want to
// restore once the UI surface stops moving every other day.

const BASE = 'http://127.0.0.1:7910'

function captureErrors(page: import('@playwright/test').Page): string[] {
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  return errors
}

test.describe('ui mode smoke', () => {
  test('GET / renders the project view', async ({ page }) => {
    const errors = captureErrors(page)
    await page.goto(`${BASE}/`)
    await expect(page.locator('[data-testid="navbar"]')).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('[data-testid="item-row"]').first()).toBeVisible({ timeout: 10_000 })
    expect(errors).toEqual([])
  })

  test('GET /1 deep-links to a selected item', async ({ page }) => {
    const errors = captureErrors(page)
    await page.goto(`${BASE}/1`)
    await expect(page.locator('[data-testid="navbar"]')).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('[data-testid="item-row"][data-item-number="1"]')).toBeVisible({ timeout: 10_000 })
    expect(errors).toEqual([])
  })

  test('GET /graph renders the cluster canvas and toggles back to the list', async ({ page }) => {
    const errors = captureErrors(page)
    await page.goto(`${BASE}/graph`)
    await expect(page.locator('[data-testid="graph-canvas"]')).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('[data-testid="graph-page"]')).toContainText('5 items')
    await page.locator('[data-testid="navbar-graph-toggle"]').click()
    await expect(page.locator('[data-testid="item-row"]').first()).toBeVisible({ timeout: 10_000 })
    expect(errors).toEqual([])
  })

  test('Settings → API keys shows where each key comes from', async ({ page }) => {
    const errors = captureErrors(page)
    await page.goto(`${BASE}/`)
    await expect(page.locator('[data-testid="navbar"]')).toBeVisible({ timeout: 10_000 })
    await page.locator('[data-testid="navbar-settings"]').click()
    await page.locator('[data-testid="settings-tab-keys"]').click()
    // The e2e server runs with GH_TOKEN=fake-for-tests and no gateway key.
    await expect(page.locator('[data-testid="settings-github-token-status"]')).toHaveText('Using GH_TOKEN from the environment.')
    await expect(page.locator('[data-testid="settings-ai-key-status"]')).toHaveText('Not set.')
    await expect(page.locator('[data-testid="settings-keys-save"]')).toBeDisabled()
    expect(errors).toEqual([])
  })

  test('clicking an item updates the URL to /N (no double slash)', async ({ page }) => {
    const errors = captureErrors(page)
    await page.goto(`${BASE}/`)
    await expect(page.locator('[data-testid="navbar"]')).toBeVisible({ timeout: 10_000 })

    const row = page.locator('[data-testid="item-row"]').first()
    await expect(row).toBeVisible({ timeout: 10_000 })
    const number = await row.getAttribute('data-item-number')

    await row.click()
    // Regression: UI-mode selection must produce `/N`, never `//N` (which
    // vue-router can't match — see useSelectedItemSync.buildBase).
    await expect(page).toHaveURL(`${BASE}/${number}`)
    // The selected row is still mounted (view not torn down by a bad redirect).
    await expect(page.locator(`[data-testid="item-row"][data-item-number="${number}"]`)).toBeVisible()
    expect(errors).toEqual([])
  })

  test('Cmd+. opens saved replies from the comment composer', async ({ page }) => {
    const errors = captureErrors(page)
    await page.goto(`${BASE}/1`)
    const composer = page.locator('[data-shortcut="comment-draft"]')
    await composer.press('ControlOrMeta+Period')
    await expect(page.getByTestId('comment-template-item').first()).toBeVisible()
    await expect(page.getByTestId('comment-template-search')).toBeFocused()

    await page.keyboard.press('Enter')
    await expect(composer).toHaveValue(/\S/)
    await composer.clear()
    expect(errors).toEqual([])
  })

  test('Cmd+K opens the command palette and filters by query', async ({ page }) => {
    const errors = captureErrors(page)
    await page.goto(`${BASE}/`)
    await expect(page.locator('[data-testid="navbar"]')).toBeVisible({ timeout: 10_000 })

    await page.keyboard.press('ControlOrMeta+k')
    await expect(page.locator('[data-testid="command-palette"]')).toBeVisible()
    await expect(page.locator('[data-testid="command-palette-input"]')).toBeFocused()

    // Typing narrows the visible rows; "sync" should match action.sync.
    await page.locator('[data-testid="command-palette-input"]').fill('sync')
    await expect(page.locator('[data-testid="command-palette-row-action.sync"]')).toBeVisible()

    // Escape closes the palette.
    await page.keyboard.press('Escape')
    await expect(page.locator('[data-testid="command-palette"]')).toBeHidden()

    expect(errors).toEqual([])
  })

  test('Cmd+Shift+P opens the command palette as an alias', async ({ page }) => {
    const errors = captureErrors(page)
    await page.goto(`${BASE}/`)
    await expect(page.locator('[data-testid="navbar"]')).toBeVisible({ timeout: 10_000 })

    await page.keyboard.press('ControlOrMeta+Shift+p')
    await expect(page.locator('[data-testid="command-palette"]')).toBeVisible()
    expect(errors).toEqual([])
  })

  test('? opens the help overlay with grouped categories', async ({ page }) => {
    const errors = captureErrors(page)
    await page.goto(`${BASE}/`)
    await expect(page.locator('[data-testid="navbar"]')).toBeVisible({ timeout: 10_000 })

    await page.keyboard.press('?')
    await expect(page.locator('[data-testid="help-overlay"]')).toBeVisible()
    await expect(page.locator('[data-testid="help-overlay"]').getByText('Navigate', { exact: true })).toBeVisible()
    expect(errors).toEqual([])
  })
})
