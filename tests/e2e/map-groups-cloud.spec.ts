import { expect, test, type BrowserContext } from '@playwright/test'
import { chooseOption } from './select-helpers'
const base = process.env.MINDME_TEST_ORIGIN ?? 'http://localhost:8792'
async function login(context: BrowserContext) {
  const response = await context.request.post(`${base}/auth/dev-login`, {
    headers: { origin: base },
    data: {},
  })
  expect(response.status()).toBe(200)
}
test('云端没有分组时，已登录设备首次打开会迁移旧本机分组并同步到其他设备', async ({ browser }) => {
  const a = await browser.newContext(),
    b = await browser.newContext()
  try {
    await login(a)
    await login(b)
    const groupName = `迁移组-${Date.now()}`
    await a.addInitScript(
      ({ groupName }) => {
        localStorage.removeItem('mindme.map-groups.ui.v1')
        localStorage.removeItem('mindme.map-groups.migrated.v1')
        localStorage.setItem(
          'mindme.map-groups.v1',
          JSON.stringify({
            version: 1,
            groups: [{ id: 'group-legacy', name: groupName, order: 0, collapsed: false }],
            assignments: {},
          }),
        )
      },
      { groupName },
    )
    const pageA = await a.newPage(),
      pageB = await b.newPage()
    await pageA.goto(base)
    await expect(
      pageA.getByRole('button', { name: `折叠分组 ${groupName}`, exact: true }),
    ).toBeVisible({ timeout: 20000 })
    await expect
      .poll(() => pageA.evaluate(() => localStorage.getItem('mindme.map-groups.migrated.v1')))
      .toBe('1')
    await pageB.goto(base)
    await expect(
      pageB.getByRole('button', { name: `折叠分组 ${groupName}`, exact: true }),
    ).toBeVisible({ timeout: 20000 })
  } finally {
    await a.close()
    await b.close()
  }
})

test('脑图分组名称和归属跨设备同步，折叠状态保留本机', async ({ browser }) => {
  const a = await browser.newContext(),
    b = await browser.newContext()
  try {
    await login(a)
    await login(b)
    const pageA = await a.newPage(),
      pageB = await b.newPage()
    await pageA.goto(base)
    await expect(pageA.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    const suffix = Date.now(),
      mapTitle = `分组同步脑图-${suffix}`,
      groupName = `同步组-${suffix}`
    await pageA.getByRole('button', { name: '新建脑图', exact: true }).click()
    const createMap = pageA.getByRole('dialog')
    await createMap.getByLabel('脑图名称', { exact: true }).fill(mapTitle)
    await createMap.getByRole('button', { name: '创建脑图', exact: true }).click()
    await expect(pageA.getByRole('dialog')).toHaveCount(0)
    await expect(pageA.getByRole('button', { name: mapTitle, exact: true })).toBeVisible()
    await pageA.getByRole('button', { name: '新建分组', exact: true }).click()
    const create = pageA.getByRole('dialog')
    await create.getByLabel('分组名称', { exact: true }).fill(groupName)
    await create.getByRole('button', { name: '创建分组', exact: true }).click()
    await expect(
      pageA.getByRole('button', { name: `折叠分组 ${groupName}`, exact: true }),
    ).toBeVisible()
    await pageA.getByRole('button', { name: '•••', exact: true }).click()
    await chooseOption(
      pageA,
      pageA.getByRole('dialog').getByLabel('移动脑图到分组', { exact: true }),
      groupName,
    )
    await expect(pageA.getByRole('dialog')).toHaveCount(0)
    await pageB.goto(base)
    const groupB = pageB.getByRole('group', { name: `分组 ${groupName}`, exact: true })
    await expect(groupB).toBeVisible({ timeout: 20000 })
    await expect(groupB.getByRole('button', { name: mapTitle, exact: true })).toBeVisible({
      timeout: 15000,
    })
    await pageA.getByRole('button', { name: `折叠分组 ${groupName}`, exact: true }).click()
    await expect(
      pageA.getByRole('button', { name: `展开分组 ${groupName}`, exact: true }),
    ).toBeVisible()
    await expect(
      pageB.getByRole('button', { name: `折叠分组 ${groupName}`, exact: true }),
    ).toBeVisible()
  } finally {
    await a.close()
    await b.close()
  }
})

test('已登录设备首次打开且云端已有分组时，旧本机分组不会覆盖云端', async ({ browser }) => {
  const a = await browser.newContext(),
    b = await browser.newContext()
  try {
    await login(a)
    await login(b)
    const pageA = await a.newPage(),
      pageB = await b.newPage()
    await pageA.goto(base)
    await expect(pageA.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    const suffix = Date.now(),
      cloudGroup = `云端组-${suffix}`,
      legacyGroup = `本机组-${suffix}`
    await pageA.getByRole('button', { name: '新建分组', exact: true }).click()
    const create = pageA.getByRole('dialog')
    await create.getByLabel('分组名称', { exact: true }).fill(cloudGroup)
    await create.getByRole('button', { name: '创建分组', exact: true }).click()
    await expect(
      pageA.getByRole('button', { name: `折叠分组 ${cloudGroup}`, exact: true }),
    ).toBeVisible()
    await pageB.addInitScript(
      ({ legacyGroup }) => {
        localStorage.removeItem('mindme.map-groups.ui.v1')
        localStorage.removeItem('mindme.map-groups.migrated.v1')
        localStorage.setItem(
          'mindme.map-groups.v1',
          JSON.stringify({
            version: 1,
            groups: [{ id: 'group-legacy', name: legacyGroup, order: 0, collapsed: false }],
            assignments: {},
          }),
        )
      },
      { legacyGroup },
    )
    await pageB.goto(base)
    await expect(
      pageB.getByRole('button', { name: `折叠分组 ${cloudGroup}`, exact: true }),
    ).toBeVisible({
      timeout: 20000,
    })
    await expect(
      pageB.getByRole('group', { name: `分组 ${legacyGroup}`, exact: true }),
    ).toHaveCount(0)
    const stored = await pageB.evaluate(() => ({
      legacy: localStorage.getItem('mindme.map-groups.v1'),
      migrated: localStorage.getItem('mindme.map-groups.migrated.v1'),
    }))
    expect(stored.legacy).toContain(legacyGroup)
    expect(stored.migrated).toBe('1')
  } finally {
    await a.close()
    await b.close()
  }
})
