import { expect, test } from '@playwright/test'

const categories = [
  '快速开始',
  '节点编辑与整理',
  '连线与概括',
  '快捷键',
  '画布与分区',
  '多脑图管理',
  '导入与备份',
  '保存、离线与同步',
  '登录与账号恢复',
  'MCP 连接',
  'AI 助手',
  '常见问题与限制',
]

test('使用指南十二个栏目、正文搜索、安全提示、相关主题和空结果', async ({ page }) => {
  await page.goto('/')
  const open = page.getByRole('button', { name: '使用指南', exact: true })
  await open.focus()
  await open.press('Enter')
  const dialog = page.getByRole('dialog')
  const nav = dialog.getByRole('navigation', { name: '帮助栏目' })
  const search = dialog.getByRole('searchbox', { name: '搜索帮助文章' })
  await expect(search).toBeFocused()
  await expect(nav.getByRole('button')).toHaveCount(12)
  for (const title of categories) {
    const link = nav.getByRole('button', { name: new RegExp(`^${title}`) })
    await link.click()
    await expect(link).toHaveAttribute('aria-current', 'page')
    await expect(dialog.getByRole('heading', { name: title, exact: true })).toBeVisible()
  }
  await search.fill('损坏文件整批取消')
  await expect(nav.getByRole('button')).toHaveCount(1)
  await expect(dialog.getByRole('heading', { name: '导入与备份', exact: true })).toBeVisible()
  await expect(dialog.getByRole('complementary', { name: 'JSON 不是完整备份' })).toContainText(
    '不能替代服务端完整备份',
  )
  await dialog
    .getByRole('navigation', { name: '相关主题' })
    .getByRole('button', { name: /保存、离线与同步/ })
    .click()
  await expect(search).toHaveValue('')
  await expect(nav.getByRole('button')).toHaveCount(12)
  await expect(dialog.getByRole('heading', { name: '保存、离线与同步', exact: true })).toBeVisible()
  await expect(
    dialog.getByRole('complementary', { name: '不要清除站点数据来排查同步' }),
  ).toContainText('待同步队列')
  await search.fill('不存在的帮助词条')
  await expect(dialog.getByRole('heading', { name: '没有找到相关内容' })).toBeVisible()
  await dialog.getByRole('button', { name: '浏览全部栏目' }).click()
  await expect(nav.getByRole('button')).toHaveCount(12)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(open).toBeFocused()
})

test('三组配图加载完整且有图注/替代文本，同步状态图准确区分本机与云端', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: '使用指南', exact: true }).click()
  const help = page.getByRole('dialog')
  const nav = help.getByRole('navigation', { name: '帮助栏目' })

  await nav.getByRole('button', { name: /^快速开始/ }).click()
  const overview = help.getByRole('img', { name: /界面示意/ })
  await overview.scrollIntoViewIfNeeded()
  await expect(overview).toHaveJSProperty('naturalWidth', 1440)
  await expect(
    help.getByText(
      '脑图列表，以及导入、备份、回收站、快捷键、使用指南等入口；登录后还会出现「MCP 连接」。',
    ),
  ).toBeVisible()
  await expect(help.getByRole('link', { name: '查看原图' })).toHaveAttribute('target', '_blank')

  await nav.getByRole('button', { name: /^画布与分区/ }).click()
  const canvasImages = help.getByRole('article').locator('.help-illustration img')
  await expect(canvasImages).toHaveCount(2)
  for (const image of await canvasImages.all()) {
    await image.scrollIntoViewIfNeeded()
    await expect
      .poll(() =>
        image.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth > 0),
      )
      .toBe(true)
  }
  await expect(help.getByText('步骤 1：用分区右上角的拆分按钮复制当前视图。')).toBeVisible()
  await expect(help.getByText('步骤 2：使用标题路径中的上层项目返回。')).toBeVisible()

  await nav.getByRole('button', { name: /^保存、离线与同步/ }).click()
  const flow = help.getByRole('group', { name: '本机保存与云端同步状态图' })
  await expect(flow.getByRole('region', { name: '本机保存状态' })).toBeVisible()
  await expect(flow.getByRole('region', { name: '云端同步状态' })).toBeVisible()
  await expect(flow.getByText('本地已保存', { exact: true })).toBeVisible()
  await expect(flow.getByText('待同步', { exact: true })).toBeVisible()
  await expect(flow.getByText('已同步', { exact: true })).toBeVisible()
  await expect(flow.getByText('离线或同步失败')).toBeVisible()
})

test('完整快捷键分组检索、切换系统，保留原快速面板', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: '快捷键', exact: true }).click()
  const quick = page.getByRole('dialog')
  await expect(quick.getByText('新增子主题')).toBeVisible()
  await quick.getByRole('button', { name: /在使用指南中搜索快捷键/ }).click()
  const help = page.getByRole('dialog')
  await expect(help.getByRole('heading', { name: '快捷键', exact: true })).toBeVisible()
  await expect(help.getByRole('table')).toHaveCount(5)
  const platform = help.getByRole('group', { name: '快捷键系统' })
  await platform.getByRole('button', { name: 'Windows / Linux' }).click()
  const filter = help.getByRole('searchbox', { name: '筛选快捷键' })
  await filter.fill('Ctrl Enter')
  await expect(help.getByRole('table')).toHaveCount(1)
  await expect(help.getByText('Ctrl Enter', { exact: true })).toBeVisible()
  await filter.fill('顺时针')
  await expect(help.getByText('逆时针 / 顺时针调整同级顺序')).toBeVisible()
  await expect(help.getByText('Alt ↑ / Alt ↓', { exact: true })).toBeVisible()
  await platform.getByRole('button', { name: 'macOS' }).click()
  await expect(help.getByText('⌥ ↑ / ⌥ ↓', { exact: true })).toBeVisible()
  await filter.fill('不存在的快捷键')
  await expect(help.getByText(/没有匹配的快捷键/)).toBeVisible()
  await help.getByRole('searchbox', { name: '搜索帮助文章' }).fill('Tab')
  await expect(help.getByRole('heading', { name: '快捷键', exact: true })).toBeVisible()
})

test('窄屏帮助独立滚动，弹窗操作保留画布的内容、选择和视角', async ({ page }, testInfo) => {
  await page.goto('/')
  const node = page.getByRole('button', { name: '节点 想要探索的事', exact: true })
  await node.click()
  const count = await page.locator('.mind-node').count()
  const selected = await page.locator('.mind-node.selected').getAttribute('data-node-id')
  const transform = await page.locator('.graph > g').first().getAttribute('transform')
  await page.getByRole('button', { name: '使用指南', exact: true }).click()
  const help = page.getByRole('dialog')
  await page.keyboard.press('Control+]')
  await expect(page.getByLabel('节点属性', { exact: true })).toBeVisible()
  await help.getByRole('searchbox', { name: '搜索帮助文章' }).fill('不能替代服务端完整备份')
  await expect(page.locator('.mind-node')).toHaveCount(count)
  await help.getByRole('button', { name: '关闭对话框' }).click()
  await expect(page.locator('.mind-node.selected')).toHaveAttribute('data-node-id', selected!)
  await expect(page.locator('.graph > g').first()).toHaveAttribute('transform', transform!)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: '使用指南', exact: true }).click()
  const nav = help.getByRole('navigation', { name: '帮助栏目' })
  await nav.getByRole('button', { name: /^保存、离线与同步/ }).click()
  const article = help.getByRole('article')
  await expect(
    article.getByRole('heading', { name: '保存、离线与同步', exact: true }),
  ).toBeVisible()
  const layout = await help.evaluate((dialog) => {
    const body = dialog.querySelector('.help-article')!
    const r = dialog.getBoundingClientRect()
    return {
      overflows: dialog.scrollWidth > dialog.clientWidth,
      articleScrolls: body.scrollHeight > body.clientHeight,
      bottom: r.bottom,
      height: innerHeight,
    }
  })
  expect(layout.overflows).toBe(false)
  expect(layout.articleScrolls).toBe(true)
  expect(layout.bottom).toBeLessThanOrEqual(layout.height)
  await article
    .getByRole('complementary', { name: '不要清除站点数据来排查同步' })
    .scrollIntoViewIfNeeded()
  await expect(
    article.getByRole('complementary', { name: '不要清除站点数据来排查同步' }),
  ).toBeInViewport()
  await nav.getByRole('button', { name: /^画布与分区/ }).click()
  const images = article.locator('.help-illustration img')
  await expect(images).toHaveCount(2)
  for (const image of await images.all()) {
    await image.scrollIntoViewIfNeeded()
    const dimensions = await image.evaluate((element) => {
      const image = element.getBoundingClientRect()
      const article = element.closest('.help-article')!.getBoundingClientRect()
      return { imageWidth: image.width, articleWidth: article.width }
    })
    expect(dimensions.imageWidth).toBeLessThanOrEqual(dimensions.articleWidth)
  }
  await page.screenshot({ path: testInfo.outputPath('使用指南-窄屏.png') })
})

test('帮助文档覆盖连线、概括和MCP 连接', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: '使用指南', exact: true }).click()
  const help = page.getByRole('dialog'),
    nav = help.getByRole('navigation', { name: '帮助栏目' })
  await nav.getByRole('button', { name: /^连线与概括/ }).click()
  await expect(help.getByRole('heading', { name: '创建与编辑连线', exact: true })).toBeVisible()
  await expect(help.getByRole('heading', { name: '创建与编辑概括', exact: true })).toBeVisible()
  await expect(
    help.getByRole('complementary', { name: '连线不包含在当前 JSON 导出中' }),
  ).toContainText('不保留跨节点连线')
  await nav.getByRole('button', { name: /^MCP 连接/ }).click()
  await expect(
    help.getByRole('heading', { name: '创建连接与一次性凭据', exact: true }),
  ).toBeVisible()
  await expect(help.getByRole('heading', { name: '批准读取与写入提案', exact: true })).toBeVisible()
  await expect(help.getByRole('heading', { name: '修改连接设置与限额', exact: true })).toBeVisible()
  await expect(help.getByRole('heading', { name: '创建新脑图', exact: true })).toBeVisible()
  await expect(help.getByRole('heading', { name: '分支级写入范围', exact: true })).toBeVisible()
  await expect(
    help.getByRole('heading', { name: '远程接入：Streamable HTTP', exact: true }),
  ).toBeVisible()
  await expect(help.getByText(/\/api\/agent\/mcp/).first()).toBeVisible()
  await expect(help.getByText(/确认分支新位置并恢复写入/).first()).toBeVisible()
  await expect(help.getByText(/mindme_propose_new_map/).first()).toBeVisible()
  await expect(
    help.getByRole('heading', { name: '自动写入、限额与图标目录', exact: true }),
  ).toBeVisible()
  await expect(help.getByText(/新连接默认五类全部不允许/)).toBeVisible()
  await expect(help.getByText(/只有成功应用才计数/)).toBeVisible()
  await expect(help.getByText(/同一提案里的操作按提交顺序依次校验与应用/)).toBeVisible()
  await expect(help.getByText(/修改授权范围或读取确认方式会立即作废/)).toBeVisible()
  await expect(help.getByText(/最近冲突的提案/)).toBeVisible()
  await expect(help.getByRole('complementary', { name: '凭据只显示一次' })).toContainText(
    '撤销该连接',
  )
  await help.getByRole('searchbox', { name: '搜索帮助文章' }).fill('MINDME_AGENT_TOKEN')
  await expect(nav.getByRole('button')).toHaveCount(1)
  await expect(nav.getByRole('button', { name: /^MCP 连接/ })).toBeVisible()
})

test('使用指南可打开并复制 MCP 客户端配置指南', async ({ page, context, browserName }) => {
  if (browserName === 'chromium') {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  }
  await page.goto('/')
  await page.getByRole('button', { name: '使用指南', exact: true }).click()
  const help = page.getByRole('dialog')
  await help
    .getByRole('navigation', { name: '帮助栏目' })
    .getByRole('button', { name: /^MCP 连接/ })
    .click()
  await expect(
    help.getByRole('button', { name: '查看 Mindme MCP 客户端配置指南', exact: true }),
  ).toBeVisible()
  await help.getByRole('button', { name: '查看 Mindme MCP 客户端配置指南', exact: true }).click()
  await expect(help.getByRole('heading', { name: 'MCP 客户端配置指南', exact: true })).toBeVisible()
  const content = help.getByLabel('MCP 客户端配置指南内容', { exact: true })
  await expect(content).toHaveValue(/# Mindme MCP 客户端配置指南/)
  await expect(content).toHaveValue(/Streamable HTTP/)
  await expect(content).toHaveValue(/mindme_propose_new_map/)
  await expect(content).not.toHaveValue(/公开版/)
  await help.getByRole('button', { name: '复制指南', exact: true }).click()
  await expect(help.getByText('已复制指南')).toBeVisible()
  if (browserName === 'chromium') {
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      await content.inputValue(),
    )
  }
  await help.getByRole('button', { name: /返回使用指南/ }).click()
  await expect(
    help.getByRole('heading', { name: '远程接入：Streamable HTTP', exact: true }),
  ).toBeVisible()
})

test('帮助文档说明大图上限、文件限制、历史裁剪与旧版本兼容', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: '使用指南', exact: true }).click()
  const help = page.getByRole('dialog'),
    nav = help.getByRole('navigation', { name: '帮助栏目' })
  await nav.getByRole('button', { name: /^导入与备份/ }).click()
  await expect(help.getByText(/不超过 64 MiB 的 \.xmind 文件/)).toBeVisible()
  await expect(help.getByText(/不超过 64 MiB 的 mindme JSON 文件/)).toBeVisible()
  await nav.getByRole('button', { name: /^常见问题与限制/ }).click()
  await expect(help.getByRole('heading', { name: '导入失败或达到上限', exact: true })).toBeVisible()
  await expect(help.getByText(/每图最多 50000 个节点/)).toBeVisible()
  await expect(help.getByText(/约 30000 个节点以内以流畅编辑为目标/)).toBeVisible()
  await expect(help.getByText(/单个文件最大 64 MiB/)).toBeVisible()
  await expect(help.getByRole('heading', { name: '大图和旧版本兼容', exact: true })).toBeVisible()
  await expect(help.getByText(/旧版本应用或旧版服务端仍按每图 5000 个节点校验/)).toBeVisible()
  await expect(help.getByRole('complementary', { name: '大图先更新所有设备' })).toContainText(
    '刷新或升级',
  )
  await expect(
    help.getByRole('heading', { name: '历史版本和回收站怎么恢复', exact: true }),
  ).toBeVisible()
  await expect(help.getByText(/普通脑图最多保留 10 个自动版本/)).toBeVisible()
  await expect(help.getByText(/接近 50000 个节点的大图通常只保留约 2 个最新版本/)).toBeVisible()
  await help.getByRole('searchbox', { name: '搜索帮助文章' }).fill('旧版服务端')
  await expect(nav.getByRole('button')).toHaveCount(1)
  await expect(nav.getByRole('button', { name: /^常见问题与限制/ })).toBeVisible()
})

test('帮助文档说明如何更新到新版本', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: '使用指南', exact: true }).click()
  const help = page.getByRole('dialog'),
    nav = help.getByRole('navigation', { name: '帮助栏目' })
  await nav.getByRole('button', { name: /^常见问题与限制/ }).click()
  await expect(help.getByRole('heading', { name: '如何更新到新版本', exact: true })).toBeVisible()
  await expect(help.getByRole('complementary', { name: '先部署再刷新' })).toContainText(
    '需要先拉取并部署新版本',
  )
  await expect(
    help.getByText(/Mindme 只负责提示和刷新页面，不会自动升级服务器或本地文件/),
  ).toBeVisible()
  await expect(help.getByText(/在「账号与同步」弹窗的「版本更新」中/)).toBeVisible()
  await help.getByRole('searchbox', { name: '搜索帮助文章' }).fill('Agent 部署')
  await expect(help.getByRole('heading', { name: '如何更新到新版本', exact: true })).toBeVisible()
})

test('帮助文档说明脑图分组和 Home 全屏', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: '使用指南', exact: true }).click()
  const help = page.getByRole('dialog'),
    nav = help.getByRole('navigation', { name: '帮助栏目' })
  await nav.getByRole('button', { name: /^多脑图管理/ }).click()
  await expect(help.getByRole('heading', { name: '用分组整理脑图', exact: true })).toBeVisible()
  await expect(
    help.getByText(
      '分组名称、顺序和脑图归属会随脑图同步；分组折叠状态只保存在当前浏览器，不会同步到其他设备。',
    ),
  ).toBeVisible()
  await nav.getByRole('button', { name: /^画布与分区/ }).click()
  await expect(help.getByText(/按 Home/)).toBeVisible()
  await expect(help.getByText(/全屏后标题下方工具栏/)).toBeVisible()
})
