import { expect, test } from '@playwright/test'

const latestRelease = {
  tag_name: 'v1.0.3',
  name: 'v1.0.3 — 版本更新',
  html_url: 'https://github.com/yihannangua/mindme/releases/tag/v1.0.3',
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
    name: '发现新版本 v1.0.3，查看更新方式',
    exact: true,
  })
  await expect(notice).toBeVisible()
  await notice.click()
  const dialog = page.getByRole('dialog')
  await expect(
    dialog.getByRole('heading', { name: '发现新版本 v1.0.3', exact: true }),
  ).toBeVisible()
  await expect(
    dialog.getByRole('link', { name: /在 GitHub 查看 v1\.0\.3 Release/ }),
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
  await expect(prompt).toHaveValue(/v1\.0\.3/)
  await expect(prompt).toHaveValue(/https:\/\/github\.com\/yihannangua\/mindme/)
  await expect(prompt).toHaveValue(/不要重置数据库/)
  await dialog.getByRole('button', { name: '复制部署指令', exact: true }).click()
  await expect(dialog.getByText('已复制部署指令')).toBeVisible()
  await expect(page.getByLabel('当前版本 v1.0.2', { exact: true })).toBeVisible()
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
        version: '1.0.3',
        schemaVersion: 1,
        capabilities: { nodeStyleFields: true, agentReadonly: true },
        backend: 'node-sqlite',
        migrationReady: true,
      }),
    }),
  )
  await page.goto('/')
  await expect(page.getByText('本地已保存', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '发现新版本 v1.0.3，查看更新方式', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText('当前服务已部署 v1.0.3')).toBeVisible()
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
        version: '1.0.3',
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
  await page.getByRole('button', { name: '发现新版本 v1.0.3，查看更新方式', exact: true }).click()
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
        tag_name: 'v1.0.2',
        html_url: 'https://github.com/yihannangua/mindme/releases/tag/v1.0.2',
      }),
    }),
  )
  await page.goto('/')
  await expect(page.getByText('本地已保存', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /发现新版本/ })).toHaveCount(0)
})
