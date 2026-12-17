import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMindmeServer } from '../../server/app'
import { configFromEnv } from '../../server/config'
import { loadState } from '../../shared/state'
import { createMap, makeNode } from '../../src/domain/model'
import { emptySpace, type Space } from '../../src/domain/types'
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
})
