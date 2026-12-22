import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMindmeServer } from '../../server/app'
import { configFromEnv } from '../../server/config'
import { loadState } from '../../shared/state'
import { createMap, makeNode } from '../../src/domain/model'
import { emptySpace, LIMITS, type Space } from '../../src/domain/types'
import { operation, ctx } from '../helpers'

const secret = 'agent-test-secret-longer-than-thirty-two-characters'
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

async function fixture(agentEnabled = true) {
  const dir = await mkdtemp(join(tmpdir(), 'mindme-agent-'))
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
    AGENT_READONLY: agentEnabled ? undefined : 'false',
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
    expect(response.status).toBe(200)
    const [cookie] = responseCookies(response)
    const info = (await (await request('/auth/session', { headers: { cookie } })).json()) as {
      csrf: string
    }
    return { cookie, csrf: info.csrf }
  }
  const post = (path: string, body: unknown, cookie: string, csrf: string) =>
    request(path, {
      method: 'POST',
      headers: {
        cookie,
        origin: config.origin,
        'content-type': 'application/json',
        'X-CSRF-Token': csrf,
      },
      body: JSON.stringify(body),
    })
  const connect = async (
    overrides: Record<string, unknown> = {},
    credentials?: { cookie: string; csrf: string },
  ) => {
    const auth = credentials ?? (await login())
    const response = await post(
      '/api/agent/connections',
      {
        name: 'Pi 测试连接',
        clientType: 'pi',
        scopeMode: 'specific',
        mapIds: [],
        confirmMode: 'direct',
        expiresInDays: null,
        acknowledgeExternal: true,
        ...overrides,
      },
      auth.cookie,
      auth.csrf,
    )
    return { status: response.status, body: await response.json(), auth }
  }
  const read = (credential: string, body: unknown) =>
    request('/api/agent/read', {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const statusOf = (credential: string, requestId: string) =>
    request(`/api/agent/read-requests/${requestId}`, {
      headers: { authorization: `Bearer ${credential}` },
    })
  const maps = seedSpace(app)
  return { app, config, request, login, post, connect, read, statusOf, maps }
}

function seedSpace(app: ReturnType<typeof createMindmeServer>) {
  const before = emptySpace()
  let space = createMap(before, '脑图甲', ctx(1000))
  const mapA = Object.values(space.maps).find((map) => map.title === '脑图甲')!
  const child = makeNode('child-a', mapA.rootId, '预算计划', 1)
  space.maps[mapA.id].nodes[child.id] = child
  space.maps[mapA.id].nodes['grand-a'] = makeNode('grand-a', child.id, '预算细节', 1)
  space = createMap(space, '脑图乙', ctx(1010))
  const mapB = Object.values(space.maps).find((map) => map.title === '脑图乙')!
  space.maps[mapB.id].nodes['child-b'] = makeNode('child-b', mapB.rootId, '机密预算', 1)
  const op = operation(before, space, 'agent-seed', 1000)
  const synced = app.space.sync(0, [op], Date.now())
  if (synced.results[0]?.status !== 'accepted') throw new Error('种子数据未写入')
  return { mapA: mapA.id, mapB: mapB.id, rootA: mapA.rootId, rootB: mapB.rootId }
}

function bumpVersion(app: ReturnType<typeof createMindmeServer>) {
  const current = loadState(app.database.sql)
  const before = structuredClone(current.space)
  const after: Space = createMap(current.space, '脑图丙', ctx(9000))
  const synced = app.space.sync(
    current.seq,
    [operation(before, after, 'agent-bump', 9000, 1, current.seq)],
    Date.now(),
  )
  if (synced.results[0]?.status !== 'accepted') throw new Error('版本写入失败')
}

function proposeNewMap(
  request: (path: string, init?: RequestInit) => Promise<Response>,
  credential: string,
  requestId: string,
  params: unknown,
) {
  return request('/api/agent/propose', {
    method: 'POST',
    headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      apiVersion: 1,
      requestId,
      action: 'mindme_propose_new_map',
      params,
    }),
  })
}

describe('外部 Agent 只读 MVP', () => {
  it('创建连接必须显式选择范围并确认外发，凭据只显示一次', async () => {
    const { app, request, connect, maps } = await fixture()
    const noScope = await connect({ mapIds: [] })
    expect(noScope.status).toBe(400)
    const noAck = await connect({ mapIds: [maps.mapA], acknowledgeExternal: false })
    expect(noAck.status).toBe(400)
    const preselectedAll = await connect({ scopeMode: 'all', mapIds: [maps.mapA] })
    expect(preselectedAll.status).toBe(400)
    const created = await connect({ scopeMode: 'all', mapIds: [] })
    expect(created.status).toBe(201)
    expect(created.body.credential).toMatch(/^mmr_[A-Za-z0-9_-]{40,}$/)
    expect(created.body.connection.scopeMode).toBe('all')
    expect(created.body.connection.mapIds).toEqual([])
    expect(created.body.connection.permissions).toEqual(['read'])
    const row = app.database.sql
      .exec<{ token_hash: string }>('SELECT token_hash FROM agent_connections')
      .toArray()[0]
    expect(row.token_hash).not.toContain(created.body.credential)
    const listResponse = await request('/api/agent/connections', {
      headers: { cookie: created.auth.cookie },
    })
    const list = await listResponse.json()
    expect(listResponse.status).toBe(200)
    expect(list.connections).toHaveLength(1)
    expect(JSON.stringify(list)).not.toContain(created.body.credential)
    expect(list.connections[0].status).toBe('active')
  })

  it('未启用时 Agent 入口不存在且不改动数据库', async () => {
    const { app, request, login } = await fixture(false)
    const agentTables = () =>
      app.database.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'agent_%'",
        )
        .toArray()
    const { cookie } = await login()
    expect((await request('/api/agent/connections', { headers: { cookie } })).status).toBe(404)
    expect(
      (
        await request('/api/agent/read', {
          method: 'POST',
          headers: { authorization: 'Bearer mmr_x', 'content-type': 'application/json' },
          body: '{}',
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await request('/api/agent/mcp', {
          method: 'POST',
          headers: {
            authorization: 'Bearer mmr_x',
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
          },
          body: '{}',
        })
      ).status,
    ).toBe(404)
    expect(agentTables()).toEqual([])
    expect(app.database.readMeta('agentTokenPepper')).toBeUndefined()
  })

  it('启用后首次访问 Agent 接口才创建存储', async () => {
    const { app, request, login } = await fixture(true)
    const agentTables = () =>
      app.database.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'agent_%'",
        )
        .toArray()
    expect(agentTables()).toEqual([])
    expect(app.database.readMeta('agentTokenPepper')).toBeUndefined()
    const { cookie } = await login()
    expect((await request('/api/agent/connections', { headers: { cookie } })).status).toBe(200)
    expect(agentTables().length).toBeGreaterThan(0)
    expect(app.database.readMeta('agentTokenPepper')).toBeTruthy()
  })

  it('指定范围只读，不泄漏未授权脑图且错误无差异', async () => {
    const { maps, request, connect, read } = await fixture()
    const created = await connect({ mapIds: [maps.mapA] })
    const credential = created.body.credential as string
    const cookie = created.auth.cookie
    const list = await (
      await read(credential, {
        apiVersion: 1,
        requestId: 'req-list-0001',
        action: 'mindme_list_maps',
        params: {},
      })
    ).json()
    expect(list.source).toBe('server-synced')
    expect(list.data.maps.map((map: { id: string }) => map.id)).toEqual([maps.mapA])
    expect(JSON.stringify(list)).not.toContain('脑图乙')
    const forbidden = await read(credential, {
      apiVersion: 1,
      requestId: 'req-sub-b-001',
      action: 'mindme_get_subtree',
      params: { mapId: maps.mapB, nodeId: maps.rootB },
    })
    const missing = await read(credential, {
      apiVersion: 1,
      requestId: 'req-sub-x-001',
      action: 'mindme_get_subtree',
      params: { mapId: 'no-such-map', nodeId: maps.rootB },
    })
    expect(forbidden.status).toBe(404)
    expect(missing.status).toBe(404)
    expect(await forbidden.text()).toBe(await missing.text())
    const search = await (
      await read(credential, {
        apiVersion: 1,
        requestId: 'req-search-001',
        action: 'mindme_search_nodes',
        params: { keyword: '预算' },
      })
    ).json()
    expect(search.data.results.length).toBeGreaterThan(0)
    expect(search.data.results.every((hit: { mapId: string }) => hit.mapId === maps.mapA)).toBe(
      true,
    )
    expect(JSON.stringify(search)).not.toContain('机密预算')
  })

  it('子树深度截断与游标绑定版本，变更后旧游标拒绝续页', async () => {
    const { app, maps, connect, read } = await fixture()
    const direct = await connect({ mapIds: [maps.mapA] })
    const shallow = await (
      await read(direct.body.credential, {
        apiVersion: 1,
        requestId: 'req-sub-0001',
        action: 'mindme_get_subtree',
        params: { mapId: maps.mapA, nodeId: maps.rootA, depth: 0 },
      })
    ).json()
    expect(shallow.data.nodes).toHaveLength(1)
    expect(shallow.page.truncated).toBe(true)
    expect(shallow.page.truncation).toBe('depth')
    const all = await connect({ scopeMode: 'all', mapIds: [] })
    const page1Response = await read(all.body.credential, {
      apiVersion: 1,
      requestId: 'req-page-0001',
      action: 'mindme_list_maps',
      params: { limit: 1 },
    })
    const page1 = await page1Response.json()
    expect(page1Response.status).toBe(200)
    expect(page1.page.nextCursor).toBeTruthy()
    const cursor = page1.page.nextCursor as string
    bumpVersion(app)
    const stale = await read(all.body.credential, {
      apiVersion: 1,
      requestId: 'req-page-0002',
      action: 'mindme_list_maps',
      params: { limit: 1, cursor },
    })
    expect(stale.status).toBe(409)
    const tampered = await read(all.body.credential, {
      apiVersion: 1,
      requestId: 'req-page-0003',
      action: 'mindme_list_maps',
      params: { limit: 1, cursor: `${cursor.slice(0, -4)}AAAA` },
    })
    expect(tampered.status).toBe(409)
  })

  it('逐次确认不返回内容，单次许可只消费一次且不能跨连接', async () => {
    const { maps, config, request, connect, read, statusOf } = await fixture()
    const { auth } = await connect({ mapIds: [maps.mapA], confirmMode: 'confirm' })
    const created = await connect({ mapIds: [maps.mapA], confirmMode: 'confirm' }, auth)
    const credential = created.body.credential as string
    const first = await read(credential, {
      apiVersion: 1,
      requestId: 'req-confirm-01',
      action: 'mindme_get_subtree',
      params: { mapId: maps.mapA, nodeId: maps.rootA, depth: 1 },
    })
    expect(first.status).toBe(202)
    const pending = await first.json()
    expect(pending.status).toBe('pending')
    expect(pending.data).toBeUndefined()
    expect(JSON.stringify(pending)).not.toContain('脑图甲')
    const poll = await (await statusOf(credential, 'req-confirm-01')).json()
    expect(poll.status).toBe('pending')
    const approvalsResponse = await request('/api/agent/approvals', {
      headers: { cookie: auth.cookie },
    })
    const approvals = await approvalsResponse.json()
    expect(approvals.approvals).toHaveLength(1)
    expect(approvals.approvals[0].action).toBe('mindme_get_subtree')
    const approveResponse = await request(
      `/api/agent/approvals/${approvals.approvals[0].id}/decision`,
      {
        method: 'POST',
        headers: {
          cookie: auth.cookie,
          origin: config.origin,
          'content-type': 'application/json',
          'X-CSRF-Token': auth.csrf,
        },
        body: JSON.stringify({ decision: 'once' }),
      },
    )
    expect(approveResponse.status).toBe(200)
    const retry = await read(credential, {
      apiVersion: 1,
      requestId: 'req-confirm-01',
      action: 'mindme_get_subtree',
      params: { mapId: maps.mapA, nodeId: maps.rootA, depth: 1 },
    })
    expect(retry.status).toBe(200)
    const retryBody = await retry.json()
    expect(retryBody.data.nodes.length).toBeGreaterThan(1)
    const replay = await read(credential, {
      apiVersion: 1,
      requestId: 'req-confirm-01',
      action: 'mindme_get_subtree',
      params: { mapId: maps.mapA, nodeId: maps.rootA, depth: 1 },
    })
    expect(replay.status).toBe(409)
    const other = await connect({ mapIds: [maps.mapA], confirmMode: 'confirm' }, auth)
    const cross = await statusOf(other.body.credential, 'req-confirm-01')
    expect(cross.status).toBe(404)
  })

  it('任务许可限定范围与 15 分钟上限，超出范围重新确认', async () => {
    const { maps, config, request, connect, read } = await fixture()
    const { auth } = await connect({ scopeMode: 'all', mapIds: [] })
    const created = await connect({ scopeMode: 'all', mapIds: [], confirmMode: 'confirm' }, auth)
    const credential = created.body.credential as string
    await read(credential, {
      apiVersion: 1,
      requestId: 'req-task-0001',
      action: 'mindme_get_subtree',
      params: { mapId: maps.mapA, nodeId: maps.rootA },
    })
    const approvals = await (
      await request('/api/agent/approvals', { headers: { cookie: auth.cookie } })
    ).json()
    const permitResponse = await request(
      `/api/agent/approvals/${approvals.approvals[0].id}/decision`,
      {
        method: 'POST',
        headers: {
          cookie: auth.cookie,
          origin: config.origin,
          'content-type': 'application/json',
          'X-CSRF-Token': auth.csrf,
        },
        body: JSON.stringify({
          decision: 'task',
          mapIds: [maps.mapA],
          actions: ['mindme_get_subtree'],
          minutes: 15,
        }),
      },
    )
    expect(permitResponse.status).toBe(200)
    const outcome = await permitResponse.json()
    expect(outcome.permit.kind).toBe('task')
    expect(outcome.permit.expiresAt - outcome.request.decidedAt).toBeLessThanOrEqual(15 * 60 * 1000)
    const allowed = await read(credential, {
      apiVersion: 1,
      requestId: 'req-task-0002',
      action: 'mindme_get_subtree',
      params: { mapId: maps.mapA, nodeId: maps.rootA },
    })
    expect(allowed.status).toBe(200)
    const outside = await read(credential, {
      apiVersion: 1,
      requestId: 'req-task-0003',
      action: 'mindme_get_subtree',
      params: { mapId: maps.mapB, nodeId: maps.rootB },
    })
    expect(outside.status).toBe(202)
    const outsideBody = await outside.json()
    expect(outsideBody.data).toBeUndefined()
  })

  it('过期与撤销后拒绝读取，撤销清理待办且可重复调用', async () => {
    const { app, maps, config, request, connect, read } = await fixture()
    const { auth } = await connect({ mapIds: [maps.mapA] })
    const created = await connect({ mapIds: [maps.mapA], confirmMode: 'confirm' }, auth)
    const credential = created.body.credential as string
    const connectionId = created.body.connection.id as string
    await read(credential, {
      apiVersion: 1,
      requestId: 'req-revoke-01',
      action: 'mindme_get_subtree',
      params: { mapId: maps.mapA, nodeId: maps.rootA },
    })
    const pendingBefore = await request('/api/agent/approvals', {
      headers: { cookie: auth.cookie },
    })
    expect((await pendingBefore.json()).approvals).toHaveLength(1)
    app.database.sql.exec(
      'UPDATE agent_connections SET expires_at=? WHERE id=?',
      Date.now() - 1000,
      connectionId,
    )
    const expired = await read(credential, {
      apiVersion: 1,
      requestId: 'req-revoke-02',
      action: 'mindme_list_maps',
      params: {},
    })
    expect(expired.status).toBe(401)
    app.database.sql.exec('UPDATE agent_connections SET expires_at=NULL WHERE id=?', connectionId)
    const revoke = await request(`/api/agent/connections/${connectionId}/revoke`, {
      method: 'POST',
      headers: {
        cookie: auth.cookie,
        origin: config.origin,
        'content-type': 'application/json',
        'X-CSRF-Token': auth.csrf,
      },
      body: '{}',
    })
    expect(revoke.status).toBe(200)
    const after = await read(credential, {
      apiVersion: 1,
      requestId: 'req-revoke-03',
      action: 'mindme_list_maps',
      params: {},
    })
    expect(after.status).toBe(401)
    const approvals = await (
      await request('/api/agent/approvals', { headers: { cookie: auth.cookie } })
    ).json()
    expect(approvals.approvals).toHaveLength(0)
    const list = await (
      await request('/api/agent/connections', { headers: { cookie: auth.cookie } })
    ).json()
    const revoked = list.connections.find((item: { id: string }) => item.id === connectionId)
    expect(revoked.status).toBe('revoked')
    const again = await request(`/api/agent/connections/${connectionId}/revoke`, {
      method: 'POST',
      headers: {
        cookie: auth.cookie,
        origin: config.origin,
        'content-type': 'application/json',
        'X-CSRF-Token': auth.csrf,
      },
      body: '{}',
    })
    expect(again.status).toBe(200)
  })

  it('只读凭据不能写入或审批，浏览器会话也不能替代凭据', async () => {
    const { maps, request, connect, login } = await fixture()
    const direct = await connect({ mapIds: [maps.mapA] })
    const credential = direct.body.credential as string
    expect(
      (
        await request('/api/sync', {
          method: 'POST',
          headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
          body: JSON.stringify({ schemaVersion: 1, since: 0, operations: [] }),
        })
      ).status,
    ).toBe(401)
    expect(
      (
        await request('/api/agent/approvals', {
          headers: { authorization: `Bearer ${credential}` },
        })
      ).status,
    ).toBe(401)
    expect(
      (
        await request('/api/agent/approvals/any-id/decision', {
          method: 'POST',
          headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
          body: '{}',
        })
      ).status,
    ).toBe(401)
    const { cookie } = await login()
    expect(
      (
        await request('/api/agent/read', {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/json' },
          body: JSON.stringify({
            apiVersion: 1,
            requestId: 'req-session-1',
            action: 'mindme_list_maps',
            params: {},
          }),
        })
      ).status,
    ).toBe(401)
  })

  it('访问摘要不记录正文与搜索词，可清除且不撤销连接', async () => {
    const { config, request, connect, read } = await fixture()
    const created = await connect({ scopeMode: 'all', mapIds: [] })
    const credential = created.body.credential as string
    const connectionId = created.body.connection.id as string
    await read(credential, {
      apiVersion: 1,
      requestId: 'req-log-0001',
      action: 'mindme_search_nodes',
      params: { keyword: '机密预算' },
    })
    const log = await (
      await request('/api/agent/access-log', { headers: { cookie: created.auth.cookie } })
    ).json()
    expect(log.entries).toHaveLength(1)
    expect(log.entries[0].action).toBe('mindme_search_nodes')
    expect(log.entries[0].target).toBe('')
    expect(JSON.stringify(log)).not.toContain('机密预算')
    const clear = await request('/api/agent/access-log/clear', {
      method: 'POST',
      headers: {
        cookie: created.auth.cookie,
        origin: config.origin,
        'content-type': 'application/json',
        'X-CSRF-Token': created.auth.csrf,
      },
      body: JSON.stringify({ connectionId }),
    })
    expect(clear.status).toBe(200)
    const after = await (
      await request('/api/agent/access-log', { headers: { cookie: created.auth.cookie } })
    ).json()
    expect(after.entries).toHaveLength(0)
    const stillReads = await read(credential, {
      apiVersion: 1,
      requestId: 'req-log-0002',
      action: 'mindme_list_maps',
      params: {},
    })
    expect(stillReads.status).toBe(200)
  })

  it('超过每连接请求频率限制返回 429', async () => {
    const { maps, connect, read } = await fixture()
    const created = await connect({ mapIds: [maps.mapA] })
    const credential = created.body.credential as string
    const statuses: number[] = []
    for (let index = 0; index < 62; index++) {
      const response = await read(credential, {
        apiVersion: 1,
        requestId: `req-rate-${String(index).padStart(4, '0')}`,
        action: 'mindme_list_maps',
        params: {},
      })
      statuses.push(response.status)
    }
    expect(statuses[0]).toBe(200)
    expect(statuses.filter((status) => status === 429).length).toBeGreaterThan(0)
  })

  it('拒绝未知字段、非法 action 和超长搜索词', async () => {
    const { maps, connect, read } = await fixture()
    const created = await connect({ mapIds: [maps.mapA] })
    const credential = created.body.credential as string
    const cases = [
      {
        apiVersion: 1,
        requestId: 'req-bad-0001',
        action: 'mindme_list_maps',
        params: {},
        extra: 1,
      },
      { apiVersion: 1, requestId: 'req-bad-0002', action: 'mindme_delete_map', params: {} },
      {
        apiVersion: 1,
        requestId: 'req-bad-0003',
        action: 'mindme_search_nodes',
        params: { keyword: 'x'.repeat(101) },
      },
      { apiVersion: 2, requestId: 'req-bad-0004', action: 'mindme_list_maps', params: {} },
    ]
    for (const body of cases) expect((await read(credential, body)).status).toBe(400)
  })

  it('单次许可对连接级请求保留连接范围，不返回空列表', async () => {
    const { maps, config, request, connect, read } = await fixture()
    const created = await connect({ scopeMode: 'all', mapIds: [], confirmMode: 'confirm' })
    const credential = created.body.credential as string
    const first = await read(credential, {
      apiVersion: 1,
      requestId: 'req-once-list-01',
      action: 'mindme_list_maps',
      params: {},
    })
    expect(first.status).toBe(202)
    const approvals = await (
      await request('/api/agent/approvals', { headers: { cookie: created.auth.cookie } })
    ).json()
    const decision = await request(`/api/agent/approvals/${approvals.approvals[0].id}/decision`, {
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
    const retry = await read(credential, {
      apiVersion: 1,
      requestId: 'req-once-list-01',
      action: 'mindme_list_maps',
      params: {},
    })
    expect(retry.status).toBe(200)
    const body = await retry.json()
    expect((body.data.maps as { id: string }[]).map((map) => map.id).sort()).toEqual(
      [maps.mapA, maps.mapB].sort(),
    )
  })

  it('已建连接可编辑授权范围、读取确认方式与有效期，原凭据继续有效', async () => {
    const { maps, request, connect, read, post } = await fixture()
    const created = await connect({ mapIds: [maps.mapA], confirmMode: 'direct' })
    const credential = created.body.credential as string
    const connectionId = created.body.connection.id as string
    const auth = created.auth
    const update = (body: unknown) =>
      post(`/api/agent/connections/${connectionId}/settings`, body, auth.cookie, auth.csrf)

    const expanded = await update({
      scopeMode: 'all',
      mapIds: [],
      confirmMode: 'confirm',
      expiresInDays: 7,
    })
    expect(expanded.status).toBe(200)
    const expandedBody = (await expanded.json()) as any
    expect(expandedBody.connection).toMatchObject({
      id: connectionId,
      scopeMode: 'all',
      mapIds: [],
      confirmMode: 'confirm',
      permissions: ['read'],
    })
    expect(expandedBody.connection.createdAt).toBe(created.body.connection.createdAt)
    expect(expandedBody.connection.expiresAt - Date.now()).toBeGreaterThan(6 * 86400000)
    expect(JSON.stringify(expandedBody)).not.toContain(credential)

    const listRequest = {
      apiVersion: 1,
      requestId: 'req-edit-list-01',
      action: 'mindme_list_maps',
      params: {},
    }
    expect((await read(credential, listRequest)).status).toBe(202)
    const approvals = (
      (await (
        await request('/api/agent/approvals', { headers: { cookie: auth.cookie } })
      ).json()) as any
    ).approvals
    expect(approvals).toHaveLength(1)
    const approved = await post(
      `/api/agent/approvals/${approvals[0].id}/decision`,
      { decision: 'once' },
      auth.cookie,
      auth.csrf,
    )
    expect(approved.status).toBe(200)
    const listed = await read(credential, listRequest)
    expect(listed.status).toBe(200)
    const listedBody = await listed.json()
    expect((listedBody.data.maps as { id: string }[]).map((map) => map.id).sort()).toEqual(
      [maps.mapA, maps.mapB].sort(),
    )

    for (const invalid of [
      { scopeMode: 'specific', mapIds: [] },
      { scopeMode: 'all', mapIds: [maps.mapA] },
      { scopeMode: 'specific', mapIds: ['no-such-map'] },
      { confirmMode: 'sometimes' },
      { expiresInDays: 0 },
      { unknownField: true },
    ])
      expect((await update(invalid)).status).toBe(400)

    const narrowed = await update({
      scopeMode: 'specific',
      mapIds: [maps.mapB],
      confirmMode: 'direct',
      expiresInDays: null,
    })
    expect(narrowed.status).toBe(200)
    const narrowedBody = (await narrowed.json()) as any
    expect(narrowedBody.connection).toMatchObject({
      scopeMode: 'specific',
      mapIds: [maps.mapB],
      confirmMode: 'direct',
      expiresAt: null,
      permissions: ['read'],
    })
    const finalList = await read(credential, {
      apiVersion: 1,
      requestId: 'req-edit-list-02',
      action: 'mindme_list_maps',
      params: {},
    })
    expect(finalList.status).toBe(200)
    const finalBody = await finalList.json()
    expect((finalBody.data.maps as { id: string }[]).map((map) => map.id)).toEqual([maps.mapB])
  })

  it('缩小范围后待确认读取、临时许可和旧分页游标立即失效', async () => {
    const { app, maps, request, connect, read, post } = await fixture()
    const created = await connect({ scopeMode: 'all', mapIds: [], confirmMode: 'confirm' })
    const credential = created.body.credential as string
    const connectionId = created.body.connection.id as string
    const auth = created.auth
    const readMap = (requestId: string, mapId: string, nodeId: string) =>
      read(credential, {
        apiVersion: 1,
        requestId,
        action: 'mindme_get_subtree',
        params: { mapId, nodeId },
      })

    expect((await readMap('req-scope-read-b1', maps.mapB, maps.rootB)).status).toBe(202)
    expect((await readMap('req-scope-read-a1', maps.mapA, maps.rootA)).status).toBe(202)
    const approvals = (
      (await (
        await request('/api/agent/approvals', { headers: { cookie: auth.cookie } })
      ).json()) as any
    ).approvals as any[]
    const approvalA = approvals.find((item) => item.params.mapId === maps.mapA)
    expect(
      (
        await post(
          `/api/agent/approvals/${approvalA.id}/decision`,
          {
            decision: 'task',
            mapIds: [maps.mapA],
            actions: ['mindme_get_subtree'],
            minutes: 15,
          },
          auth.cookie,
          auth.csrf,
        )
      ).status,
    ).toBe(200)
    expect((await readMap('req-scope-read-a2', maps.mapA, maps.rootA)).status).toBe(200)

    // 先取得分页游标，随后改范围应使旧游标失效。
    const direct = await connect({ scopeMode: 'all', mapIds: [] })
    const page1 = await read(direct.body.credential as string, {
      apiVersion: 1,
      requestId: 'req-scope-cursor-1',
      action: 'mindme_list_maps',
      params: { limit: 1 },
    })
    const page1Body = await page1.json()
    expect(page1.status).toBe(200)
    const cursor = page1Body.page.nextCursor as string
    expect(cursor).toBeTruthy()
    expect(
      (
        await post(
          `/api/agent/connections/${direct.body.connection.id}/settings`,
          { scopeMode: 'specific', mapIds: [maps.mapA] },
          direct.auth.cookie,
          direct.auth.csrf,
        )
      ).status,
    ).toBe(200)
    const stale = await read(direct.body.credential as string, {
      apiVersion: 1,
      requestId: 'req-scope-cursor-2',
      action: 'mindme_list_maps',
      params: { limit: 1, cursor },
    })
    expect(stale.status).toBe(409)
    expect(((await stale.json()) as any).code).toBe('CURSOR_STALE')

    expect(
      (
        await post(
          `/api/agent/connections/${connectionId}/settings`,
          { scopeMode: 'specific', mapIds: [maps.mapB] },
          auth.cookie,
          auth.csrf,
        )
      ).status,
    ).toBe(200)
    const afterApprovals = (
      (await (
        await request('/api/agent/approvals', { headers: { cookie: auth.cookie } })
      ).json()) as any
    ).approvals as any[]
    expect(afterApprovals.filter((item) => item.connectionId === connectionId)).toHaveLength(0)
    const permits = app.database.sql
      .exec<{ count: number }>(
        'SELECT COUNT(*) AS count FROM agent_permits WHERE connection_id=?',
        connectionId,
      )
      .toArray()[0]
    expect(permits.count).toBe(0)

    expect((await readMap('req-scope-read-a3', maps.mapA, maps.rootA)).status).toBe(404)
    expect((await readMap('req-scope-read-b2', maps.mapB, maps.rootB)).status).toBe(202)
  })

  it('缩小范围会把越界待确认提案转为冲突并保留范围内提案', async () => {
    const { app, maps, request, connect, post } = await fixture()
    const created = await connect({ scopeMode: 'all', mapIds: [], allowWrite: true })
    const credential = created.body.credential as string
    const connectionId = created.body.connection.id as string
    const auth = created.auth
    const propose = (requestId: string, mapId: string, parentId: string, text: string) =>
      request('/api/agent/propose', {
        method: 'POST',
        headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          apiVersion: 1,
          requestId,
          action: 'mindme_propose_changes',
          params: { mapId, summary: '改范围提案测试', ops: [{ type: 'add', parentId, text }] },
        }),
      })

    const proposalB = await propose('req-scope-prop-b1', maps.mapB, maps.rootB, '越界新增')
    expect(proposalB.status).toBe(201)
    const proposalBId = ((await proposalB.json()) as any).proposalId as string
    const proposalA = await propose('req-scope-prop-a1', maps.mapA, maps.rootA, '范围内新增')
    expect(proposalA.status).toBe(201)
    const proposalAId = ((await proposalA.json()) as any).proposalId as string

    expect(
      (
        await post(
          `/api/agent/connections/${connectionId}/settings`,
          { scopeMode: 'specific', mapIds: [maps.mapA] },
          auth.cookie,
          auth.csrf,
        )
      ).status,
    ).toBe(200)
    const list = (await (
      await request('/api/agent/proposals', { headers: { cookie: auth.cookie } })
    ).json()) as any
    expect(list.proposals.map((proposal: any) => proposal.id)).toContain(proposalAId)
    expect(list.proposals.map((proposal: any) => proposal.id)).not.toContain(proposalBId)
    const conflict = list.conflicts.find((item: any) => item.id === proposalBId)
    expect(conflict).toMatchObject({ mapId: maps.mapB, conflictReason: expect.any(String) })
    expect(conflict.conflictReason).toContain('授权范围')
    expect(conflict.decidedAt).toBeGreaterThan(0)

    const applyingB = await post(
      `/api/agent/proposals/${proposalBId}/decision`,
      { decision: 'apply' },
      auth.cookie,
      auth.csrf,
    )
    expect(applyingB.status).toBe(409)
    expect(
      Object.values(loadState(app.database.sql).space.maps[maps.mapB].nodes).some(
        (node) => node.text === '越界新增',
      ),
    ).toBe(false)
    const applyingA = await post(
      `/api/agent/proposals/${proposalAId}/decision`,
      { decision: 'apply' },
      auth.cookie,
      auth.csrf,
    )
    expect(applyingA.status).toBe(200)
    expect(
      Object.values(loadState(app.database.sql).space.maps[maps.mapA].nodes).some(
        (node) => node.text === '范围内新增',
      ),
    ).toBe(true)
  })

  it('访问摘要可按连接清除，不影响其他连接或授权', async () => {
    const { request, connect, read, post } = await fixture()
    const first = await connect({ scopeMode: 'all', mapIds: [] })
    const second = await connect({ scopeMode: 'all', mapIds: [] }, first.auth)
    for (const [connection, suffix] of [
      [first, 'a'],
      [second, 'b'],
    ] as const)
      expect(
        (
          await read(connection.body.credential as string, {
            apiVersion: 1,
            requestId: `req-clear-log-${suffix}1`,
            action: 'mindme_list_maps',
            params: {},
          })
        ).status,
      ).toBe(200)
    let entries = (
      (await (
        await request('/api/agent/access-log', { headers: { cookie: first.auth.cookie } })
      ).json()) as any
    ).entries
    expect(entries).toHaveLength(2)
    const cleared = await post(
      '/api/agent/access-log/clear',
      { connectionId: first.body.connection.id },
      first.auth.cookie,
      first.auth.csrf,
    )
    expect(cleared.status).toBe(200)
    entries = (
      (await (
        await request('/api/agent/access-log', { headers: { cookie: first.auth.cookie } })
      ).json()) as any
    ).entries
    expect(entries).toHaveLength(1)
    expect(entries[0].connectionId).toBe(second.body.connection.id)
    expect(
      (
        await read(first.body.credential as string, {
          apiVersion: 1,
          requestId: 'req-clear-log-a2',
          action: 'mindme_list_maps',
          params: {},
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await read(second.body.credential as string, {
          apiVersion: 1,
          requestId: 'req-clear-log-b2',
          action: 'mindme_list_maps',
          params: {},
        })
      ).status,
    ).toBe(200)
  })

  it('创建脑图权限独立且默认关闭，五类写操作授权不会授予它', async () => {
    const { app, maps, request, connect, post } = await fixture()
    const plain = await connect({ scopeMode: 'all', mapIds: [] })
    expect(plain.body.connection.allowCreateMap).toBe(false)
    const denied = await proposeNewMap(
      request,
      plain.body.credential as string,
      'req-create-perm-01',
      { title: '权限测试新图', nodes: [{ text: '分支' }] },
    )
    expect(denied.status).toBe(403)
    expect(((await denied.json()) as any).code).toBe('FORBIDDEN')

    const auto = await connect({
      mapIds: [maps.mapA],
      writePolicy: { text: 'auto', add: 'auto', delete: 'auto', move: 'auto', marker: 'auto' },
    })
    expect(auto.body.connection.allowCreateMap).toBe(false)
    const stillDenied = await proposeNewMap(
      request,
      auto.body.credential as string,
      'req-create-perm-02',
      { title: '权限测试新图 2', nodes: [{ text: '分支' }] },
    )
    expect(stillDenied.status).toBe(403)

    const enabled = await post(
      `/api/agent/connections/${auto.body.connection.id}/settings`,
      { allowCreateMap: true },
      auto.auth.cookie,
      auto.auth.csrf,
    )
    expect(enabled.status).toBe(200)
    const enabledBody = (await enabled.json()) as any
    expect(enabledBody.connection.allowCreateMap).toBe(true)
    expect(enabledBody.connection.writePolicy).toMatchObject({
      text: 'auto',
      add: 'auto',
      delete: 'auto',
      move: 'auto',
      marker: 'auto',
    })
    const allowed = await proposeNewMap(
      request,
      auto.body.credential as string,
      'req-create-perm-03',
      { title: '权限测试新图 3', nodes: [{ text: '分支' }] },
    )
    expect(allowed.status).toBe(201)
    const allowedBody = (await allowed.json()) as any
    expect(allowedBody.kind).toBe('create_map')
    expect(allowedBody.status).toBe('pending')

    const disabled = await post(
      `/api/agent/connections/${auto.body.connection.id}/settings`,
      { allowCreateMap: false },
      auto.auth.cookie,
      auto.auth.csrf,
    )
    expect(disabled.status).toBe(200)
    const stillPending = await post(
      `/api/agent/proposals/${allowedBody.proposalId}/decision`,
      { decision: 'apply' },
      auto.auth.cookie,
      auto.auth.csrf,
    )
    expect(stillPending.status).toBe(403)
    expect(
      Object.values(loadState(app.database.sql).space.maps).some(
        (map) => map.title === '权限测试新图 3',
      ),
    ).toBe(false)
    const log = (await (
      await request('/api/agent/access-log', { headers: { cookie: auto.auth.cookie } })
    ).json()) as any
    expect(
      log.entries.some(
        (entry: any) =>
          entry.action === 'connection_settings' && entry.target.includes('创建脑图授权'),
      ),
    ).toBe(true)
  })

  it('创建新脑图：确认前不创建，确认后标题与树生效并自动加入连接范围', async () => {
    const { app, maps, request, connect, read, post } = await fixture()
    const title = '会议计划新图'
    const nodes = [
      { text: '第一章', children: [{ text: '背景' }, { text: '目标' }] },
      { text: '第二章' },
    ]
    const created = await connect({ mapIds: [maps.mapA], allowCreateMap: true })
    const credential = created.body.credential as string
    const auth = created.auth
    const proposed = await proposeNewMap(request, credential, 'req-create-map-01', {
      title,
      summary: '创建会议计划',
      nodes,
    })
    expect(proposed.status).toBe(201)
    const proposedBody = (await proposed.json()) as any
    expect(proposedBody).toMatchObject({ status: 'pending', kind: 'create_map' })
    const proposalId = proposedBody.proposalId as string
    expect(
      Object.values(loadState(app.database.sql).space.maps).some((map) => map.title === title),
    ).toBe(false)

    const listed = (await (
      await request('/api/agent/proposals', { headers: { cookie: auth.cookie } })
    ).json()) as any
    const proposal = listed.proposals.find((item: any) => item.id === proposalId)
    expect(proposal).toMatchObject({ kind: 'create_map', mapTitle: title, summary: '创建会议计划' })
    expect(proposal.items.map((item: any) => item.after)).toEqual([
      '第一章',
      '背景',
      '目标',
      '第二章',
    ])
    expect(proposal.items[1].parentId).toBe(proposal.items[0].nodeId)
    expect(proposal.items[3].parentId).toBe(proposal.rootId)

    const connectionsBefore = (await (
      await request('/api/agent/connections', { headers: { cookie: auth.cookie } })
    ).json()) as any
    expect(connectionsBefore.connections[0].mapIds).toEqual([maps.mapA])

    const applied = await post(
      `/api/agent/proposals/${proposalId}/decision`,
      { decision: 'apply' },
      auth.cookie,
      auth.csrf,
    )
    expect(applied.status).toBe(200)
    const appliedBody = (await applied.json()) as any
    expect(appliedBody).toMatchObject({ ok: true, status: 'applied' })
    const newMapId = appliedBody.createdMapId as string
    const state = loadState(app.database.sql)
    const newMap = state.space.maps[newMapId]
    expect(newMap.title).toBe(title)
    expect(newMap.nodes[newMap.rootId].text).toBe(title)
    expect(Object.keys(newMap.nodes)).toHaveLength(5)
    expect(newMap.history).toHaveLength(0)
    const rootChildren = Object.values(newMap.nodes)
      .filter((node) => node.parentId === newMap.rootId)
      .sort((a, b) => a.order - b.order)
    expect(rootChildren.map((node) => node.text)).toEqual(['第一章', '第二章'])
    const chapter = rootChildren[0]
    expect(
      Object.values(newMap.nodes)
        .filter((node) => node.parentId === chapter.id)
        .sort((a, b) => a.order - b.order)
        .map((node) => node.text),
    ).toEqual(['背景', '目标'])

    const connectionsAfter = (await (
      await request('/api/agent/connections', { headers: { cookie: auth.cookie } })
    ).json()) as any
    expect(connectionsAfter.connections[0].mapIds.sort()).toEqual([maps.mapA, newMapId].sort())
    const mapsList = await read(credential, {
      apiVersion: 1,
      requestId: 'req-create-map-read-1',
      action: 'mindme_list_maps',
      params: {},
    })
    expect(mapsList.status).toBe(200)
    const mapsBody = await mapsList.json()
    expect((mapsBody.data.maps as { id: string }[]).map((map) => map.id).sort()).toEqual(
      [maps.mapA, newMapId].sort(),
    )
    const subtree = await read(credential, {
      apiVersion: 1,
      requestId: 'req-create-map-read-2',
      action: 'mindme_get_subtree',
      params: { mapId: newMapId, nodeId: newMap.rootId, depth: 2 },
    })
    expect(subtree.status).toBe(200)
    const write = await request('/api/agent/propose', {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        apiVersion: 1,
        requestId: 'req-create-map-write-1',
        action: 'mindme_propose_changes',
        params: {
          mapId: newMapId,
          summary: '验证创建权限不授予自动写入',
          ops: [{ type: 'add', parentId: newMap.rootId, text: '不能自动写入' }],
        },
      }),
    })
    expect(write.status).toBe(403)
  })

  it('创建新脑图后读取仍遵循原读取确认方式', async () => {
    const { app, maps, request, connect, read, post } = await fixture()
    const created = await connect({
      mapIds: [maps.mapA],
      confirmMode: 'confirm',
      allowCreateMap: true,
    })
    const credential = created.body.credential as string
    const auth = created.auth
    const proposed = await proposeNewMap(request, credential, 'req-create-confirm-01', {
      title: '确认读取新图',
      nodes: [],
    })
    expect(proposed.status).toBe(201)
    const proposalId = ((await proposed.json()) as any).proposalId as string
    const applied = await post(
      `/api/agent/proposals/${proposalId}/decision`,
      { decision: 'apply' },
      auth.cookie,
      auth.csrf,
    )
    expect(applied.status).toBe(200)
    const newMapId = ((await applied.json()) as any).createdMapId as string
    const newRootId = loadState(app.database.sql).space.maps[newMapId].rootId
    const confirmation = await read(credential, {
      apiVersion: 1,
      requestId: 'req-create-confirm-read-1',
      action: 'mindme_get_subtree',
      params: { mapId: newMapId, nodeId: newRootId, depth: 0 },
    })
    expect(confirmation.status).toBe(202)
    expect(((await confirmation.json()) as any).data).toBeUndefined()
  })

  it('创建提案确认时可改文字、排除节点，也允许只创建标题根节点', async () => {
    const { app, maps, request, connect, post } = await fixture()
    const created = await connect({ mapIds: [maps.mapA], allowCreateMap: true })
    const credential = created.body.credential as string
    const auth = created.auth

    const proposed = await proposeNewMap(request, credential, 'req-create-edit-01', {
      title: '可编辑树',
      nodes: [{ text: '甲', children: [{ text: '甲一' }] }, { text: '乙' }],
    })
    expect(proposed.status).toBe(201)
    const proposalId = ((await proposed.json()) as any).proposalId as string
    const listed = (await (
      await request('/api/agent/proposals', { headers: { cookie: auth.cookie } })
    ).json()) as any
    const proposal = listed.proposals.find((item: any) => item.id === proposalId)
    const first = proposal.items.find((item: any) => item.after === '甲')
    const applied = await post(
      `/api/agent/proposals/${proposalId}/decision`,
      {
        decision: 'apply',
        ops: [{ type: 'add', nodeId: first.nodeId, parentId: first.parentId, text: '甲（已改）' }],
      },
      auth.cookie,
      auth.csrf,
    )
    expect(applied.status).toBe(200)
    const appliedBody = (await applied.json()) as any
    const edited = loadState(app.database.sql).space.maps[appliedBody.createdMapId]
    expect(Object.keys(edited.nodes)).toHaveLength(2)
    expect(
      Object.values(edited.nodes)
        .map((node) => node.text)
        .sort(),
    ).toEqual(['可编辑树', '甲（已改）'].sort())

    const rootOnly = await proposeNewMap(request, credential, 'req-create-edit-02', {
      title: '仅标题图',
      nodes: [{ text: '不会保留' }],
    })
    expect(rootOnly.status).toBe(201)
    const rootOnlyId = ((await rootOnly.json()) as any).proposalId as string
    const rootApplied = await post(
      `/api/agent/proposals/${rootOnlyId}/decision`,
      { decision: 'apply', ops: [] },
      auth.cookie,
      auth.csrf,
    )
    expect(rootApplied.status).toBe(200)
    const rootMap = loadState(app.database.sql).space.maps[
      ((await rootApplied.json()) as any).createdMapId
    ]
    expect(Object.keys(rootMap.nodes)).toHaveLength(1)
    expect(rootMap.nodes[rootMap.rootId].text).toBe('仅标题图')
  })

  it('拒绝、过期与重名冲突不创建脑图；范围变化不取消待确认创建提案', async () => {
    const { app, maps, request, connect, post } = await fixture()
    const created = await connect({ mapIds: [maps.mapA], allowCreateMap: true })
    const credential = created.body.credential as string
    const auth = created.auth
    const noMap = (title: string) =>
      !Object.values(loadState(app.database.sql).space.maps).some((map) => map.title === title)

    const denied = await proposeNewMap(request, credential, 'req-create-deny-01', {
      title: '拒绝的新图',
      nodes: [],
    })
    const deniedId = ((await denied.json()) as any).proposalId as string
    expect(
      (
        await post(
          `/api/agent/proposals/${deniedId}/decision`,
          { decision: 'deny' },
          auth.cookie,
          auth.csrf,
        )
      ).status,
    ).toBe(200)
    expect(noMap('拒绝的新图')).toBe(true)

    const expired = await proposeNewMap(request, credential, 'req-create-expire-01', {
      title: '过期的新图',
      nodes: [],
    })
    const expiredId = ((await expired.json()) as any).proposalId as string
    app.database.sql.exec('UPDATE agent_proposals SET expires_at=1 WHERE id=?', expiredId)
    expect(
      (
        await post(
          `/api/agent/proposals/${expiredId}/decision`,
          { decision: 'apply' },
          auth.cookie,
          auth.csrf,
        )
      ).status,
    ).toBe(409)
    expect(noMap('过期的新图')).toBe(true)

    const duplicate = await proposeNewMap(request, credential, 'req-create-dup-01', {
      title: '脑图甲',
      nodes: [],
    })
    expect(duplicate.status).toBe(400)

    const pending = await proposeNewMap(request, credential, 'req-create-conflict-01', {
      title: '冲突的新图',
      nodes: [{ text: '冲突节点' }],
    })
    const pendingId = ((await pending.json()) as any).proposalId as string
    const pendingData = (await (
      await request('/api/agent/proposals', { headers: { cookie: auth.cookie } })
    ).json()) as any
    const pendingItems = pendingData.proposals.find((item: any) => item.id === pendingId).items
    const pendingOps = pendingItems.map((item: any) => ({
      type: 'add',
      nodeId: item.nodeId,
      parentId: item.parentId,
      text: item.after,
    }))
    const current = loadState(app.database.sql)
    const next = createMap(current.space, '冲突的新图', ctx(9800))
    const synced = app.space.sync(
      current.seq,
      [operation(current.space, next, 'other-device', 9800, 1, current.seq)],
      Date.now(),
    )
    expect(synced.results[0]?.status).toBe('accepted')
    const conflict = await post(
      `/api/agent/proposals/${pendingId}/decision`,
      { decision: 'apply', ops: pendingOps },
      auth.cookie,
      auth.csrf,
    )
    expect(conflict.status).toBe(409)
    expect(((await conflict.json()) as any).code).toBe('PROPOSAL_CONFLICT')
    const listed = (await (
      await request('/api/agent/proposals', { headers: { cookie: auth.cookie } })
    ).json()) as any
    expect(
      listed.conflicts.some(
        (item: any) =>
          item.id === pendingId &&
          item.kind === 'create_map' &&
          item.conflictReason.includes('名称'),
      ),
    ).toBe(true)

    const acrossScope = await proposeNewMap(request, credential, 'req-create-scope-01', {
      title: '跨范围仍可创建',
      nodes: [],
    })
    const acrossScopeId = ((await acrossScope.json()) as any).proposalId as string
    expect(
      (
        await post(
          `/api/agent/connections/${created.body.connection.id}/settings`,
          { scopeMode: 'specific', mapIds: [maps.mapB] },
          auth.cookie,
          auth.csrf,
        )
      ).status,
    ).toBe(200)
    const afterScope = (await (
      await request('/api/agent/proposals', { headers: { cookie: auth.cookie } })
    ).json()) as any
    expect(afterScope.proposals.some((item: any) => item.id === acrossScopeId)).toBe(true)
    const appliedAcross = await post(
      `/api/agent/proposals/${acrossScopeId}/decision`,
      { decision: 'apply' },
      auth.cookie,
      auth.csrf,
    )
    expect(appliedAcross.status).toBe(200)
    const acrossMapId = ((await appliedAcross.json()) as any).createdMapId as string
    const connections = (await (
      await request('/api/agent/connections', { headers: { cookie: auth.cookie } })
    ).json()) as any
    expect(connections.connections[0].mapIds.sort()).toEqual([maps.mapB, acrossMapId].sort())
  })

  it('创建新脑图请求校验标题、节点文字、树深度与节点数上限', async () => {
    const { app, maps, request, connect } = await fixture()
    const created = await connect({ mapIds: [maps.mapA], allowCreateMap: true })
    const credential = created.body.credential as string
    for (const params of [
      { nodes: [] },
      { title: '缺少节点数组' },
      { title: '', nodes: [] },
      { title: 'x'.repeat(20001), nodes: [] },
      { title: '未知字段图', nodes: [], extra: true },
      { title: '节点格式图', nodes: ['不是对象'] },
      { title: '节点文字过长图', nodes: [{ text: 'x'.repeat(2001) }] },
    ])
      expect(
        (
          await proposeNewMap(
            request,
            credential,
            `req-create-bad-${Math.random().toString(36).slice(2, 10)}`,
            params,
          )
        ).status,
      ).toBe(400)

    const flat = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ text: `节点 ${index}` }))
    expect(
      (
        await proposeNewMap(request, credential, 'req-create-limit-501', {
          title: '节点数超限图',
          nodes: flat(501),
        })
      ).status,
    ).toBe(413)
    expect(
      (
        await proposeNewMap(request, credential, 'req-create-limit-500', {
          title: '节点数上限图',
          nodes: flat(500),
        })
      ).status,
    ).toBe(201)

    const chain = (depth: number) => {
      let nodes = [{ text: '末端' }]
      for (let index = 1; index < depth; index++)
        nodes = [{ text: `第 ${index} 层`, children: nodes }]
      return nodes
    }
    expect(
      (
        await proposeNewMap(request, credential, 'req-create-depth-32', {
          title: '树深上限图',
          nodes: chain(32),
        })
      ).status,
    ).toBe(201)
    expect(
      (
        await proposeNewMap(request, credential, 'req-create-depth-33', {
          title: '树深超限图',
          nodes: chain(33),
        })
      ).status,
    ).toBe(413)

    const beforeFull = loadState(app.database.sql)
    let almostFull = beforeFull.space
    while (Object.keys(almostFull.maps).length < LIMITS.maps)
      almostFull = createMap(
        almostFull,
        `填充图 ${Object.keys(almostFull.maps).length}`,
        ctx(20000),
      )
    const filled = app.space.sync(
      beforeFull.seq,
      [operation(beforeFull.space, almostFull, 'fill-maps', 20000, 1, beforeFull.seq)],
      Date.now(),
    )
    expect(filled.results[0]?.status).toBe('accepted')
    expect(
      (
        await proposeNewMap(request, credential, 'req-create-map-limit', {
          title: '第 201 张图',
          nodes: [],
        })
      ).status,
    ).toBe(413)
  })

  it('分支写入范围按脑图隔离，不能借此写其他授权脑图', async () => {
    const { maps, request, connect, read } = await fixture()
    const created = await connect({
      scopeMode: 'all',
      mapIds: [],
      writeScopeMode: 'branch',
      writeScopeBranches: [{ mapId: maps.mapA, nodeId: 'child-a' }],
      writePolicy: { text: 'confirm' },
    })
    expect(created.status).toBe(201)
    const credential = created.body.credential as string
    const write = (mapId: string, requestId: string, nodeId: string, text: string) =>
      request('/api/agent/propose', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          apiVersion: 1,
          requestId,
          action: 'mindme_propose_changes',
          params: {
            mapId,
            summary: '分支范围跨图隔离测试',
            ops: [{ type: 'text', nodeId, text }],
          },
        }),
      })
    expect((await write(maps.mapA, 'req-wscope-cross-a', 'child-a', '范围内改写')).status).toBe(201)
    const otherMap = await write(maps.mapB, 'req-wscope-cross-b', 'child-b', '范围外改写')
    expect(otherMap.status).toBe(403)
    expect(((await otherMap.json()) as any).code).toBe('WRITE_SCOPE_VIOLATION')
    const readable = await read(credential, {
      apiVersion: 1,
      requestId: 'req-wscope-cross-read',
      action: 'mindme_get_subtree',
      params: { mapId: maps.mapB, nodeId: 'child-b', depth: 0 },
    })
    expect(readable.status).toBe(200)

    const outOfScope = await connect({
      mapIds: [maps.mapA],
      writeScopeMode: 'branch',
      writeScopeBranches: [{ mapId: maps.mapB, nodeId: 'child-b' }],
    })
    expect(outOfScope.status).toBe(400)
  })
})
