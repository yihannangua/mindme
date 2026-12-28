import { writeFile } from 'node:fs/promises'
import { expect, test, type BrowserContext } from '@playwright/test'
import { chooseOption } from './select-helpers'
const base = process.env.MINDME_TEST_ORIGIN ?? 'http://localhost:8791'
async function login(context: BrowserContext) {
  const response = await context.request.post(`${base}/auth/dev-login`, {
    headers: { origin: base },
    data: {},
  })
  expect(response.status()).toBe(200)
  return (await (await context.request.get(`${base}/auth/session`)).json()) as {
    authenticated: boolean
    csrf: string
  }
}
test('节点字体、字号和背景跨设备同步并在重新打开后保留', async ({ browser }) => {
  const a = await browser.newContext(),
    b = await browser.newContext()
  try {
    await login(a)
    await login(b)
    const pageA = await a.newPage(),
      pageB = await b.newPage()
    const title = `样式同步-${Date.now()}`
    await pageA.goto(base)
    await expect(pageA.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    await pageA.getByRole('button', { name: '新建脑图', exact: true }).first().click()
    await pageA.getByLabel('脑图名称').fill(title)
    await pageA.getByRole('button', { name: '创建脑图', exact: true }).click()
    await pageA.getByRole('button', { name: `节点 ${title}`, exact: true }).click()
    await chooseOption(pageA, pageA.getByLabel('字体', { exact: true }), '衬线')
    await chooseOption(pageA, pageA.getByLabel('字号', { exact: true }), '30 px')
    await pageA.getByRole('button', { name: '背景色 #273b48' }).click()
    await expect(pageA.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    await pageB.goto(base)
    await expect(
      pageB.getByRole('navigation').getByRole('button', { name: title, exact: true }),
    ).toBeVisible({ timeout: 20000 })
    await pageB.getByRole('navigation').getByRole('button', { name: title, exact: true }).click()
    const root = pageB.getByRole('button', { name: `节点 ${title}`, exact: true })
    await expect(root.locator('text.node-label')).toHaveCSS('font-size', '30px')
    await expect(root.locator('rect').first()).toHaveCSS('fill', 'rgb(39, 59, 72)')
    await root.click()
    await expect(pageB.getByLabel('字体', { exact: true })).toContainText('衬线')
    await pageB.reload()
    await expect(root.locator('text.node-label')).toHaveCSS('font-size', '30px')
    await expect(root.locator('rect').first()).toHaveCSS('fill', 'rgb(39, 59, 72)')
  } finally {
    await a.close()
    await b.close()
  }
})
test('HTTP 鉴权、CSRF、越权、路由边界与退出后会话失效', async ({ browser }) => {
  const anonymous = await browser.newContext(),
    authenticated = await browser.newContext()
  expect((await anonymous.request.post(`${base}/api/sync`, { data: {} })).status()).toBe(401)
  expect(
    (
      await anonymous.request.post(`${base}/auth/dev-login`, {
        headers: { origin: 'https://evil.example' },
        data: {},
      })
    ).status(),
  ).toBe(403)
  const session = await login(authenticated)
  expect(session.authenticated).toBe(true)
  expect(
    (
      await authenticated.request.post(`${base}/api/sync`, {
        data: { schemaVersion: 1, since: 0, operations: [] },
      })
    ).status(),
  ).toBe(403)
  const headers = { origin: base, 'X-CSRF-Token': session.csrf }
  const valid = await authenticated.request.post(`${base}/api/sync`, {
    headers,
    data: { schemaVersion: 1, since: 0, operations: [] },
  })
  expect(valid.status()).toBe(200)
  expect((await valid.json()).schemaVersion).toBe(1)
  expect((await authenticated.request.get(`${base}/api/not-found`)).status()).toBe(404)
  const staticPage = await anonymous.request.get(`${base}/nested/spa-route`)
  expect(staticPage.headers()['content-type']).toContain('text/html')
  expect(staticPage.headers()['x-content-type-options']).toBe('nosniff')
  expect(staticPage.headers()['content-security-policy']).toContain("frame-ancestors 'none'")
  expect(staticPage.headers()['content-security-policy']).toContain('https://api.github.com')
  expect(staticPage.headers()['cross-origin-opener-policy']).toBe('same-origin-allow-popups')
  const cachedWorker = await anonymous.request.get(`${base}/sw.js`)
  expect(cachedWorker.headers()['cache-control']).toBe('no-cache')
  const cookies = await authenticated.cookies(),
    oldCookie = cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ')
  expect((await authenticated.request.post(`${base}/auth/logout`, { headers })).status()).toBe(200)
  expect(
    (
      await anonymous.request.post(`${base}/api/sync`, {
        headers: { ...headers, cookie: oldCookie },
        data: { schemaVersion: 1, since: 0, operations: [] },
      })
    ).status(),
  ).toBe(401)
  await anonymous.close()
  await authenticated.close()
})
test('两台设备新建、字段合并、离线重连与删除冲突找回', async ({ browser }, info) => {
  const a = await browser.newContext(),
    b = await browser.newContext()
  await login(a)
  await login(b)
  const pageA = await a.newPage(),
    pageB = await b.newPage(),
    title = `同步验收-${Date.now()}`
  const errors: string[] = []
  pageA.on('pageerror', (e) => errors.push(e.message))
  pageB.on('pageerror', (e) => errors.push(e.message))
  await pageA.goto(base)
  await expect(pageA.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
    timeout: 20000,
  })
  await pageA.getByRole('button', { name: '新建脑图', exact: true }).first().click()
  await pageA.getByLabel('脑图名称').fill(title)
  await pageA.getByRole('button', { name: '创建脑图', exact: true }).click()
  const rootA = pageA.getByRole('button', { name: `节点 ${title}`, exact: true })
  await expect(rootA).toBeVisible()
  await rootA.click()
  await pageA.getByLabel('脑图画布', { exact: true }).press('Tab')
  const nodeA = pageA.getByRole('button', { name: '节点 新主题', exact: true })
  await nodeA.dblclick()
  await pageA.getByLabel('编辑节点文字').fill('共享子主题')
  await pageA.getByLabel('编辑节点文字').press('Enter')
  await expect(pageA.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
    timeout: 15000,
  })
  await pageB.goto(base)
  await expect(pageB.getByRole('button', { name: title, exact: true })).toBeVisible({
    timeout: 15000,
  })
  await pageB.getByRole('navigation').getByRole('button', { name: title, exact: true }).click()
  const nodeB = pageB.getByRole('button', { name: '节点 共享子主题', exact: true })
  await expect(nodeB).toBeVisible({ timeout: 15000 })
  await nodeB.click()
  await pageB.getByRole('button', { name: '旗子 blue', exact: true }).click()
  await pageA.getByRole('button', { name: '节点 共享子主题', exact: true }).dblclick()
  await pageA.getByLabel('编辑节点文字').fill('修改了文字')
  await pageA.getByLabel('编辑节点文字').press('Enter')
  const changedB = pageB.getByRole('button', { name: '节点 修改了文字', exact: true })
  await expect(changedB).toBeVisible({ timeout: 15000 })
  await changedB.click()
  await expect(pageB.getByRole('button', { name: '旗子 blue', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(pageB.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
    timeout: 15000,
  })
  await b.setOffline(true)
  await changedB.dblclick()
  await pageB.getByLabel('编辑节点文字').fill('离线本机修改')
  await pageB.getByLabel('编辑节点文字').press('Enter')
  await expect(pageB.getByText('本地已保存', { exact: true })).toBeVisible()
  await pageA.getByRole('button', { name: '节点 修改了文字', exact: true }).dblclick()
  await pageA.getByLabel('编辑节点文字').fill('稍后在线修改')
  await pageA.getByLabel('编辑节点文字').press('Enter')
  await expect(pageA.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
    timeout: 15000,
  })
  await b.setOffline(false)
  await expect(pageB.getByRole('button', { name: '节点 稍后在线修改', exact: true })).toBeVisible({
    timeout: 15000,
  })
  await pageB.getByRole('button', { name: /冲突草稿 ·/ }).click()
  await expect(pageB.getByLabel('冲突草稿内容')).toHaveValue(/离线本机修改/)
  await pageB.getByLabel('关闭对话框').click()
  await pageA.getByRole('button', { name: '节点 稍后在线修改', exact: true }).click()
  await pageA.getByRole('button', { name: '删除分支', exact: true }).click()
  await expect(pageA.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
    timeout: 15000,
  })
  await expect(pageB.getByRole('button', { name: '节点 稍后在线修改', exact: true })).toHaveCount(
    0,
    { timeout: 15000 },
  )
  await pageA.getByRole('button', { name: '撤销', exact: true }).click()
  await expect(pageB.getByRole('button', { name: '节点 稍后在线修改', exact: true })).toBeVisible({
    timeout: 15000,
  })
  const latencyMs: number[] = []
  for (let i = 0; i < 3; i++) {
    const current = i ? `同步延迟样本 ${i - 1}` : '稍后在线修改'
    await pageA.getByRole('button', { name: `节点 ${current}`, exact: true }).dblclick()
    await pageA.getByLabel('编辑节点文字').fill(`同步延迟样本 ${i}`)
    const start = Date.now()
    await pageA.getByLabel('编辑节点文字').press('Enter')
    await expect(
      pageB.getByRole('button', { name: `节点 同步延迟样本 ${i}`, exact: true }),
    ).toBeVisible({ timeout: 15000 })
    latencyMs.push(Date.now() - start)
  }
  const metrics = {
    date: '2026-10-16',
    environment: process.env.MINDME_TEST_ORIGIN
      ? '本机 Node/SQLite 独立服务器，两个隔离 Chromium 会话，非公网时延'
      : '本机 Cloudflare 模拟器，两个隔离 Chromium 会话，非公网时延',
    onlineLatencyMs: latencyMs,
    targetPassed: latencyMs.every((ms) => ms <= 2000),
  }
  await writeFile(info.outputPath('sync-performance.json'), JSON.stringify(metrics, null, 2))
  await info.attach('在线同步延迟', {
    body: JSON.stringify(metrics, null, 2),
    contentType: 'application/json',
  })
  expect(latencyMs.every((ms) => ms <= 2000)).toBe(true)
  expect(errors).toEqual([])
  await a.close()
  await b.close()
})

test('生产应用壳缓存支持已访问设备断网后刷新和继续编辑', async ({ browser }) => {
  const context = await browser.newContext(),
    page = await context.newPage()
  await page.goto(base)
  await expect(page.getByText('本地已保存', { exact: true })).toBeVisible()
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true))
  await page.reload()
  await expect(page.getByText('本地已保存', { exact: true })).toBeVisible()
  const node = page.locator('.root-node').first()
  await node.dblclick()
  await page.getByLabel('编辑节点文字').fill('应用壳离线验收')
  await page.getByLabel('编辑节点文字').press('Enter')
  await expect(page.getByText('本地已保存', { exact: true })).toBeVisible()
  await context.setOffline(true)
  await page.reload()
  await expect(page.getByRole('button', { name: '节点 应用壳离线验收', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '节点 应用壳离线验收', exact: true }).dblclick()
  await page.getByLabel('编辑节点文字').fill('断网刷新后继续编辑')
  await page.getByLabel('编辑节点文字').press('Enter')
  await expect(page.getByText('本地已保存', { exact: true })).toBeVisible()
  await context.close()
})

test('同批永久删除后复用名称不会触发 SQLite 中间状态的唯一约束', async ({ browser }) => {
  const { createMap } = await import('../../src/domain/model')
  const { execute } = await import('../../src/domain/commands')
  const { diffSpace } = await import('../../src/domain/operations')
  const context = await browser.newContext(),
    session = await login(context),
    headers = { origin: base, 'X-CSRF-Token': session.csrf }
  const sync = async (since: number, operations: unknown[]) =>
    context.request.post(`${base}/api/sync`, {
      headers,
      data: { schemaVersion: 1, since, operations },
    })
  const initial = await (await sync(0, [])).json(),
    ctx = { now: Date.now(), id: () => crypto.randomUUID() },
    suffix = Date.now()
  const a = createMap(initial.space, `保留-${suffix}`, ctx),
    keepId = Object.keys(a.maps).find((id) => !initial.space.maps[id])!
  const b = createMap(a, `释放-${suffix}`, ctx),
    deleteId = Object.keys(b.maps).find((id) => !a.maps[id])!,
    deviceId = crypto.randomUUID()
  let seq = 0
  const op = (before: typeof a, after: typeof a) => ({
    schemaVersion: 1,
    opId: crypto.randomUUID(),
    stamp: { deviceId, deviceSeq: ++seq, at: Date.now(), uncertainty: 0 },
    baseRevision: initial.seq,
    state: 'pending',
    attempts: 0,
    changes: diffSpace(before, after),
  })
  const created = await sync(initial.seq, [op(initial.space, b)])
  expect(created.status()).toBe(200)
  const trash = execute(b, deleteId, { type: 'trash' }, ctx).space,
    purged = execute(trash, deleteId, { type: 'purge' }, ctx).space,
    renamed = execute(
      purged,
      keepId,
      { type: 'text', nodeId: purged.maps[keepId].rootId, text: `释放-${suffix}` },
      ctx,
    ).space
  const result = await sync(0, [op(b, trash), op(trash, purged), op(purged, renamed)])
  expect(result.status()).toBe(200)
  const body = await result.json()
  expect(body.results.every((item: { status: string }) => item.status === 'accepted')).toBe(true)
  expect(body.space.maps[keepId].title).toBe(`释放-${suffix}`)
  expect(body.space.maps[deleteId]).toBeUndefined()
  await context.close()
})

test('已登录设备断网刷新后修改，认证接口重连暂时失败仍自动续传且不误报未配置', async ({
  browser,
}) => {
  const a = await browser.newContext(),
    b = await browser.newContext()
  await login(a)
  await login(b)
  const page = await a.newPage(),
    title = `离线恢复-${Date.now()}`
  await page.goto(base)
  await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
    timeout: 15000,
  })
  await page.getByRole('button', { name: '新建脑图', exact: true }).first().click()
  await page.getByLabel('脑图名称').fill(title)
  await page.getByRole('button', { name: '创建脑图', exact: true }).click()
  await page.getByRole('button', { name: `节点 ${title}`, exact: true }).click()
  await page.getByLabel('脑图画布', { exact: true }).press('Tab')
  await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
    timeout: 15000,
  })
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true))
  await page.reload()
  await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
    timeout: 15000,
  })
  await a.setOffline(true)
  await page.reload()
  await page.getByRole('tab', { name: title, exact: true }).click()
  await page.getByRole('button', { name: '节点 新主题', exact: true }).dblclick()
  await page.getByLabel('编辑节点文字').fill('断网刷新后保留的修改')
  await page.getByLabel('编辑节点文字').press('Enter')
  await expect(page.getByText('本地已保存', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '账号与同步', exact: true }).click()
  await expect(page.getByText('云端尚未配置。', { exact: false })).toHaveCount(0)
  await expect(
    page.getByText('当前离线，修改已保留在本机；恢复联网后自动重试。', { exact: true }),
  ).toBeVisible()
  await expect(page.getByRole('button', { name: '重试同步', exact: true })).toBeVisible()
  let inspections = 0
  await page.route('**/auth/session', async (route) => {
    inspections++
    if (inspections <= 2)
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: '网络刚恢复，认证暂不可达' }),
      })
    else await route.continue()
  })
  await a.setOffline(false)
  await expect(page.getByRole('heading', { name: '已同步', exact: true })).toBeVisible({
    timeout: 20000,
  })
  expect(inspections).toBeGreaterThanOrEqual(3)
  await expect(page.getByText('云端尚未配置。', { exact: false })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '退出登录', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '关闭对话框', exact: true }).click()
  const other = await b.newPage()
  await other.goto(base)
  await expect(other.getByRole('tab', { name: title, exact: true })).toBeVisible({ timeout: 15000 })
  await other.getByRole('tab', { name: title, exact: true }).click()
  await expect(
    other.getByRole('button', { name: '节点 断网刷新后保留的修改', exact: true }),
  ).toBeVisible({ timeout: 15000 })
  await page.reload()
  await page.getByRole('tab', { name: title, exact: true }).click()
  await expect(
    page.getByRole('button', { name: '节点 断网刷新后保留的修改', exact: true }),
  ).toBeVisible()
  await a.close()
  await b.close()
})

test('首次认证短暂失败时无需网络事件自动重试，状态未知时不显示云端未配置', async ({ browser }) => {
  const context = await browser.newContext()
  await login(context)
  const page = await context.newPage()
  let checks = 0
  await page.route('**/auth/session', async (route) => {
    checks++
    if (checks <= 2)
      await route.fulfill({ status: 503, contentType: 'application/json', body: '{}' })
    else await route.continue()
  })
  await page.goto(base)
  await page.getByRole('button', { name: '账号与同步', exact: true }).click()
  await expect(page.getByText('云端尚未配置。', { exact: false })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '重试同步', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: '已同步', exact: true })).toBeVisible({
    timeout: 20000,
  })
  expect(checks).toBeGreaterThanOrEqual(3)
  await context.close()
})

test('同步会话失效时界面保持已配置并可重试恢复，不清空待提交修改', async ({ browser }) => {
  const context = await browser.newContext()
  await login(context)
  const page = await context.newPage()
  let expired = false,
    refreshAttempts = 0
  // 同时模拟访问会话与刷新失效，避免有效会话被客户端自动恢复。
  await page.route('**/api/sync', async (route) => {
    if (expired) await route.fulfill({ status: 401, json: {} })
    else await route.continue()
  })
  await page.route('**/auth/session', async (route) => {
    if (expired)
      await route.fulfill({
        json: { configured: true, authenticated: false, serverTime: Date.now() },
      })
    else await route.continue()
  })
  await page.route('**/auth/refresh', async (route) => {
    if (expired) {
      refreshAttempts++
      await route.fulfill({ status: 401, json: {} })
    } else await route.continue()
  })
  await page.goto(base)
  await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
    timeout: 15000,
  })
  expired = true
  // 真实编辑会立即唤醒同步，也验证失效期间的本地修改没有被清空。
  const pendingText = `会话失效仍保留-${Date.now()}`
  await page.getByRole('button', { name: '节点 我的第一个脑图', exact: true }).dblclick()
  await page.getByLabel('编辑节点文字').fill(pendingText)
  await page.getByLabel('编辑节点文字').press('Enter')
  await expect(page.getByRole('button', { name: '登录以同步', exact: true })).toBeVisible({
    timeout: 15000,
  })
  expect(refreshAttempts).toBeGreaterThan(0)
  await expect(page.getByRole('button', { name: `节点 ${pendingText}`, exact: true })).toBeVisible()
  await page.getByRole('button', { name: '账号与同步', exact: true }).click()
  await expect(page.getByText('云端尚未配置。', { exact: false })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '退出登录', exact: true })).toHaveCount(0)
  expired = false
  await page.getByRole('button', { name: '重试同步', exact: true }).click()
  await expect(page.getByRole('heading', { name: '已同步', exact: true })).toBeVisible({
    timeout: 15000,
  })
  await expect(page.getByRole('button', { name: '退出登录', exact: true })).toBeVisible()
  await page.getByLabel('关闭对话框').click()
  await page.reload()
  await expect(page.getByRole('button', { name: `节点 ${pendingText}`, exact: true })).toBeVisible()
  await context.close()
})

test('两端批量拖拽挂接整批同步，另一端保持后代层级并收到一次撤销恢复', async ({ browser }) => {
  const a = await browser.newContext(),
    b = await browser.newContext()
  try {
    await login(a)
    await login(b)
    const pageA = await a.newPage(),
      pageB = await b.newPage(),
      title = `批量挂接联调-${Date.now()}`
    await pageA.goto(base)
    await expect(pageA.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 15000,
    })
    await pageA.getByRole('button', { name: '新建脑图', exact: true }).first().click()
    await pageA.getByLabel('脑图名称').fill(title)
    await pageA.getByRole('button', { name: '创建脑图', exact: true }).click()
    const root = pageA.getByRole('button', { name: `节点 ${title}`, exact: true })
    for (const text of ['待移动甲', '待移动乙', '批量目标']) {
      await root.click()
      await pageA.keyboard.press('Tab')
      await pageA.getByRole('button', { name: '节点 新主题', exact: true }).dblclick()
      await pageA.getByLabel('编辑节点文字').fill(text)
      await pageA.getByLabel('编辑节点文字').press('Enter')
      await expect(pageA.getByRole('button', { name: `节点 ${text}`, exact: true })).toBeVisible()
    }
    const nodeA = pageA.getByRole('button', { name: '节点 待移动甲', exact: true }),
      nodeB = pageA.getByRole('button', { name: '节点 待移动乙', exact: true }),
      target = pageA.getByRole('button', { name: '节点 批量目标', exact: true })
    await nodeA.click()
    await pageA.keyboard.press('Tab')
    const child = pageA.getByRole('button', { name: '节点 新主题', exact: true })
    await expect(child).toBeVisible()
    await expect(pageA.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 15000,
    })
    await pageB.goto(base)
    await pageB.getByRole('navigation').getByRole('button', { name: title, exact: true }).click()
    const remoteA = pageB.getByRole('button', { name: '节点 待移动甲', exact: true }),
      remoteB = pageB.getByRole('button', { name: '节点 待移动乙', exact: true }),
      targetId = await target.getAttribute('data-node-id'),
      rootId = await root.getAttribute('data-node-id'),
      aId = await nodeA.getAttribute('data-node-id')
    await expect(remoteA).toBeVisible()
    await nodeA.click()
    await nodeB.click({ modifiers: ['Alt'] })
    const from = (await nodeA.boundingBox())!,
      to = (await target.boundingBox())!
    await pageA.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
    await pageA.mouse.down()
    await pageA.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 })
    await expect(pageA.locator('.attach-hint')).toBeVisible()
    await pageA.mouse.up()
    await expect(remoteA).toHaveAttribute('data-parent-id', targetId!, { timeout: 15000 })
    await expect(remoteB).toHaveAttribute('data-parent-id', targetId!, { timeout: 15000 })
    await pageB.getByRole('button', { name: '适应画布', exact: true }).click()
    await expect(pageB.getByRole('button', { name: '节点 新主题', exact: true })).toHaveAttribute(
      'data-parent-id',
      aId!,
    )
    await pageA.getByRole('button', { name: '撤销', exact: true }).click()
    await expect(remoteA).toHaveAttribute('data-parent-id', rootId!, { timeout: 15000 })
    await expect(remoteB).toHaveAttribute('data-parent-id', rootId!, { timeout: 15000 })
  } finally {
    await a.close()
    await b.close()
  }
})

test('MCP 连接默认开启并从侧栏打开授权界面', async ({ browser }) => {
  const context = await browser.newContext()
  try {
    await login(context)
    const page = await context.newPage()
    await page.goto(base)
    const entry = page.getByRole('button', { name: 'MCP 连接', exact: true })
    await expect(entry).toBeVisible({ timeout: 20000 })
    await entry.click()
    await expect(page.getByRole('heading', { name: 'MCP 连接', exact: true })).toBeVisible()
    await expect(page.getByRole('heading', { name: '创建连接', exact: true })).toBeVisible()
    await expect(page.locator('.agent-rail')).toBeVisible()
    await expect(
      page.locator('.agent-rail').getByRole('heading', { name: '已创建的连接', exact: true }),
    ).toBeVisible()
    await expect(page.getByRole('heading', { name: /^连接管理/ })).toHaveCount(0)
  } finally {
    await context.close()
  }
})
test('MCP 可设置图标清单显示真实图标与中文名称并支持搜索', async ({ browser }) => {
  const context = await browser.newContext()
  try {
    await login(context)
    const page = await context.newPage()
    await page.goto(base)
    await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    await page.getByRole('button', { name: 'MCP 连接', exact: true }).click()
    await page.getByRole('button', { name: /可设置的图标清单/ }).click()
    const dialog = page.locator('.marker-catalog-dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('tab', { name: /符号/ })).toHaveAttribute('aria-selected', 'true')
    await expect(dialog.locator('.marker-catalog-card')).toHaveCount(26)
    await expect(dialog.locator('.marker-catalog-glyph svg')).toHaveCount(26)
    await expect(dialog.locator('.marker-catalog-card').first()).toContainText('加号')
    await dialog.getByLabel('搜索图标名称或符号').fill('飞机')
    await expect(dialog.locator('.marker-catalog-card')).toHaveCount(1)
    await expect(dialog.locator('.marker-catalog-card')).toContainText('飞机')
    await dialog.getByRole('tab', { name: /表情/ }).click()
    await expect(dialog.locator('.marker-catalog-card')).toHaveCount(7)
    await expect(dialog.locator('.marker-catalog-card').first()).toContainText('微笑')
    await expect(dialog.locator('.marker-catalog-glyph svg')).toHaveCount(7)
  } finally {
    await context.close()
  }
})

test('MCP 连接指定分支按需搜索：跨脑图、逐字筛选、点选与去重', async ({ browser }) => {
  const context = await browser.newContext()
  try {
    const session = await login(context)
    const headers = { origin: base, 'X-CSRF-Token': session.csrf }
    const sync = (since: number, operations: unknown[]) =>
      context.request.post(`${base}/api/sync`, {
        headers,
        data: { schemaVersion: 1, since, operations },
      })
    const initial = await (await sync(0, [])).json()
    const { createMap, makeNode } = await import('../../src/domain/model')
    const { diffSpace } = await import('../../src/domain/operations')
    const now = Date.now()
    const token = String(now)
    const titleA = `写分支搜索-${token}`
    const titleB = `写分支搜索B-${token}`
    let space = createMap(initial.space, titleA, { now, id: () => crypto.randomUUID() })
    const mapA = Object.values(space.maps).find((candidate) => candidate.title === titleA)!
    const buy = crypto.randomUUID()
    const budget = crypto.randomUUID()
    space.maps[mapA.id].nodes[buy] = makeNode(buy, mapA.rootId, `苹果${token}采购`, 0)
    space.maps[mapA.id].nodes[budget] = makeNode(budget, mapA.rootId, `苹果${token}采购预算`, 1)
    space = createMap(space, titleB, { now: now + 1, id: () => crypto.randomUUID() })
    const mapB = Object.values(space.maps).find((candidate) => candidate.title === titleB)!
    const sell = crypto.randomUUID()
    space.maps[mapB.id].nodes[sell] = makeNode(sell, mapB.rootId, `苹果${token}销售`, 0)
    const created = await sync(initial.seq, [
      {
        schemaVersion: 1,
        opId: crypto.randomUUID(),
        stamp: { deviceId: crypto.randomUUID(), deviceSeq: 1, at: now, uncertainty: 0 },
        baseRevision: initial.seq,
        state: 'pending',
        attempts: 0,
        changes: diffSpace(initial.space, space),
      },
    ])
    expect(created.status()).toBe(200)

    const page = await context.newPage()
    await page.goto(base)
    await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    await page.getByRole('button', { name: 'MCP 连接', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const range = dialog.getByLabel('创建连接：写入范围', { exact: true })
    await expect(range).toContainText('整图')
    await expect(dialog.getByLabel('创建连接：搜索写入分支', { exact: true })).toHaveCount(0)
    await dialog.getByRole('checkbox', { name: titleA, exact: true }).check()
    await chooseOption(page, range, /^指定分支/)
    const search = dialog.getByLabel('创建连接：搜索写入分支', { exact: true })
    await expect(search).toBeVisible()

    await search.fill(`苹果${token}`)
    const results = dialog.getByRole('list', { name: '创建连接：写入分支搜索结果' })
    await expect(results.getByRole('button')).toHaveCount(2)
    await expect(results.getByRole('button', { name: new RegExp(`苹果${token}销售`) })).toHaveCount(
      0,
    )
    await dialog.getByRole('checkbox', { name: titleB, exact: true }).check()
    await expect(results.getByRole('button')).toHaveCount(3)
    await search.fill(`苹果${token}采`)
    await expect(results.getByRole('button')).toHaveCount(2)

    const pick = results.getByRole('button', {
      name: new RegExp(`选择写入分支：苹果${token}采购（`),
    })
    await expect(pick).not.toContainText('添加')
    await expect(pick.locator('button')).toHaveCount(0)
    await expect(pick.locator('.agent-branch-result-plus')).toHaveCSS('border-top-style', 'none')
    await expect(pick.locator('.agent-branch-result-plus')).toHaveCSS(
      'background-color',
      'rgba(0, 0, 0, 0)',
    )
    await pick.click()
    const chosen = dialog.getByRole('list', { name: '创建连接：已选写入分支' })
    await expect(chosen.locator('li')).toHaveCount(1)
    await expect(chosen.locator('.agent-branch-remove').first()).not.toContainText('移除')
    await expect(pick).toBeDisabled()

    await search.fill('销售')
    const pickB = results.getByRole('button', {
      name: new RegExp(`选择写入分支：苹果${token}销售（`),
    })
    await pickB.click()
    await expect(chosen.locator('li')).toHaveCount(2)

    await search.fill(`并无此节点文字${token}`)
    await expect(
      dialog.getByRole('region', { name: '创建连接：写入分支搜索结果区' }),
    ).toContainText('没有找到')
    await chooseOption(page, range, /^整图/)
    await expect(search).toHaveCount(0)
    await chooseOption(page, range, /^指定分支/)
    await expect(search).toBeVisible()
  } finally {
    await context.close()
  }
})

test('MCP 连接一次新增整棵树，在审批页级联取消分支后应用', async ({ browser }) => {
  const context = await browser.newContext()
  try {
    const session = await login(context)
    const headers = { origin: base, 'X-CSRF-Token': session.csrf }
    const sync = (since: number, operations: unknown[]) =>
      context.request.post(`${base}/api/sync`, {
        headers,
        data: { schemaVersion: 1, since, operations },
      })
    const initial = await (await sync(0, [])).json()
    const { createMap } = await import('../../src/domain/model')
    const { diffSpace } = await import('../../src/domain/operations')
    const now = Date.now()
    const mapName = `树提案-${now}`
    const space = createMap(initial.space, mapName, { now, id: () => crypto.randomUUID() })
    const mapId = Object.keys(space.maps).find((id) => !initial.space.maps[id])!
    const created = await sync(initial.seq, [
      {
        schemaVersion: 1,
        opId: crypto.randomUUID(),
        stamp: { deviceId: crypto.randomUUID(), deviceSeq: 1, at: now, uncertainty: 0 },
        baseRevision: initial.seq,
        state: 'pending',
        attempts: 0,
        changes: diffSpace(initial.space, space),
      },
    ])
    expect(created.status()).toBe(200)

    const connection = await context.request.post(`${base}/api/agent/connections`, {
      headers,
      data: {
        name: 'E2E 树提案',
        clientType: 'other',
        scopeMode: 'specific',
        mapIds: [mapId],
        confirmMode: 'direct',
        expiresInDays: null,
        acknowledgeExternal: true,
        allowWrite: true,
      },
    })
    expect(connection.status()).toBe(201)
    const { credential } = (await connection.json()) as { credential: string }
    const proposed = await context.request.post(`${base}/api/agent/propose`, {
      headers: { authorization: `Bearer ${credential}` },
      data: {
        apiVersion: 1,
        requestId: `req-e2e-tree-${now}`,
        action: 'mindme_propose_changes',
        params: {
          mapId,
          summary: '一次新增一整棵大纲树',
          ops: [
            {
              type: 'add_tree',
              parentId: space.maps[mapId].rootId,
              nodes: [
                {
                  text: '第一章',
                  children: [{ text: '背景' }, { text: '目标', children: [{ text: '指标' }] }],
                },
                { text: '第二章' },
              ],
            },
          ],
        },
      },
    })
    expect(proposed.status()).toBe(201)

    const page = await context.newPage()
    await page.goto(base)
    await page.getByRole('navigation').getByRole('button', { name: mapName, exact: true }).click()
    await expect(page.getByRole('button', { name: `节点 ${mapName}`, exact: true })).toBeVisible({
      timeout: 20000,
    })
    await page.getByRole('button', { name: 'MCP 连接', exact: true }).click()
    await expect(page.getByRole('heading', { name: '待确认提案（1）', exact: true })).toBeVisible({
      timeout: 20000,
    })
    const items = page.locator('.agent-proposal-items > li')
    await expect(items).toHaveCount(5)
    await expect(items.nth(2).locator('textarea')).toHaveValue('目标')
    await expect(items.nth(3).locator('textarea')).toHaveValue('指标')
    await expect(items.nth(2)).toHaveCSS('margin-left', '16px')
    await expect(items.nth(3)).toHaveCSS('margin-left', '32px')

    await items.nth(2).getByRole('checkbox').uncheck()
    await expect(items.nth(2).getByRole('checkbox')).not.toBeChecked()
    await expect(items.nth(3).getByRole('checkbox')).not.toBeChecked()
    await expect(items.nth(0).getByRole('checkbox')).toBeChecked()
    await page.getByRole('button', { name: '应用提案', exact: true }).click()
    await expect(page.getByRole('heading', { name: '待确认提案（0）', exact: true })).toBeVisible({
      timeout: 20000,
    })
    await page.getByRole('button', { name: '关闭对话框' }).click()
    await expect(page.getByRole('button', { name: '节点 第一章', exact: true })).toBeVisible({
      timeout: 20000,
    })
    await expect(page.getByRole('button', { name: '节点 背景', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: '节点 第二章', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: '节点 目标', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: '节点 指标', exact: true })).toHaveCount(0)
  } finally {
    await context.close()
  }
})

test('MCP 审核同批先移出子节点再删原父节点，应用后保留移出的子树', async ({ browser }) => {
  const context = await browser.newContext()
  try {
    const session = await login(context)
    const headers = { origin: base, 'X-CSRF-Token': session.csrf }
    const sync = (since: number, operations: unknown[]) =>
      context.request.post(`${base}/api/sync`, {
        headers,
        data: { schemaVersion: 1, since, operations },
      })
    const initial = (await (await sync(0, [])).json()) as any
    const { createMap } = await import('../../src/domain/model')
    const { diffSpace } = await import('../../src/domain/operations')
    const { execute } = await import('../../src/domain/commands')
    const now = Date.now()
    const mapName = `审核顺序-${now}`
    const space0 = createMap(initial.space, mapName, { now, id: () => crypto.randomUUID() })
    const mapId = Object.keys(space0.maps).find((id) => !initial.space.maps[id])!
    const rootId = space0.maps[mapId].rootId
    let parentId = ''
    let keptId = ''
    let targetId = ''
    let space = execute(
      space0,
      mapId,
      { type: 'add', nodeId: rootId, kind: 'child', text: '原父节点' },
      {
        now: now + 1,
        id: () => {
          parentId = crypto.randomUUID()
          return parentId
        },
      },
    ).space
    space = execute(
      space,
      mapId,
      { type: 'add', nodeId: parentId, kind: 'child', text: '要保留的子节点' },
      {
        now: now + 2,
        id: () => {
          keptId = crypto.randomUUID()
          return keptId
        },
      },
    ).space
    space = execute(
      space,
      mapId,
      { type: 'add', nodeId: rootId, kind: 'child', text: '目标父节点' },
      {
        now: now + 3,
        id: () => {
          targetId = crypto.randomUUID()
          return targetId
        },
      },
    ).space
    const created = await sync(initial.seq, [
      {
        schemaVersion: 1,
        opId: crypto.randomUUID(),
        stamp: { deviceId: crypto.randomUUID(), deviceSeq: 1, at: now, uncertainty: 0 },
        baseRevision: initial.seq,
        state: 'pending',
        attempts: 0,
        changes: diffSpace(initial.space, space),
      },
    ])
    expect(created.status()).toBe(200)
    const connection = await context.request.post(`${base}/api/agent/connections`, {
      headers,
      data: {
        name: 'E2E 顺序提案',
        clientType: 'other',
        scopeMode: 'specific',
        mapIds: [mapId],
        confirmMode: 'direct',
        expiresInDays: null,
        acknowledgeExternal: true,
        writeScopeMode: 'all',
        writePolicy: { text: 'off', add: 'off', delete: 'confirm', move: 'confirm', marker: 'off' },
        writeLimits: { singleNodes: 500, dailyNodes: 1000 },
      },
    })
    expect(connection.status()).toBe(201)
    const { credential } = (await connection.json()) as { credential: string }

    const page = await context.newPage()
    await page.goto(base)
    await page.getByRole('navigation').getByRole('button', { name: mapName, exact: true }).click()
    await expect(page.getByRole('button', { name: `节点 ${mapName}`, exact: true })).toBeVisible({
      timeout: 20000,
    })
    await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    await page.getByRole('button', { name: 'MCP 连接', exact: true }).click()
    await expect(page.getByRole('heading', { name: '待确认提案（0）', exact: true })).toBeVisible()
    const proposed = await context.request.post(`${base}/api/agent/propose`, {
      headers: { authorization: `Bearer ${credential}` },
      data: {
        apiVersion: 1,
        requestId: `req-e2e-move-delete-${now}`,
        action: 'mindme_propose_changes',
        params: {
          mapId,
          summary: '先移出子节点，再删除原父节点',
          ops: [
            { type: 'move', nodeId: keptId, parentId: targetId, index: 0 },
            { type: 'delete', nodeId: parentId },
          ],
        },
      },
    })
    expect(proposed.status()).toBe(201)
    await expect(page.getByRole('heading', { name: '待确认提案（1）', exact: true })).toBeVisible({
      timeout: 15000,
    })
    const proposal = page.locator('.agent-proposal').filter({ hasText: mapName })
    await proposal.getByRole('button', { name: '应用提案', exact: true }).click()
    await expect(page.getByRole('heading', { name: '待确认提案（0）', exact: true })).toBeVisible({
      timeout: 10000,
    })
    await page.getByRole('button', { name: '关闭对话框' }).click()
    await expect(
      page.getByRole('button', { name: '节点 要保留的子节点', exact: true }),
    ).toBeVisible({
      timeout: 10000,
    })
    await expect(page.getByRole('button', { name: '节点 原父节点', exact: true })).toHaveCount(0)
  } finally {
    await context.close()
  }
})

test('MCP 连接的写操作授权可在授权后编辑，并按 auto 策略直接新增', async ({ browser }) => {
  const context = await browser.newContext()
  try {
    const session = await login(context)
    const headers = { origin: base, 'X-CSRF-Token': session.csrf }
    const sync = (since: number, operations: unknown[]) =>
      context.request.post(`${base}/api/sync`, {
        headers,
        data: { schemaVersion: 1, since, operations },
      })
    const initial = await (await sync(0, [])).json()
    const { createMap } = await import('../../src/domain/model')
    const { diffSpace } = await import('../../src/domain/operations')
    const now = Date.now()
    const mapName = `自动写入-${now}`
    const space = createMap(initial.space, mapName, { now, id: () => crypto.randomUUID() })
    const mapId = Object.keys(space.maps).find((id) => !initial.space.maps[id])!
    expect(
      (
        await sync(initial.seq, [
          {
            schemaVersion: 1,
            opId: crypto.randomUUID(),
            stamp: { deviceId: crypto.randomUUID(), deviceSeq: 1, at: now, uncertainty: 0 },
            baseRevision: initial.seq,
            state: 'pending',
            attempts: 0,
            changes: diffSpace(initial.space, space),
          },
        ])
      ).status(),
    ).toBe(200)

    const connectionName = `自动写入设置-${now}`
    const created = await context.request.post(`${base}/api/agent/connections`, {
      headers,
      data: {
        name: connectionName,
        clientType: 'other',
        scopeMode: 'specific',
        mapIds: [mapId],
        confirmMode: 'direct',
        expiresInDays: null,
        acknowledgeExternal: true,
        writePolicy: { text: 'off', add: 'off', delete: 'off', move: 'off', marker: 'off' },
        writeLimits: { singleNodes: 500, dailyNodes: 1000 },
      },
    })
    expect(created.status()).toBe(201)
    const { credential } = (await created.json()) as { credential: string }

    const page = await context.newPage()
    await page.goto(base)
    await page.getByRole('button', { name: 'MCP 连接', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'MCP 连接', exact: true })).toBeVisible()
    const card = page.locator('.agent-connection').filter({ hasText: connectionName })
    await expect(card).toBeVisible()
    await card.getByRole('button', { name: '编辑设置', exact: true }).click()
    await card
      .getByRole('group', { name: '编辑连接：新增节点执行方式' })
      .getByRole('button', { name: '自动', exact: true })
      .click()
    await card.getByLabel('单次最多节点数').fill('2')
    await card.getByLabel('每日最多节点数').fill('4')
    await card.getByRole('button', { name: '保存设置', exact: true }).click()
    await expect(card.getByRole('button', { name: '编辑设置', exact: true })).toBeVisible()

    const connections = (await (
      await context.request.get(`${base}/api/agent/connections`)
    ).json()) as {
      connections: {
        name: string
        writePolicy: { add: string }
        writeLimits: { singleNodes: number }
      }[]
    }
    const updated = connections.connections.find((item) => item.name === connectionName)
    expect(updated?.writePolicy.add).toBe('auto')
    expect(updated?.writeLimits.singleNodes).toBe(2)

    const proposed = await context.request.post(`${base}/api/agent/propose`, {
      headers: { authorization: `Bearer ${credential}` },
      data: {
        apiVersion: 1,
        requestId: `req-e2e-auto-${now}`,
        action: 'mindme_propose_changes',
        params: {
          mapId,
          summary: '端到端自动新增',
          ops: [{ type: 'add', parentId: space.maps[mapId].rootId, text: '自动节点' }],
        },
      },
    })
    expect(proposed.status()).toBe(200)
    const body = (await proposed.json()) as { status: string; addedNodeIds: string[] }
    expect(body.status).toBe('applied')
    expect(body.addedNodeIds).toHaveLength(1)
  } finally {
    await context.close()
  }
})

test('MCP 连接可改范围等设置，越界提案显示为冲突', async ({ browser }) => {
  const context = await browser.newContext()
  try {
    const session = await login(context)
    const headers = { origin: base, 'X-CSRF-Token': session.csrf }
    const sync = (since: number, operations: unknown[]) =>
      context.request.post(`${base}/api/sync`, {
        headers,
        data: { schemaVersion: 1, since, operations },
      })
    const initial = await (await sync(0, [])).json()
    const { createMap } = await import('../../src/domain/model')
    const { diffSpace } = await import('../../src/domain/operations')
    const now = Date.now()
    const titleA = `范围设置A-${now}`
    const titleB = `范围设置B-${now}`
    let space = createMap(initial.space, titleA, { now, id: () => crypto.randomUUID() })
    space = createMap(space, titleB, { now: now + 1, id: () => crypto.randomUUID() })
    const mapA = Object.values(space.maps).find((map) => map.title === titleA)!
    const mapB = Object.values(space.maps).find((map) => map.title === titleB)!
    expect(
      (
        await sync(initial.seq, [
          {
            schemaVersion: 1,
            opId: crypto.randomUUID(),
            stamp: { deviceId: crypto.randomUUID(), deviceSeq: 1, at: now, uncertainty: 0 },
            baseRevision: initial.seq,
            state: 'pending',
            attempts: 0,
            changes: diffSpace(initial.space, space),
          },
        ])
      ).status(),
    ).toBe(200)

    const connectionName = `范围编辑-${now}`
    const created = await context.request.post(`${base}/api/agent/connections`, {
      headers,
      data: {
        name: connectionName,
        clientType: 'other',
        scopeMode: 'all',
        mapIds: [],
        confirmMode: 'direct',
        expiresInDays: null,
        acknowledgeExternal: true,
        allowWrite: true,
      },
    })
    expect(created.status()).toBe(201)
    const { credential, connection } = (await created.json()) as {
      credential: string
      connection: { id: string }
    }
    const summary = `范围变更冲突-${now}`
    const proposed = await context.request.post(`${base}/api/agent/propose`, {
      headers: { authorization: `Bearer ${credential}` },
      data: {
        apiVersion: 1,
        requestId: `req-e2e-scope-${now}`,
        action: 'mindme_propose_changes',
        params: {
          mapId: mapB.id,
          summary,
          ops: [{ type: 'add', parentId: mapB.rootId, text: '不应写入的越界节点' }],
        },
      },
    })
    expect(proposed.status()).toBe(201)

    const page = await context.newPage()
    await page.goto(base)
    await page.getByRole('button', { name: 'MCP 连接', exact: true }).click()
    const card = page.locator('.agent-connection').filter({ hasText: connectionName })
    await expect(card).toBeVisible({ timeout: 20000 })
    await expect(card).toContainText('创建于')
    await card.getByRole('button', { name: '编辑设置', exact: true }).click()
    await expect(card.getByText(/保存为全部脑图后，该连接会自动包含你以后新建的脑图/)).toBeVisible()
    await chooseOption(page, card.getByLabel('编辑连接：授权范围'), /^指定脑图/)
    await card.getByRole('checkbox', { name: titleA, exact: true }).check()
    await chooseOption(page, card.getByLabel('编辑连接：读取确认方式'), '每次读取前在 Mindme 确认')
    await chooseOption(page, card.getByLabel('编辑连接：有效期'), '改为 7 天内有效')
    await card.getByRole('button', { name: '保存设置', exact: true }).click()
    await expect(card.getByRole('button', { name: '编辑设置', exact: true })).toBeVisible({
      timeout: 20000,
    })

    const connections = (await (
      await context.request.get(`${base}/api/agent/connections`)
    ).json()) as {
      connections: {
        name: string
        scopeMode: string
        mapIds: string[]
        confirmMode: string
        expiresAt: number | null
      }[]
    }
    const updated = connections.connections.find((item) => item.name === connectionName)
    expect(updated?.scopeMode).toBe('specific')
    expect(updated?.mapIds).toEqual([mapA.id])
    expect(updated?.confirmMode).toBe('confirm')
    expect(updated?.expiresAt).not.toBeNull()

    await expect(page.getByRole('heading', { name: /最近冲突的提案/ })).toBeVisible({
      timeout: 20000,
    })
    await expect(page.getByText(summary, { exact: false })).toBeVisible()
    await expect(
      page
        .locator('.agent-log')
        .getByText(/（1 节点）/)
        .first(),
    ).toBeVisible()

    await card.getByRole('button', { name: '清除此连接的访问摘要', exact: true }).click()
    await expect(card.getByText(/将清除连接/)).toBeVisible()
    await card.getByRole('button', { name: '取消', exact: true }).click()
    await expect(
      card.getByRole('button', { name: '清除此连接的访问摘要', exact: true }),
    ).toBeVisible()
    await card.getByRole('button', { name: '清除此连接的访问摘要', exact: true }).click()
    await card.getByRole('button', { name: '确认清除', exact: true }).click()
    await expect(
      card.getByRole('button', { name: '清除此连接的访问摘要', exact: true }),
    ).toBeDisabled({ timeout: 20000 })
    const logAfterClear = (await (
      await context.request.get(`${base}/api/agent/access-log`)
    ).json()) as { entries: { connectionId: string }[] }
    expect(
      logAfterClear.entries.filter((entry) => entry.connectionId === connection.id),
    ).toHaveLength(0)
  } finally {
    await context.close()
  }
})

test('MCP 连接创建新脑图提案需在 Mindme 确认，确认后可改文字并创建', async ({ browser }) => {
  const context = await browser.newContext()
  try {
    const session = await login(context)
    const headers = { origin: base, 'X-CSRF-Token': session.csrf }
    const now = Date.now()
    const connectionName = `创建新脑图-${now}`
    const title = `Agent 新脑图-${now}`
    const created = await context.request.post(`${base}/api/agent/connections`, {
      headers,
      data: {
        name: connectionName,
        clientType: 'other',
        scopeMode: 'all',
        mapIds: [],
        confirmMode: 'direct',
        expiresInDays: null,
        acknowledgeExternal: true,
      },
    })
    expect(created.status()).toBe(201)
    const createdBody = (await created.json()) as {
      credential: string
      connection: { id: string }
    }
    const credential = createdBody.credential
    const connectionId = createdBody.connection.id

    const page = await context.newPage()
    await page.goto(base)
    await page.getByRole('button', { name: 'MCP 连接', exact: true }).click()
    const card = page.locator('.agent-connection').filter({ hasText: connectionName })
    await expect(card).toBeVisible({ timeout: 20000 })
    await expect(card).toContainText('创建脑图：不允许')
    await card.getByRole('button', { name: '编辑设置', exact: true }).click()
    await card
      .getByRole('checkbox', { name: '允许该连接提交创建新脑图提案（需在 Mindme 确认）' })
      .check()
    await card.getByRole('button', { name: '保存设置', exact: true }).click()
    await expect(card.getByRole('button', { name: '编辑设置', exact: true })).toBeVisible({
      timeout: 20000,
    })
    await expect(card).toContainText('创建脑图：可提交提案（需确认）')

    const proposed = await context.request.post(`${base}/api/agent/propose`, {
      headers: { authorization: `Bearer ${credential}` },
      data: {
        apiVersion: 1,
        requestId: `req-e2e-create-map-${now}`,
        action: 'mindme_propose_new_map',
        params: {
          title,
          summary: '端到端创建新脑图',
          nodes: [{ text: '第一章', children: [{ text: '背景' }] }, { text: '第二章' }],
        },
      },
    })
    expect(proposed.status()).toBe(201)
    const proposalBox = page.locator('.agent-proposal').filter({ hasText: title })
    await expect(proposalBox).toBeVisible({ timeout: 20000 })
    await expect(proposalBox).toContainText('创建新脑图：')
    const items = proposalBox.locator('.agent-proposal-items > li')
    await expect(items).toHaveCount(3)
    await expect(items.nth(1)).toHaveCSS('margin-left', '16px')
    await items.nth(0).locator('textarea').fill('第一章（改）')
    await proposalBox.getByRole('button', { name: '确认创建', exact: true }).click()
    await expect(proposalBox).toHaveCount(0, { timeout: 20000 })

    const state = (await (
      await context.request.post(`${base}/api/sync`, {
        headers,
        data: { schemaVersion: 1, since: 0, operations: [] },
      })
    ).json()) as {
      space: { maps: Record<string, { title: string; nodes: Record<string, { text: string }> }> }
    }
    const newMap = Object.values(state.space.maps).find((map) => map.title === title)
    expect(newMap).toBeTruthy()
    const texts = Object.values(newMap!.nodes).map((node) => node.text)
    expect(texts.sort()).toEqual(['第一章（改）', '背景', '第二章', title].sort())
    const connections = (await (
      await context.request.get(`${base}/api/agent/connections`)
    ).json()) as {
      connections: { id: string; allowCreateMap: boolean; scopeMode: string; mapIds: string[] }[]
    }
    const connection = connections.connections.find((item) => item.id === connectionId)
    expect(connection?.allowCreateMap).toBe(true)
    expect(connection?.scopeMode).toBe('all')
    expect(connection?.mapIds).toEqual([])
  } finally {
    await context.close()
  }
})

test('MCP 连接分支写入范围：设置、越界拒绝、分支移动暂停与确认恢复', async ({ browser }) => {
  const context = await browser.newContext()
  try {
    const session = await login(context)
    const headers = { origin: base, 'X-CSRF-Token': session.csrf }
    const sync = (since: number, operations: unknown[]) =>
      context.request.post(`${base}/api/sync`, {
        headers,
        data: { schemaVersion: 1, since, operations },
      })
    const initial = await (await sync(0, [])).json()
    const { createMap, makeNode } = await import('../../src/domain/model')
    const { diffSpace } = await import('../../src/domain/operations')
    const { execute } = await import('../../src/domain/commands')
    const now = Date.now()
    const mapTitle = `分支范围-${now}`
    let space = createMap(initial.space, mapTitle, { now, id: () => crypto.randomUUID() })
    const map = Object.values(space.maps).find((candidate) => candidate.title === mapTitle)!
    const branchId = crypto.randomUUID()
    const outsideId = crypto.randomUUID()
    space.maps[map.id].nodes[branchId] = makeNode(branchId, map.rootId, '允许分支', 0)
    space.maps[map.id].nodes[outsideId] = makeNode(outsideId, map.rootId, '范围外分支', 1)
    const createdSpace = await sync(initial.seq, [
      {
        schemaVersion: 1,
        opId: crypto.randomUUID(),
        stamp: { deviceId: crypto.randomUUID(), deviceSeq: 1, at: now, uncertainty: 0 },
        baseRevision: initial.seq,
        state: 'pending',
        attempts: 0,
        changes: diffSpace(initial.space, space),
      },
    ])
    expect(createdSpace.status()).toBe(200)

    const connectionName = `分支范围连接-${now}`
    const connectionResponse = await context.request.post(`${base}/api/agent/connections`, {
      headers,
      data: {
        name: connectionName,
        clientType: 'other',
        scopeMode: 'all',
        mapIds: [],
        confirmMode: 'direct',
        expiresInDays: null,
        acknowledgeExternal: true,
        writePolicy: { text: 'confirm' },
      },
    })
    expect(connectionResponse.status()).toBe(201)
    const connected = (await connectionResponse.json()) as {
      credential: string
      connection: { id: string }
    }
    const credential = connected.credential

    const page = await context.newPage()
    await page.goto(base)
    await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    await page.getByRole('button', { name: 'MCP 连接', exact: true }).click()
    const card = page.locator('.agent-connection').filter({ hasText: connectionName })
    await expect(card).toBeVisible({ timeout: 20000 })
    await expect(card).toContainText('写入范围：整图')
    await card.getByRole('button', { name: '编辑设置', exact: true }).click()
    await expect(card.getByLabel('编辑连接：搜索写入分支', { exact: true })).toHaveCount(0)
    await chooseOption(page, card.getByLabel('编辑连接：写入范围', { exact: true }), /^指定分支/)
    await card.getByLabel('编辑连接：搜索写入分支', { exact: true }).fill('允许分支')
    const branchResults = card.getByRole('list', { name: '编辑连接：写入分支搜索结果' })
    await expect(branchResults.getByRole('button', { name: /允许分支/ })).toBeVisible()
    await branchResults.getByRole('button', { name: /允许分支/ }).click()
    await expect(card.getByRole('list', { name: '编辑连接：已选写入分支' })).toContainText(
      '允许分支',
    )
    await card.getByRole('button', { name: '保存设置', exact: true }).click()
    await expect(card.getByRole('button', { name: '编辑设置', exact: true })).toBeVisible({
      timeout: 20000,
    })
    await expect(card).toContainText('写入范围：')
    await expect(card).toContainText('允许分支')

    const connections = (await (
      await context.request.get(`${base}/api/agent/connections`)
    ).json()) as {
      connections: {
        id: string
        writeScopeMode: string
        writeScopeBranches: { mapId: string; nodeId: string }[]
      }[]
    }
    const configured = connections.connections.find(
      (candidate) => candidate.id === connected.connection.id,
    )
    expect(configured?.writeScopeMode).toBe('branch')
    expect(configured?.writeScopeBranches).toEqual([{ mapId: map.id, nodeId: branchId }])

    const proposeText = (requestId: string, nodeId: string, text: string) =>
      context.request.post(`${base}/api/agent/propose`, {
        headers: { authorization: `Bearer ${credential}` },
        data: {
          apiVersion: 1,
          requestId,
          action: 'mindme_propose_changes',
          params: {
            mapId: map.id,
            summary: '端到端分支范围测试',
            ops: [{ type: 'text', nodeId, text }],
          },
        },
      })
    expect((await proposeText(`req-e2e-scope-in-${now}`, branchId, '范围内改写')).status()).toBe(
      201,
    )
    const outside = await proposeText(`req-e2e-scope-out-${now}`, outsideId, '范围外改写')
    expect(outside.status()).toBe(403)
    expect((await outside.json()).code).toBe('WRITE_SCOPE_VIOLATION')

    const latest = await (await sync(0, [])).json()
    const moved = execute(
      latest.space,
      map.id,
      { type: 'reparent', nodeId: branchId, parentId: outsideId },
      { now: now + 1, id: () => crypto.randomUUID() },
    ).space
    const moveResponse = await sync(latest.seq, [
      {
        schemaVersion: 1,
        opId: crypto.randomUUID(),
        stamp: { deviceId: crypto.randomUUID(), deviceSeq: 1, at: now + 1, uncertainty: 0 },
        baseRevision: latest.seq,
        state: 'pending',
        attempts: 0,
        changes: diffSpace(latest.space, moved),
      },
    ])
    expect(moveResponse.status()).toBe(200)
    await expect(card).toContainText('写入已暂停', { timeout: 20000 })
    const paused = await proposeText(`req-e2e-scope-paused-${now}`, branchId, '暂停中')
    expect(paused.status()).toBe(403)
    expect((await paused.json()).code).toBe('WRITE_SCOPE_PAUSED')
    await card.getByRole('button', { name: '确认分支新位置并恢复写入', exact: true }).click()
    await expect(card).not.toContainText('写入已暂停', { timeout: 20000 })
    expect((await proposeText(`req-e2e-scope-after-${now}`, branchId, '确认后改写')).status()).toBe(
      201,
    )
  } finally {
    await context.close()
  }
})
