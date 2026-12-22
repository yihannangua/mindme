import { expect, test } from '@playwright/test'

const latestRelease = {
  tag_name: 'v1.0.10',
  name: 'v1.0.10 — 版本更新',
  html_url: 'https://github.com/yihannangua/mindme/releases/tag/v1.0.10',
  published_at: '2026-12-18T00:00:00Z',
  draft: false,
  prerelease: false,
}

const RELEASE_API = 'https://api.github.com/repos/yihannangua/mindme/releases/latest'

test('发现新版本时显示提示，打开部署指南并复制 Agent 部署指令', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => undefined)
  await page.route(RELEASE_API, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(latestRelease),
    }),
  )
  await page.goto('/')
  await expect(page.getByText('本地已保存', { exact: true })).toBeVisible()
  const notice = page.getByRole('button', {
    name: '发现新版本 v1.0.10，查看更新方式',
    exact: true,
  })
  await expect(notice).toBeVisible()
  await notice.click()
  const dialog = page.getByRole('dialog')
  await expect(
    dialog.getByRole('heading', { name: '发现新版本 v1.0.10', exact: true }),
  ).toBeVisible()
  await expect(
    dialog.getByRole('link', { name: /在 GitHub 查看 v1\.0\.10 Release/ }),
  ).toHaveAttribute('href', latestRelease.html_url)
  await expect(dialog.getByRole('tab', { name: '服务器部署', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  )
  await expect(dialog.getByRole('heading', { name: '服务器部署', exact: true })).toBeVisible()
  await expect(dialog.getByRole('link', { name: /查看自托管部署文档/ })).toBeVisible()
  await dialog.getByRole('tab', { name: '本地部署', exact: true }).click()
  await expect(dialog.getByRole('heading', { name: '本地部署', exact: true })).toBeVisible()
  await expect(dialog.getByText('npm run build:server', { exact: false })).toBeVisible()
  await dialog.getByRole('tab', { name: '交给 Agent', exact: true }).click()
  const prompt = dialog.getByLabel('Agent 部署指令')
  await expect(prompt).toHaveValue(/v1\.0\.10/)
  await expect(prompt).toHaveValue(/https:\/\/github\.com\/yihannangua\/mindme/)
  await expect(prompt).toHaveValue(/不要重置数据库/)
  await dialog.getByRole('button', { name: '复制部署指令', exact: true }).click()
  await expect(dialog.getByText('已复制部署指令')).toBeVisible()
  await expect(page.getByLabel('当前版本 v1.0.9', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})

test('当前服务已部署新版本时优先提示刷新页面', async ({ page }) => {
  await page.route(RELEASE_API, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(latestRelease),
    }),
  )
  await page.route('**/api/health', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        version: '1.0.10',
        schemaVersion: 1,
        capabilities: { nodeStyleFields: true, agentReadonly: true },
        backend: 'node-sqlite',
        migrationReady: true,
      }),
    }),
  )
  await page.goto('/')
  await expect(page.getByText('本地已保存', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '发现新版本 v1.0.10，查看更新方式', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText('当前服务已部署 v1.0.10')).toBeVisible()
  await expect(dialog.getByRole('button', { name: '刷新页面', exact: true })).toBeVisible()
  await expect(dialog.getByRole('tab', { name: '服务器部署', exact: true })).toHaveCount(0)
})

test('已部署新版本时点击刷新会保存并保留本地脑图数据', async ({ page }) => {
  await page.route(RELEASE_API, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(latestRelease),
    }),
  )
  await page.route('**/api/health', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        version: '1.0.10',
        schemaVersion: 1,
        capabilities: { nodeStyleFields: true, agentReadonly: true },
        backend: 'node-sqlite',
        migrationReady: true,
      }),
    }),
  )
  await page.goto('/')
  await expect(page.getByText('本地已保存', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '节点 我的第一个脑图', exact: true }).dblclick()
  await page.getByLabel('编辑节点文字').fill('刷新前保存')
  await page.getByLabel('编辑节点文字').press('Enter')
  await expect(page.getByText('本地已保存', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '发现新版本 v1.0.10，查看更新方式', exact: true }).click()
  const dialog = page.getByRole('dialog')
  const loaded = page.waitForEvent('load')
  await dialog.getByRole('button', { name: '刷新页面', exact: true }).click()
  await loaded
  await expect(page.getByRole('button', { name: '节点 刷新前保存', exact: true })).toBeVisible()
})

test('当前版本与 GitHub 最新版本相同时不显示更新提示', async ({ page }) => {
  await page.route(RELEASE_API, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ...latestRelease,
        tag_name: 'v1.0.9',
        html_url: 'https://github.com/yihannangua/mindme/releases/tag/v1.0.9',
      }),
    }),
  )
  await page.goto('/')
  await expect(page.getByText('本地已保存', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /发现新版本/ })).toHaveCount(0)
})

test('账号与同步弹窗显示当前和最新版本，可手动检测并查看更新方式', async ({ page }) => {
  let requests = 0
  await page.route(RELEASE_API, (route) => {
    requests += 1
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(latestRelease),
    })
  })
  await page.goto('/')
  await expect(page.getByText('本地已保存', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '账号与同步', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: '版本更新', exact: true })).toBeVisible()
  await expect(dialog.getByText('v1.0.9', { exact: true })).toBeVisible()
  await expect(dialog.getByText('发现新版本 v1.0.10', { exact: true })).toBeVisible()
  await expect(dialog.getByRole('button', { name: '查看更新方式', exact: true })).toBeVisible()
  const detect = dialog.getByRole('button', { name: '检测新版本', exact: true })
  await expect(detect).toBeEnabled()
  const before = requests
  await detect.click()
  await expect.poll(() => requests).toBeGreaterThan(before)
  await expect(dialog.getByText('发现新版本 v1.0.10', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: '查看更新方式', exact: true }).click()
  await expect(
    page.getByRole('dialog').getByRole('heading', { name: '发现新版本 v1.0.10', exact: true }),
  ).toBeVisible()
})

test('手动检测会绕过新鲜缓存立即探测，并在发现新版本后显示顶部提示', async ({ page }) => {
  let requests = 0
  await page.addInitScript(() => {
    localStorage.setItem(
      'mindme.update.v1',
      JSON.stringify({
        repository: 'yihannangua/mindme',
        release: {
          repository: 'yihannangua/mindme',
          version: '1.0.9',
          tag: 'v1.0.9',
          url: 'https://github.com/yihannangua/mindme/releases/tag/v1.0.9',
        },
        checkedAt: Date.now(),
      }),
    )
  })
  await page.route(RELEASE_API, (route) => {
    requests += 1
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(latestRelease),
    })
  })
  await page.goto('/')
  await expect(page.getByText('本地已保存', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '账号与同步', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText('已是最新版本 v1.0.9', { exact: true })).toBeVisible()
  expect(requests).toBe(0)
  await dialog.getByRole('button', { name: '检测新版本', exact: true }).click()
  await expect.poll(() => requests).toBe(1)
  await expect(dialog.getByText('发现新版本 v1.0.10', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(
    page.getByRole('button', { name: '发现新版本 v1.0.10，查看更新方式', exact: true }),
  ).toBeVisible()
})

test('关闭自动检测后刷新不自动请求，设置持久化且手动检测仍可用', async ({ page }) => {
  let requests = 0
  await page.route(RELEASE_API, (route) => {
    requests += 1
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(latestRelease),
    })
  })
  await page.goto('/')
  await expect(page.getByText('本地已保存', { exact: true })).toBeVisible()
  await expect.poll(() => requests).toBeGreaterThan(0)
  await page.getByRole('button', { name: '账号与同步', exact: true }).click()
  const dialog = page.getByRole('dialog')
  const toggle = dialog.getByRole('switch', { name: '自动检测新版本' })
  await expect(toggle).toBeChecked()
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('mindme.update.settings.v1')))
    .toContain('"autoCheck":false')
  await page.evaluate(() => localStorage.removeItem('mindme.update.v1'))
  await page.reload()
  await expect(page.getByText('本地已保存', { exact: true })).toBeVisible()
  const before = requests
  await page.waitForTimeout(400)
  expect(requests).toBe(before)
  await page.getByRole('button', { name: '账号与同步', exact: true }).click()
  const reloaded = page.getByRole('dialog')
  await expect(reloaded.getByRole('switch', { name: '自动检测新版本' })).not.toBeChecked()
  await expect(reloaded.getByText('尚未检测', { exact: true })).toBeVisible()
  await reloaded.getByRole('button', { name: '检测新版本', exact: true }).click()
  await expect.poll(() => requests).toBe(before + 1)
  await expect(reloaded.getByText('发现新版本 v1.0.10', { exact: true })).toBeVisible()
  await reloaded.getByRole('switch', { name: '自动检测新版本' }).check()
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('mindme.update.settings.v1')))
    .toContain('"autoCheck":true')
})

test('手动检测失败时显示明确反馈，自动失败不弹顶部提示', async ({ page }) => {
  let requests = 0
  await page.route(RELEASE_API, (route) => {
    requests += 1
    return route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'temporarily unavailable' }),
    })
  })
  await page.goto('/')
  await expect(page.getByText('本地已保存', { exact: true })).toBeVisible()
  await expect.poll(() => requests).toBeGreaterThan(0)
  await expect(page.getByRole('button', { name: /发现新版本/ })).toHaveCount(0)
  await page.getByRole('button', { name: '账号与同步', exact: true }).click()
  const dialog = page.getByRole('dialog')
  const detect = dialog.getByRole('button', { name: '检测新版本', exact: true })
  await expect(detect).toBeEnabled()
  await detect.click()
  await expect(dialog.getByText('检测失败', { exact: true })).toBeVisible()
  await expect(dialog.getByRole('alert')).toContainText('503')
})
