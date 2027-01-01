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

  test('saved replies follow focus in issue detail', async ({ page }) => {
    const errors = captureErrors(page)
    await page.goto(`${BASE}/1`)
    const composer = page.locator('[data-shortcut="comment-draft"]')
    const search = page.getByTestId('comment-template-search')
    const palette = page.getByTestId('command-palette-input')
    const command = page.getByTestId('command-palette-row-comment.saved-replies')

    await test.step('switch to repository replies and replace the selection', async () => {
      await composer.fill('Before | after')
      await composer.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(7, 8))
      await composer.press('ControlOrMeta+Period')
      await expect(page.getByTestId('comment-template-scope-repo')).toBeVisible()
      await expect(search).toBeFocused()
      await page.keyboard.press('Tab')
      await expect(page.getByTestId('comment-template-item')).toHaveCount(2)
      await expect(search).toBeFocused()
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('Enter')
      await expect(composer).toHaveValue('Before Please update #1. after')
      await expect(composer).toBeFocused()
      await expect(search).toBeHidden()
    })

    await test.step('reopen from the highlighted command and ignore Enter during composition', async () => {
      await composer.fill('Draft')
      await page.keyboard.press('ControlOrMeta+k')
      // Match several categories so the display order differs from the search ranking.
      await palette.fill('e')
      await command.hover()
      await expect(command).toHaveAttribute('data-selected', 'true')
      await page.keyboard.press('Enter')
      await expect(page.getByTestId('comment-template-scope-global')).toBeVisible()
      await expect(search).toBeFocused()
      await search.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
      await expect(search).toBeFocused()
      await expect(composer).toHaveValue('Draft')
      await page.keyboard.press('Enter')
      await expect(composer).toHaveValue('DraftWelcome to First single-repo issue!')
      await composer.clear()
    })

    await test.step('hide the command while Settings covers the composer', async () => {
      await page.getByTestId('navbar-settings').click()
      await expect(page.getByTestId('settings-tab-keys')).toBeVisible()
      await page.keyboard.press('ControlOrMeta+k')
      await palette.fill('Insert saved reply')
      await expect(palette).toBeFocused()
      await expect(command).toHaveCount(0)
    })

    expect(errors).toEqual([])
  })

  test('composer shortcut hints follow comment textarea focus', async ({ page }) => {
    const errors = captureErrors(page)
    await page.goto(`${BASE}/1`)
    const composer = page.locator('[data-shortcut="comment-draft"]')
    const hints = [
      page.locator('.composer-saved-kbd'),
      page.locator('.composer-close-kbd'),
      page.locator('.composer-comment-kbd'),
    ]
    for (const hint of hints)
      await expect(hint).toBeVisible()

    await composer.blur()
    for (const hint of hints)
      await expect(hint).toHaveClass(/\bop30\b/)

    await composer.fill('Draft')
    for (const hint of hints)
      await expect(hint).not.toHaveClass(/\bop30\b/)

    await composer.blur()
    for (const hint of hints)
      await expect(hint).toHaveClass(/\bop30\b/)

    expect(errors).toEqual([])
  })

  test('saved replies in Cards switch to global replies without queuing a close', async ({ page }) => {
    const errors = captureErrors(page)
    await page.goto(`${BASE}/cards`)
    await page.getByTestId('cards-empty-create').click()
    await page.getByTestId('cards-start-exclude-seen').uncheck()
    await page.getByTestId('cards-start-confirm').click()
    await expect(page.getByTestId('card-stack').getByRole('article')).toBeVisible()
    await page.keyboard.press('c')

    const dialog = page.getByRole('dialog')
    const composer = dialog.locator('[data-shortcut="comment-draft"]')
    await composer.fill('Draft: ')
    await composer.press('ControlOrMeta+Period')
    await expect(page.getByTestId('comment-template-scope-global')).toBeVisible()
    await page.keyboard.press('Tab')
    await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    await expect(composer).toHaveValue('Draft: Thanks, @octocat!')
    await expect(dialog).toBeVisible()
    await expect(page.getByTestId('comment-template-menu')).toBeHidden()
    await composer.clear()
    await page.keyboard.press('Escape')
    await page.getByTestId('cards-dismiss').click()
    await expect(page.getByTestId('navbar')).toBeVisible()
    await page.keyboard.press('q')
    await expect(page.getByTestId('queue-panel')).toContainText('No operations queued')
    expect(errors).toEqual([])
  })

  test('direct /cards reload shows the active project queue in single-project mode', async ({ page }) => {
    const errors = captureErrors(page)
    await page.goto(`${BASE}/1`)
    const composer = page.locator('[data-shortcut="comment-draft"]')
    await composer.fill('Queued from issue')
    await composer.press('ControlOrMeta+Enter')
    await expect(page.getByTestId('queue-badge')).toHaveText('1')

    await page.goto(`${BASE}/cards`)
    const queueToggle = page.getByTestId('cards-queue-toggle')
    await expect(queueToggle).toContainText('1')
    await queueToggle.click()
    const panel = page.getByTestId('queue-panel')
    await expect(panel.getByTestId('queue-entry')).toHaveCount(1)
    await expect(panel).toContainText('Queued from issue')
    await panel.getByTestId('queue-entry-remove').click()
    await expect(panel).toContainText('No operations queued')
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
