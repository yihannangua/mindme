import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { createMindmeServer } from '../../server/app'
import { configFromEnv } from '../../server/config'
import { createMap, makeNode } from '../../src/domain/model'
import { emptySpace, type Space } from '../../src/domain/types'
import { operation, ctx } from '../helpers'

const secret = 'agent-mcp-secret-longer-than-thirty-two-characters'
const cleanup: (() => Promise<unknown>)[] = []

function responseCookies(response: Response) {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] }
  return (
    headers.getSetCookie?.() ??
    response.headers.get('set-cookie')?.split(/, (?=[^;]+=)/) ??
    []
  ).map((cookie) => cookie.split(';', 1)[0])
}

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'mindme-agent-mcp-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const staticDir = join(dir, 'dist')
  await mkdir(join(staticDir, 'assets'), { recursive: true })
  await writeFile(join(staticDir, 'index.html'), '<!doctype html><html>测试前端</html>')
  const config = configFromEnv({
    NODE_ENV: 'development',
    DEV_AUTH: 'true',
    SESSION_SECRET: secret,
    PUBLIC_ORIGIN: 'http://127.0.0.1:3180',
    DATABASE_PATH: join(dir, 'mindme.sqlite'),
    STATIC_DIR: staticDir,
    PORT: '0',
    AGENT_READONLY: 'true',
  })
  const app = createMindmeServer(config, { verifyIdentity: async () => 'agent-subject' })
  await new Promise<void>((resolve) => app.http.listen(0, '127.0.0.1', resolve))
  const address = app.http.address()
  if (!address || typeof address === 'string') throw new Error('未取得监听地址')
  config.origin = `http://127.0.0.1:${address.port}`
  cleanup.push(() => app.close())
  const request = (path: string, init?: RequestInit) => fetch(config.origin + path, init)
  const login = async () => {
    const response = await request('/auth/dev-login', {
      method: 'POST',
      headers: { origin: config.origin, 'content-type': 'application/json' },
      body: '{}',
    })
    const [cookie] = responseCookies(response)
    const info = (await (await request('/auth/session', { headers: { cookie } })).json()) as {
      csrf: string
    }
    return { cookie, csrf: info.csrf }
  }
  const post = (path: string, body: unknown, auth: { cookie: string; csrf: string }) =>
    request(path, {
      method: 'POST',
      headers: {
        cookie: auth.cookie,
        origin: config.origin,
        'content-type': 'application/json',
        'X-CSRF-Token': auth.csrf,
      },
      body: JSON.stringify(body),
    })
  const connect = async (
    overrides: Record<string, unknown> = {},
    auth?: { cookie: string; csrf: string },
  ) => {
    const session = auth ?? (await login())
    const response = await post(
      '/api/agent/connections',
      {
        name: 'Pi MCP 测试',
        clientType: 'pi',
        scopeMode: 'specific',
        mapIds: [],
        confirmMode: 'direct',
        expiresInDays: null,
        acknowledgeExternal: true,
        ...overrides,
      },
      session,
    )
    return { status: response.status, body: await response.json(), auth: session }
  }
  const maps = seedSpace(app)
  return { app, config, request, login, post, connect, maps }
}

function seedSpace(app: ReturnType<typeof createMindmeServer>) {
  const before = emptySpace()
  let space = createMap(before, '脑图甲', ctx(1000))
  const mapA = Object.values(space.maps).find((map) => map.title === '脑图甲')!
  space.maps[mapA.id].nodes['child-a'] = makeNode('child-a', mapA.rootId, '预算计划', 1)
  space = createMap(space, '脑图乙', ctx(1010))
  const mapB = Object.values(space.maps).find((map) => map.title === '脑图乙')!
  space.maps[mapB.id].nodes['child-b'] = makeNode('child-b', mapB.rootId, '机密预算', 1)
  const synced = app.space.sync(
    0,
    [operation(emptySpace(), space, 'agent-mcp-seed', 1000)],
    Date.now(),
  )
  if (synced.results[0]?.status !== 'accepted') throw new Error('种子数据未写入')
  return { mapA: mapA.id, mapB: mapB.id, rootA: mapA.rootId, rootB: mapB.rootId }
}

const repoRoot = resolve(import.meta.dirname, '../..')

async function bundleAdapter(dir: string) {
  const outfile = join(dir, 'agent-mcp.mjs')
  await build({
    entryPoints: [join(repoRoot, 'server/agent/mcp-stdio.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    logLevel: 'silent',
  })
  return outfile
}

function adapterEnv(config: { origin: string }, token: string) {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value
  env.MINDME_AGENT_URL = config.origin
  env.MINDME_AGENT_TOKEN = token
  env.MINDME_AGENT_APPROVAL_TIMEOUT_MS = '8000'
  return env
}

async function openClient(bundle: string, env: Record<string, string>) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bundle],
    env,
    stderr: 'pipe',
  })
  const client = new Client({ name: 'mindme-test-client', version: '1.0.0' })
  await client.connect(transport)
  cleanup.push(async () => {
    await client.close().catch(() => undefined)
  })
  return client
}

const textOf = (result: unknown) =>
  (result as { content: { type: string; text: string }[] }).content[0].text

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('MCP stdio 薄适配器', () => {
  it('完成握手、工具枚举与只读调用，且受限范围不泄漏其他脑图', async () => {
    const { config, connect, maps } = await fixture()
    const created = await connect({ mapIds: [maps.mapA] })
    expect(created.status).toBe(201)
    const bundle = await bundleAdapter(await mkdtemp(join(tmpdir(), 'mindme-mcp-bundle-')))
    const client = await openClient(bundle, adapterEnv(config, created.body.credential))

    const { tools } = await client.listTools()
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'mindme_get_map_batch',
      'mindme_get_map_outline',
      'mindme_get_marker_catalog',
      'mindme_get_subtree',
      'mindme_list_maps',
      'mindme_propose_changes',
      'mindme_propose_new_map',
      'mindme_search_nodes',
    ])
    const proposeTool = tools.find((tool) => tool.name === 'mindme_propose_changes')
    expect(JSON.stringify(proposeTool?.inputSchema)).toContain('add_tree')
    const createTool = tools.find((tool) => tool.name === 'mindme_propose_new_map')
    expect(JSON.stringify(createTool?.inputSchema)).toContain('nodes')

    const listResult = await client.callTool({ name: 'mindme_list_maps', arguments: {} })
    const list = JSON.parse(textOf(listResult))
    expect(list.source).toBe('server-synced')
    expect(list.data.maps.map((map: { id: string }) => map.id)).toEqual([maps.mapA])
    expect(textOf(listResult)).not.toContain('脑图乙')

    const forbidden = await client.callTool({
      name: 'mindme_get_subtree',
      arguments: { mapId: maps.mapB, nodeId: maps.rootB },
    })
    expect((forbidden as { isError?: boolean }).isError).toBe(true)
    expect(JSON.parse(textOf(forbidden)).code).toBe('NOT_FOUND')
  })

  it('逐次确认时等待 Mindme 批准后再返回内容', async () => {
    const { config, request, connect, maps } = await fixture()
    const created = await connect({ mapIds: [maps.mapA], confirmMode: 'confirm' })
    const bundle = await bundleAdapter(await mkdtemp(join(tmpdir(), 'mindme-mcp-bundle-')))
    const client = await openClient(bundle, adapterEnv(config, created.body.credential))
    const pending = client.callTool({
      name: 'mindme_get_subtree',
      arguments: { mapId: maps.mapA, nodeId: maps.rootA, depth: 1 },
    })
    let approvalId: string | null = null
    for (let attempt = 0; attempt < 40 && !approvalId; attempt++) {
      await sleep(100)
      const approvals = await (
        await request('/api/agent/approvals', { headers: { cookie: created.auth.cookie } })
      ).json()
      if (approvals.approvals.length) approvalId = approvals.approvals[0].id
    }
    expect(approvalId).toBeTruthy()
    const decision = await request(`/api/agent/approvals/${approvalId}/decision`, {
      method: 'POST',
      headers: {
        cookie: created.auth.cookie,
        origin: config.origin,
        'content-type': 'application/json',
        'X-CSRF-Token': created.auth.csrf,
      },
      body: JSON.stringify({ decision: 'once' }),
    })
    expect(decision.status).toBe(200)
    const result = await pending
    expect((result as { isError?: boolean }).isError).toBeFalsy()
    const body = JSON.parse(textOf(result))
    expect(body.data.nodes.length).toBeGreaterThan(1)
    expect(body.data.nodes.some((node: { text: string }) => node.text === '预算计划')).toBe(true)
  }, 20000)

  it('撤销连接后适配器读取返回错误而不是内容', async () => {
    const { config, request, connect, maps } = await fixture()
    const created = await connect({ mapIds: [maps.mapA] })
    const bundle = await bundleAdapter(await mkdtemp(join(tmpdir(), 'mindme-mcp-bundle-')))
    const client = await openClient(bundle, adapterEnv(config, created.body.credential))
    const revoke = await request(`/api/agent/connections/${created.body.connection.id}/revoke`, {
      method: 'POST',
      headers: {
        cookie: created.auth.cookie,
        origin: config.origin,
        'content-type': 'application/json',
        'X-CSRF-Token': created.auth.csrf,
      },
      body: '{}',
    })
    expect(revoke.status).toBe(200)
    const result = await client.callTool({ name: 'mindme_list_maps', arguments: {} })
    expect((result as { isError?: boolean }).isError).toBe(true)
    expect(JSON.parse(textOf(result)).code).toBe('UNAUTHORIZED')
  })

  it('MCP 可读取图标目录并按 auto 策略直接新增节点', async () => {
    const { config, connect, maps } = await fixture()
    const created = await connect({
      mapIds: [maps.mapA],
      writePolicy: { text: 'off', add: 'auto', delete: 'off', move: 'off', marker: 'off' },
    })
    expect(created.status).toBe(201)
    const bundle = await bundleAdapter(await mkdtemp(join(tmpdir(), 'mindme-mcp-bundle-')))
    const client = await openClient(bundle, adapterEnv(config, created.body.credential))

    const catalog = await client.callTool({ name: 'mindme_get_marker_catalog', arguments: {} })
    expect((catalog as { isError?: boolean }).isError).toBeFalsy()
    const catalogBody = JSON.parse(textOf(catalog))
    expect(catalogBody.data.totalValues).toBe(93)
    expect(catalogBody.data.categories).toHaveLength(9)

    const applied = await client.callTool({
      name: 'mindme_propose_changes',
      arguments: {
        mapId: maps.mapA,
        summary: 'MCP 自动新增',
        ops: [{ type: 'add', parentId: maps.rootA, text: 'MCP 自动节点' }],
      },
    })
    expect((applied as { isError?: boolean }).isError).toBeFalsy()
    const appliedBody = JSON.parse(textOf(applied))
    expect(appliedBody.status).toBe('applied')
    expect(appliedBody.addedNodeIds).toHaveLength(1)
  }, 20000)

  it('MCP 可提交创建新脑图提案，仍需在 Mindme 确认', async () => {
    const { config, connect, maps, request } = await fixture()
    const created = await connect({ mapIds: [maps.mapA], allowCreateMap: true })
    expect(created.status).toBe(201)
    const deniedCreated = await connect({ mapIds: [maps.mapA] })
    const deniedBundle = await bundleAdapter(await mkdtemp(join(tmpdir(), 'mindme-mcp-create-')))
    const deniedClient = await openClient(
      deniedBundle,
      adapterEnv(config, deniedCreated.body.credential),
    )
    const denied = await deniedClient.callTool({
      name: 'mindme_propose_new_map',
      arguments: { title: '未授权的新图', nodes: [] },
    })
    expect((denied as { isError?: boolean }).isError).toBe(true)
    expect(JSON.parse(textOf(denied)).code).toBe('FORBIDDEN')

    const bundle = await bundleAdapter(await mkdtemp(join(tmpdir(), 'mindme-mcp-create-')))
    const client = await openClient(bundle, adapterEnv(config, created.body.credential))
    const result = await client.callTool({
      name: 'mindme_propose_new_map',
      arguments: {
        title: 'MCP 新脑图',
        summary: 'MCP 创建提案',
        nodes: [{ text: '第一章', children: [{ text: '背景' }] }, { text: '第二章' }],
      },
    })
    expect((result as { isError?: boolean }).isError).toBeFalsy()
    const body = JSON.parse(textOf(result))
    expect(body.status).toBe('pending')
    expect(body.kind).toBe('create_map')
    const proposals = await (
      await request('/api/agent/proposals', { headers: { cookie: created.auth.cookie } })
    ).json()
    expect(
      proposals.proposals.some((proposal: { id: string }) => proposal.id === body.proposalId),
    ).toBe(true)
  }, 20000)
})
