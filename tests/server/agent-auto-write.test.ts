import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMindmeServer } from '../../server/app'
import { configFromEnv } from '../../server/config'
import { AgentStore, agentWriteDay, type AgentWritePolicy } from '../../server/agent/store'
import { ServerDatabase } from '../../server/database'
import { loadState } from '../../shared/state'
import { createMap, makeNode } from '../../src/domain/model'
import { execute } from '../../src/domain/commands'
import { emptySpace } from '../../src/domain/types'
import { operation, ctx } from '../helpers'

const secret = 'agent-auto-write-secret-longer-than-thirty-two-chars'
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

const policy = (overrides: Partial<AgentWritePolicy> = {}): AgentWritePolicy => ({
  text: 'off',
  add: 'off',
  delete: 'off',
  move: 'off',
  marker: 'off',
  ...overrides,
})

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'mindme-auto-write-'))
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
  const app = createMindmeServer(config, { verifyIdentity: async () => 'auto-write-subject' })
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
  const connect = async (overrides: Record<string, unknown> = {}) => {
    const auth = await login()
    const response = await post(
      '/api/agent/connections',
      {
        name: '自动写入测试连接',
        clientType: 'pi',
        scopeMode: 'specific',
        mapIds: [maps.mapId],
        confirmMode: 'direct',
        expiresInDays: null,
        acknowledgeExternal: true,
        ...overrides,
      },
      auth,
    )
    return { status: response.status, body: (await response.json()) as any, auth }
  }
  const propose = (credential: string, requestId: string, ops: unknown[]) =>
    request('/api/agent/propose', {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        apiVersion: 1,
        requestId,
        action: 'mindme_propose_changes',
        params: { mapId: maps.mapId, summary: '自动写入测试', ops },
      }),
    })
  const changeOtherDevice = (command: Parameters<typeof execute>[2]) => {
    const state = loadState(app.database.sql)
    const next = execute(state.space, maps.mapId, command, ctx(Date.now() + 1000)).space
    const synced = app.space.sync(
      state.seq,
      [operation(state.space, next, 'other-device', Date.now() + 1000, 1, state.seq)],
      Date.now(),
    )
    expect(synced.results[0]?.status).toBe('accepted')
  }
  const maps = seedSpace(app)
  return { app, config, request, login, post, connect, propose, changeOtherDevice, maps }
}

function seedSpace(app: ReturnType<typeof createMindmeServer>) {
  const before = emptySpace()
  const space = createMap(before, '自动写入测试', ctx(1000))
  const map = Object.values(space.maps)[0]
  space.maps[map.id].nodes['child-a'] = makeNode('child-a', map.rootId, '原始文字', 0)
  space.maps[map.id].nodes['grand-a'] = makeNode('grand-a', 'child-a', '预算细节', 0)
  space.maps[map.id].nodes['child-b'] = makeNode('child-b', map.rootId, '第二个分支', 1)
  space.maps[map.id].nodes['child-c'] = makeNode('child-c', map.rootId, '第三个分支', 2)
  space.maps[map.id].nodes['child-a'].position = { x: 5, y: 6 }
  const synced = app.space.sync(0, [operation(before, space, 'auto-seed', 1000)], Date.now())
  if (synced.results[0]?.status !== 'accepted') throw new Error('种子数据未写入')
  return {
    mapId: map.id,
    rootId: map.rootId,
    childId: 'child-a',
    grandId: 'grand-a',
    secondId: 'child-b',
    thirdId: 'child-c',
  }
}

describe('MCP 连接按操作写入策略', () => {
  it('新连接默认不写；旧 allowWrite 只迁移为文字/新增需确认；设置可随时编辑', async () => {
    const { connect, post, propose, request, maps } = await fixture()
    const plain = await connect()
    expect(plain.body.connection.permissions).toEqual(['read'])
    expect(plain.body.connection.writePolicy).toEqual(policy())
    expect(plain.body.connection.writeLimits).toEqual({ singleNodes: 500, dailyNodes: 1000 })
    expect(plain.body.connection.writeUsage.usedNodes).toBe(0)

    const legacy = await connect({ allowWrite: true })
    expect(legacy.body.connection.permissions).toContain('write')
    expect(legacy.body.connection.writePolicy).toEqual(policy({ text: 'confirm', add: 'confirm' }))

    const custom = await connect({
      writePolicy: policy({ add: 'auto', marker: 'confirm' }),
      writeLimits: { singleNodes: 3, dailyNodes: 9 },
    })
    expect(custom.status).toBe(201)
    expect(custom.body.connection.writePolicy.add).toBe('auto')
    expect(custom.body.connection.writeLimits).toEqual({ singleNodes: 3, dailyNodes: 9 })

    const changed = await post(
      `/api/agent/connections/${custom.body.connection.id}/settings`,
      {
        writePolicy: policy({ text: 'auto', add: 'confirm', delete: 'auto' }),
        writeLimits: { singleNodes: null, dailyNodes: null },
      },
      custom.auth,
    )
    expect(changed.status).toBe(200)
    const changedBody = (await changed.json()) as any
    expect(changedBody.connection.writePolicy).toMatchObject({
      text: 'auto',
      add: 'confirm',
      delete: 'auto',
    })
    expect(changedBody.connection.writeLimits).toEqual({ singleNodes: null, dailyNodes: null })

    const listed = (await (
      await request('/api/agent/connections', { headers: { cookie: custom.auth.cookie } })
    ).json()) as any
    const found = listed.connections.find((item: any) => item.id === custom.body.connection.id)
    expect(found.writePolicy.text).toBe('auto')
    expect(found.writeLimits.dailyNodes).toBeNull()

    const invalid = await post(
      `/api/agent/connections/${custom.body.connection.id}/settings`,
      { writePolicy: { add: 'bogus' } },
      custom.auth,
    )
    expect(invalid.status).toBe(400)
    const invalidLimits = await post(
      `/api/agent/connections/${custom.body.connection.id}/settings`,
      { writeLimits: { singleNodes: 8, dailyNodes: 3 } },
      custom.auth,
    )
    expect(invalidLimits.status).toBe(400)

    // 旧 allowWrite 连接没有增加 delete/move/marker 权限。
    const denied = await propose(legacy.body.credential as string, 'legacy-delete-denied', [
      { type: 'delete', nodeId: maps.childId },
    ])
    expect(denied.status).toBe(403)
  })

  it('全部 auto 时直接应用；重复 requestId 幂等且不同内容复用报冲突；设置修改立即生效', async () => {
    const { app, connect, post, propose, request, maps } = await fixture()
    const created = await connect({ writePolicy: policy({ add: 'auto' }) })
    const credential = created.body.credential as string
    const before = Object.values(loadState(app.database.sql).space.maps[maps.mapId].nodes).length

    const first = await propose(credential, 'req-auto-add-1', [
      { type: 'add', parentId: maps.rootId, text: '自动新增节点' },
    ])
    expect(first.status).toBe(200)
    const applied = (await first.json()) as any
    expect(applied).toMatchObject({ status: 'applied', applied: true, affectedNodes: 1 })
    expect(applied.addedNodeIds).toHaveLength(1)
    expect(applied.revision).toBeGreaterThan(0)
    const after = Object.values(loadState(app.database.sql).space.maps[maps.mapId].nodes).length
    expect(after).toBe(before + 1)
    expect(
      Object.values(loadState(app.database.sql).space.maps[maps.mapId].nodes).some(
        (n) => n.text === '自动新增节点',
      ),
    ).toBe(true)

    const proposals = (await (
      await request('/api/agent/proposals', { headers: { cookie: created.auth.cookie } })
    ).json()) as any
    expect(proposals.proposals).toHaveLength(0)

    const duplicate = await propose(credential, 'req-auto-add-1', [
      { type: 'add', parentId: maps.rootId, text: '自动新增节点' },
    ])
    expect(duplicate.status).toBe(200)
    expect(await duplicate.json()).toEqual(applied)
    expect(Object.values(loadState(app.database.sql).space.maps[maps.mapId].nodes).length).toBe(
      after,
    )

    const reused = await propose(credential, 'req-auto-add-1', [
      { type: 'add', parentId: maps.rootId, text: '不同内容' },
    ])
    expect(reused.status).toBe(409)
    expect(((await reused.json()) as any).code).toBe('REQUEST_ID_REUSED')

    const textDenied = await propose(credential, 'req-auto-text-off', [
      { type: 'text', nodeId: maps.childId, text: '改文字' },
    ])
    expect(textDenied.status).toBe(403)

    const settings = await post(
      `/api/agent/connections/${created.body.connection.id}/settings`,
      { writePolicy: policy({ add: 'off' }) },
      created.auth,
    )
    expect(settings.status).toBe(200)
    const afterOff = await propose(credential, 'req-auto-add-off', [
      { type: 'add', parentId: maps.rootId, text: '被拒绝' },
    ])
    expect(afterOff.status).toBe(403)
    const usage = (await (
      await request('/api/agent/connections', { headers: { cookie: created.auth.cookie } })
    ).json()) as any
    expect(usage.connections[0].writeUsage.usedNodes).toBe(1)
  })

  it('混合 auto 与 confirm 的整份走待确认；降低权限后旧提案不可应用', async () => {
    const { app, connect, post, propose, maps } = await fixture()
    const created = await connect({
      writePolicy: policy({ add: 'auto', text: 'confirm' }),
    })
    const credential = created.body.credential as string
    const proposed = await propose(credential, 'req-mixed-1', [
      { type: 'add', parentId: maps.rootId, text: '混合新增' },
      { type: 'text', nodeId: maps.childId, text: '混合改写' },
    ])
    expect(proposed.status).toBe(201)
    const { proposalId } = (await proposed.json()) as { proposalId: string }
    let map = loadState(app.database.sql).space.maps[maps.mapId]
    expect(Object.values(map.nodes).some((node) => node.text === '混合新增')).toBe(false)

    const applied = await post(
      `/api/agent/proposals/${proposalId}/decision`,
      { decision: 'apply' },
      created.auth,
    )
    expect(applied.status).toBe(200)
    map = loadState(app.database.sql).space.maps[maps.mapId]
    expect(Object.values(map.nodes).some((node) => node.text === '混合新增')).toBe(true)
    expect(map.nodes[maps.childId].text).toBe('混合改写')

    const second = await propose(credential, 'req-mixed-2', [
      { type: 'text', nodeId: maps.childId, text: '后来又被改' },
    ])
    expect(second.status).toBe(201)
    const secondId = ((await second.json()) as any).proposalId
    const off = await post(
      `/api/agent/connections/${created.body.connection.id}/settings`,
      { writePolicy: policy({ add: 'auto', text: 'off' }) },
      created.auth,
    )
    expect(off.status).toBe(200)
    const denied = await post(
      `/api/agent/proposals/${secondId}/decision`,
      { decision: 'apply' },
      created.auth,
    )
    expect(denied.status).toBe(403)
    expect(loadState(app.database.sql).space.maps[maps.mapId].nodes[maps.childId].text).toBe(
      '混合改写',
    )
  })

  it('自动删除整棵子树，保留历史快照，不能删中心主题', async () => {
    const { app, connect, propose, maps } = await fixture()
    const created = await connect({ writePolicy: policy({ delete: 'auto' }) })
    const deleted = await propose(created.body.credential as string, 'req-delete-1', [
      { type: 'delete', nodeId: maps.childId },
    ])
    expect(deleted.status).toBe(200)
    const deletedBody = (await deleted.json()) as any
    expect(deletedBody.affectedNodes).toBe(2)
    const deletedRetry = await propose(created.body.credential as string, 'req-delete-1', [
      { type: 'delete', nodeId: maps.childId },
    ])
    expect(deletedRetry.status).toBe(200)
    expect(await deletedRetry.json()).toEqual(deletedBody)
    const map = loadState(app.database.sql).space.maps[maps.mapId]
    expect(map.nodes[maps.childId]).toBeUndefined()
    expect(map.nodes[maps.grandId]).toBeUndefined()
    expect(map.nodes[maps.secondId]).toBeDefined()
    expect(map.history[map.history.length - 1]?.reason).toBe('agent')
    expect(map.deletedAt).toBeNull()

    const rootDelete = await propose(created.body.credential as string, 'req-delete-root', [
      { type: 'delete', nodeId: maps.rootId },
    ])
    expect(rootDelete.status).toBe(400)
    expect(loadState(app.database.sql).space.maps[maps.mapId].nodes[maps.rootId]).toBeDefined()
  })

  it('确认型删除显示子树预览；子树变化后冲突并保留内容', async () => {
    const { app, connect, post, propose, changeOtherDevice, request, maps } = await fixture()
    const created = await connect({ writePolicy: policy({ delete: 'confirm' }) })
    const proposed = await propose(created.body.credential as string, 'req-delete-confirm', [
      { type: 'delete', nodeId: maps.childId },
    ])
    expect(proposed.status).toBe(201)
    const { proposalId } = (await proposed.json()) as any
    const listed = (await (
      await request('/api/agent/proposals', { headers: { cookie: created.auth.cookie } })
    ).json()) as any
    expect(listed.proposals[0].items[0]).toMatchObject({
      kind: 'delete',
      subtreeCount: 2,
    })
    expect(listed.proposals[0].items[0].subtreeSample.map((x: any) => x.text).sort()).toEqual(
      ['预算细节', '原始文字'].sort(),
    )
    changeOtherDevice({ type: 'text', nodeId: maps.grandId, text: '子树被改了' })
    const denied = await post(
      `/api/agent/proposals/${proposalId}/decision`,
      { decision: 'apply' },
      created.auth,
    )
    expect(denied.status).toBe(409)
    expect(loadState(app.database.sql).space.maps[maps.mapId].nodes[maps.grandId].text).toBe(
      '子树被改了',
    )

    const fresh = await fixture()
    const confirm = await fresh.connect({ writePolicy: policy({ delete: 'confirm' }) })
    const again = await fresh.propose(confirm.body.credential as string, 'req-delete-confirm-ok', [
      { type: 'delete', nodeId: fresh.maps.childId },
    ])
    expect(again.status).toBe(201)
    const againId = ((await again.json()) as any).proposalId
    const applied = await fresh.post(
      `/api/agent/proposals/${againId}/decision`,
      { decision: 'apply' },
      confirm.auth,
    )
    expect(applied.status).toBe(200)
    expect(
      loadState(fresh.app.database.sql).space.maps[fresh.maps.mapId].nodes[fresh.maps.childId],
    ).toBeUndefined()
  })

  it('移动节点支持改父节点与同级排序，不使用自由坐标并拒绝移到后代', async () => {
    const { app, connect, propose, maps } = await fixture()
    const created = await connect({ writePolicy: policy({ move: 'auto' }) })
    const credential = created.body.credential as string
    const reorder = await propose(credential, 'req-move-1', [
      { type: 'move', nodeId: maps.childId, parentId: maps.rootId, index: 2 },
    ])
    expect(reorder.status).toBe(200)
    let map = loadState(app.database.sql).space.maps[maps.mapId]
    const ordered = Object.values(map.nodes)
      .filter((node) => node.parentId === maps.rootId)
      .sort((a, b) => a.order - b.order)
      .map((node) => node.id)
    expect(ordered).toEqual([maps.secondId, maps.thirdId, maps.childId])
    expect(map.nodes[maps.childId].position).toBeNull()
    expect(map.nodes[maps.grandId].parentId).toBe(maps.childId)

    const reparent = await propose(credential, 'req-move-2', [
      { type: 'move', nodeId: maps.secondId, parentId: maps.childId, index: 0 },
    ])
    expect(reparent.status).toBe(200)
    map = loadState(app.database.sql).space.maps[maps.mapId]
    expect(map.nodes[maps.secondId].parentId).toBe(maps.childId)
    const firstChild = Object.values(map.nodes)
      .filter((node) => node.parentId === maps.childId)
      .sort((a, b) => a.order - b.order)[0]
    expect(firstChild.id).toBe(maps.secondId)

    const toDescendant = await propose(credential, 'req-move-3', [
      { type: 'move', nodeId: maps.childId, parentId: maps.grandId, index: 0 },
    ])
    expect(toDescendant.status).toBe(400)
    const rootMove = await propose(credential, 'req-move-root', [
      { type: 'move', nodeId: maps.rootId, parentId: maps.rootId, index: 0 },
    ])
    expect(rootMove.status).toBe(400)
  })

  it('移动的确认型提案在同级列表变化后冲突', async () => {
    const { app, connect, post, propose, changeOtherDevice, maps } = await fixture()
    const created = await connect({ writePolicy: policy({ move: 'confirm' }) })
    const proposed = await propose(created.body.credential as string, 'req-move-confirm', [
      { type: 'move', nodeId: maps.childId, parentId: maps.rootId, index: 2 },
    ])
    expect(proposed.status).toBe(201)
    const { proposalId } = (await proposed.json()) as any
    changeOtherDevice({ type: 'reparent', nodeId: maps.thirdId, parentId: maps.childId })
    const denied = await post(
      `/api/agent/proposals/${proposalId}/decision`,
      { decision: 'apply' },
      created.auth,
    )
    expect(denied.status).toBe(409)
    const map = loadState(app.database.sql).space.maps[maps.mapId]
    expect(map.nodes[maps.thirdId].parentId).toBe(maps.childId)
  })

  it('同批先移出子树成员再删除原父节点，按顺序应用且不误报冲突', async () => {
    const { app, connect, post, propose, maps } = await fixture()
    const created = await connect({
      writePolicy: policy({ move: 'confirm', delete: 'confirm' }),
    })
    const proposed = await propose(created.body.credential as string, 'req-move-delete-order', [
      { type: 'move', nodeId: maps.grandId, parentId: maps.secondId, index: 0 },
      { type: 'delete', nodeId: maps.childId },
    ])
    expect(proposed.status).toBe(201)
    const { proposalId } = (await proposed.json()) as { proposalId: string }
    const applied = await post(
      `/api/agent/proposals/${proposalId}/decision`,
      {
        decision: 'apply',
        ops: [
          { type: 'move', nodeId: maps.grandId, parentId: maps.secondId, index: 0 },
          { type: 'delete', nodeId: maps.childId },
        ],
      },
      created.auth,
    )
    expect(applied.status).toBe(200)
    const map = loadState(app.database.sql).space.maps[maps.mapId]
    expect(map.nodes[maps.childId]).toBeUndefined()
    expect(map.nodes[maps.grandId]?.parentId).toBe(maps.secondId)
  })

  it('同批先移出后代再删除原父节点在自动写入路径也按顺序生效', async () => {
    const { app, connect, propose, maps } = await fixture()
    const created = await connect({ writePolicy: policy({ move: 'auto', delete: 'auto' }) })
    const proposed = await propose(created.body.credential as string, 'req-auto-order', [
      { type: 'move', nodeId: maps.grandId, parentId: maps.secondId, index: 0 },
      { type: 'delete', nodeId: maps.childId },
    ])
    expect(proposed.status).toBe(200)
    const map = loadState(app.database.sql).space.maps[maps.mapId]
    expect(map.nodes[maps.childId]).toBeUndefined()
    expect(map.nodes[maps.grandId]?.parentId).toBe(maps.secondId)
  })

  it('同批顺序快照仍能发现外部对后续删除子树的修改', async () => {
    const { app, connect, post, propose, changeOtherDevice, maps } = await fixture()
    const created = await connect({
      writePolicy: policy({ move: 'confirm', delete: 'confirm' }),
    })
    const proposed = await propose(created.body.credential as string, 'req-order-conflict', [
      { type: 'move', nodeId: maps.grandId, parentId: maps.secondId, index: 0 },
      { type: 'delete', nodeId: maps.childId },
    ])
    expect(proposed.status).toBe(201)
    const { proposalId } = (await proposed.json()) as { proposalId: string }
    changeOtherDevice({ type: 'add', nodeId: maps.childId, kind: 'child', text: '外部新增' })
    const denied = await post(
      `/api/agent/proposals/${proposalId}/decision`,
      { decision: 'apply' },
      created.auth,
    )
    expect(denied.status).toBe(409)
    const map = loadState(app.database.sql).space.maps[maps.mapId]
    expect(map.nodes[maps.childId]).toBeDefined()
    expect(map.nodes[maps.grandId].parentId).toBe(maps.childId)
    expect(Object.values(map.nodes).some((node) => node.text === '外部新增')).toBe(true)
  })

  it('审批页取消同批前序移动后，只按剩余删除重新校验并应用', async () => {
    const { app, connect, post, propose, maps } = await fixture()
    const created = await connect({
      writePolicy: policy({ move: 'confirm', delete: 'confirm' }),
    })
    const proposed = await propose(created.body.credential as string, 'req-move-delete-subset', [
      { type: 'move', nodeId: maps.grandId, parentId: maps.secondId, index: 0 },
      { type: 'delete', nodeId: maps.childId },
    ])
    expect(proposed.status).toBe(201)
    const { proposalId } = (await proposed.json()) as { proposalId: string }
    const applied = await post(
      `/api/agent/proposals/${proposalId}/decision`,
      { decision: 'apply', ops: [{ type: 'delete', nodeId: maps.childId }] },
      created.auth,
    )
    expect(applied.status).toBe(200)
    const map = loadState(app.database.sql).space.maps[maps.mapId]
    expect(map.nodes[maps.childId]).toBeUndefined()
    expect(map.nodes[maps.grandId]).toBeUndefined()
  })

  it('同批连续同级移动按更新后的同级列表校验', async () => {
    const { app, connect, post, propose, maps } = await fixture()
    const created = await connect({ writePolicy: policy({ move: 'confirm' }) })
    const proposed = await propose(created.body.credential as string, 'req-two-moves', [
      { type: 'move', nodeId: maps.secondId, parentId: maps.rootId, index: 0 },
      { type: 'move', nodeId: maps.thirdId, parentId: maps.rootId, index: 1 },
    ])
    expect(proposed.status).toBe(201)
    const { proposalId } = (await proposed.json()) as { proposalId: string }
    const applied = await post(
      `/api/agent/proposals/${proposalId}/decision`,
      { decision: 'apply' },
      created.auth,
    )
    expect(applied.status).toBe(200)
    const map = loadState(app.database.sql).space.maps[maps.mapId]
    expect(
      Object.values(map.nodes)
        .filter((node) => node.parentId === maps.rootId)
        .sort((left, right) => left.order - right.order)
        .map((node) => node.id),
    ).toEqual([maps.secondId, maps.thirdId, maps.childId])
  })

  it('修改中心主题文字会同步更新脑图标题', async () => {
    const { app, connect, post, propose, maps } = await fixture()
    const created = await connect({ writePolicy: policy({ text: 'confirm' }) })
    const title = `改名后的脑图-${Date.now()}`
    const proposed = await propose(created.body.credential as string, 'req-root-text', [
      { type: 'text', nodeId: maps.rootId, text: title },
    ])
    expect(proposed.status).toBe(201)
    const { proposalId } = (await proposed.json()) as { proposalId: string }
    const applied = await post(
      `/api/agent/proposals/${proposalId}/decision`,
      { decision: 'apply' },
      created.auth,
    )
    expect(applied.status).toBe(200)
    const map = loadState(app.database.sql).space.maps[maps.mapId]
    expect(map.title).toBe(title)
    expect(map.nodes[maps.rootId].text).toBe(title)
  })

  it('同批删除原父节点后再操作其子节点，在创建提案时即拒绝', async () => {
    const { connect, propose, maps } = await fixture()
    const created = await connect({ writePolicy: policy({ delete: 'confirm', text: 'confirm' }) })
    const denied = await propose(created.body.credential as string, 'req-delete-then-text', [
      { type: 'delete', nodeId: maps.childId },
      { type: 'text', nodeId: maps.grandId, text: '已随父节点删除' },
    ])
    expect(denied.status).toBe(404)
    expect(((await denied.json()) as { code?: string }).code).toBe('NOT_FOUND')
  })

  it('图标支持设置、替换、清除；旧值/非法值被拒绝；确认型冲突', async () => {
    const { app, connect, post, propose, changeOtherDevice, maps } = await fixture()
    const created = await connect({ writePolicy: policy({ marker: 'auto' }) })
    const credential = created.body.credential as string
    const mark = await propose(credential, 'req-marker-1', [
      { type: 'marker', nodeId: maps.childId, category: 'priority', value: '1' },
    ])
    expect(mark.status).toBe(200)
    let node = loadState(app.database.sql).space.maps[maps.mapId].nodes[maps.childId]
    expect(node.markers.priority).toBe('1')
    const replace = await propose(credential, 'req-marker-2', [
      { type: 'marker', nodeId: maps.childId, category: 'priority', value: '2' },
    ])
    expect(replace.status).toBe(200)
    node = loadState(app.database.sql).space.maps[maps.mapId].nodes[maps.childId]
    expect(node.markers.priority).toBe('2')
    const clear = await propose(credential, 'req-marker-3', [
      { type: 'marker', nodeId: maps.childId, category: 'priority', value: null },
    ])
    expect(clear.status).toBe(200)
    node = loadState(app.database.sql).space.maps[maps.mapId].nodes[maps.childId]
    expect(node.markers.priority).toBeUndefined()
    expect(
      (
        await propose(credential, 'req-marker-bad', [
          { type: 'marker', nodeId: maps.childId, category: 'priority', value: '①' },
        ])
      ).status,
    ).toBe(400)
    expect(
      (
        await propose(credential, 'req-marker-bad2', [
          { type: 'marker', nodeId: maps.childId, category: 'nope', value: '1' },
        ])
      ).status,
    ).toBe(400)

    const confirmConn = await connect({ writePolicy: policy({ marker: 'confirm' }) })
    const pending = await propose(confirmConn.body.credential as string, 'req-marker-confirm', [
      { type: 'marker', nodeId: maps.secondId, category: 'flag', value: 'red' },
    ])
    expect(pending.status).toBe(201)
    const { proposalId } = (await pending.json()) as any
    changeOtherDevice({ type: 'marker', nodeId: maps.secondId, category: 'flag', value: 'blue' })
    const conflict = await post(
      `/api/agent/proposals/${proposalId}/decision`,
      { decision: 'apply' },
      confirmConn.auth,
    )
    expect(conflict.status).toBe(409)
    expect(
      loadState(app.database.sql).space.maps[maps.mapId].nodes[maps.secondId].markers.flag,
    ).toBe('blue')
  })

  it('图标目录工具返回 9 类 93 个可见值，确认模式无需审批即可读取目录', async () => {
    const { request, connect } = await fixture()
    const created = await connect({ confirmMode: 'confirm' })
    const response = await request('/api/agent/read', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${created.body.credential as string}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        apiVersion: 1,
        requestId: 'req-marker-catalog-1',
        action: 'mindme_get_marker_catalog',
        params: {},
      }),
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as any
    expect(body.source).toBe('server-catalog')
    expect(body.data.totalValues).toBe(93)
    expect(body.data.categories).toHaveLength(9)
    expect(
      body.data.categories
        .find((c: any) => c.category === 'priority')
        .values.map((v: any) => v.value),
    ).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9'])
    expect(body.data.categories.find((c: any) => c.category === 'symbol').values[0].label).toBe(
      '符号 加号',
    )
  })

  it('自动限额按受影响节点数共享；单次超限拒绝、每日累计超限拒绝、成功才计数', async () => {
    const { app, connect, propose, request, maps } = await fixture()
    const created = await connect({
      writePolicy: policy({ add: 'auto', text: 'auto', marker: 'auto' }),
      writeLimits: { singleNodes: 2, dailyNodes: 3 },
    })
    const credential = created.body.credential as string
    const tooBig = await propose(credential, 'req-limit-1', [
      {
        type: 'add_tree',
        parentId: maps.rootId,
        nodes: [{ text: '一' }, { text: '二' }, { text: '三' }],
      },
    ])
    expect(tooBig.status).toBe(429)
    expect(loadState(app.database.sql).space.maps[maps.mapId].nodes[maps.childId]).toBeDefined()

    expect(
      (
        await propose(credential, 'req-limit-2', [
          { type: 'add', parentId: maps.rootId, text: '计数一' },
        ])
      ).status,
    ).toBe(200)
    expect(
      (
        await propose(credential, 'req-limit-3', [
          { type: 'text', nodeId: maps.childId, text: '计数二' },
        ])
      ).status,
    ).toBe(200)
    expect(
      (
        await propose(credential, 'req-limit-4', [
          { type: 'marker', nodeId: maps.childId, category: 'star', value: 'red' },
        ])
      ).status,
    ).toBe(200)
    const over = await propose(credential, 'req-limit-5', [
      { type: 'text', nodeId: maps.secondId, text: '超限' },
    ])
    expect(over.status).toBe(429)
    expect(((await over.json()) as any).code).toBe('WRITE_LIMIT')
    const listed = (await (
      await request('/api/agent/connections', { headers: { cookie: created.auth.cookie } })
    ).json()) as any
    expect(listed.connections[0].writeUsage.usedNodes).toBe(3)
  })

  it('自定义限额支持无限，能突破旧的 500 节点单次上限', async () => {
    const { app, connect, propose, maps } = await fixture()
    const created = await connect({
      writePolicy: policy({ add: 'auto' }),
      writeLimits: { singleNodes: null, dailyNodes: null },
    })
    const nodes = Array.from({ length: 501 }, (_, index) => ({ text: `无限 ${index}` }))
    const response = await propose(
      created.body.credential as string,
      'request-for-unlimited-nodes',
      [{ type: 'add_tree', parentId: maps.rootId, nodes }],
    )
    expect(response.status).toBe(200)
    expect(((await response.json()) as any).affectedNodes).toBe(501)
    const map = loadState(app.database.sql).space.maps[maps.mapId]
    expect(Object.values(map.nodes).filter((node) => node.text.startsWith('无限 '))).toHaveLength(
      501,
    )
  })

  it('自动额度按 CST 自然日归属，并保留有效数字校验', async () => {
    expect(agentWriteDay(Date.parse('2026-12-19T15:59:59Z'))).toBe('2026-12-19')
    expect(agentWriteDay(Date.parse('2026-12-19T16:00:00Z'))).toBe('2026-12-20')
    const { connect } = await fixture()
    const bad = await connect({ writeLimits: { singleNodes: 0, dailyNodes: 10 } })
    expect(bad.status).toBe(400)
    const badAgain = await connect({ writeLimits: { singleNodes: 4, dailyNodes: 3 } })
    expect(badAgain.status).toBe(400)
  })

  it('旧数据库没有 write_config 列时，升级后按旧 write 语义迁移并保留连接', () => {
    const database = new ServerDatabase(':memory:')
    try {
      database.db.exec(`
        CREATE TABLE agent_connections (
          id TEXT PRIMARY KEY,
          subject TEXT NOT NULL,
          name TEXT NOT NULL,
          client_type TEXT NOT NULL,
          scope_mode TEXT NOT NULL CHECK (scope_mode IN ('specific','all')),
          confirm_mode TEXT NOT NULL CHECK (confirm_mode IN ('direct','confirm')),
          permissions TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER,
          last_used_at INTEGER,
          revoked_at INTEGER,
          auth_gen INTEGER NOT NULL DEFAULT 0,
          token_hash TEXT NOT NULL UNIQUE
        );
        INSERT INTO agent_connections
          (id,subject,name,client_type,scope_mode,confirm_mode,permissions,created_at,token_hash)
          VALUES ('old-conn','s','旧连接','pi','all','direct','["read","write"]',1,'hash');
      `)
      const store = new AgentStore(database, { pepper: 'migration-test-pepper' })
      const connection = store.getConnection('old-conn')
      expect(connection?.permissions).toEqual(['read', 'write'])
      expect(connection?.writePolicy).toEqual(policy({ text: 'confirm', add: 'confirm' }))
      expect(connection?.writeLimits).toEqual({ singleNodes: 500, dailyNodes: 1000 })
      expect(connection?.allowCreateMap).toBe(false)
      expect(connection?.writeScope).toEqual({ mode: 'all', branches: [] })
      expect(
        database.sql
          .exec<{ name: string }>('PRAGMA table_info(agent_connections)')
          .toArray()
          .some((column) => column.name === 'write_scope'),
      ).toBe(true)
    } finally {
      database.close()
    }
  })

  it('旧数据库缺少 affected_nodes 或 conflict_reason 列时自动补列', () => {
    const database = new ServerDatabase(':memory:')
    try {
      database.db.exec(`
        CREATE TABLE agent_access (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          subject TEXT NOT NULL,
          connection_id TEXT NOT NULL,
          action TEXT NOT NULL,
          target TEXT NOT NULL,
          result TEXT NOT NULL,
          at INTEGER NOT NULL
        );
        CREATE TABLE agent_proposals (
          id TEXT PRIMARY KEY,
          connection_id TEXT NOT NULL,
          request_id TEXT NOT NULL,
          map_id TEXT NOT NULL,
          map_title TEXT NOT NULL,
          summary TEXT NOT NULL,
          ops TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          decided_at INTEGER,
          applied_revision INTEGER
        );
      `)
      new AgentStore(database, { pepper: 'migration-test-pepper' })
      const columns = (table: string) =>
        database.sql
          .exec<{ name: string }>(`PRAGMA table_info(${table})`)
          .toArray()
          .map((column) => column.name)
      expect(columns('agent_access')).toContain('affected_nodes')
      expect(columns('agent_proposals')).toContain('conflict_reason')
      expect(columns('agent_proposals')).toContain('kind')
      expect(columns('agent_proposals')).toContain('root_id')
    } finally {
      database.close()
    }
  })

  it('访问摘要记录写入的受影响节点数，修改连接设置也会留痕', async () => {
    const { request, post, connect, propose, maps } = await fixture()
    const auto = await connect({ writePolicy: policy({ add: 'auto' }) })
    const autoCreated = await propose(auto.body.credential, 'req-audit-auto-01', [
      { type: 'add', parentId: maps.rootId, text: '审计一' },
      { type: 'add', parentId: maps.rootId, text: '审计二' },
    ])
    expect(autoCreated.status).toBe(200)
    const confirm = await connect({ writePolicy: policy({ add: 'confirm' }) })
    const pending = await propose(confirm.body.credential, 'req-audit-confirm-01', [
      { type: 'add', parentId: maps.rootId, text: '待确认审计' },
    ])
    expect(pending.status).toBe(201)
    const changed = await post(
      `/api/agent/connections/${auto.body.connection.id}/settings`,
      { confirmMode: 'confirm' },
      auto.auth,
    )
    expect(changed.status).toBe(200)
    const log = (await (
      await request('/api/agent/access-log', { headers: { cookie: auto.auth.cookie } })
    ).json()) as any
    const autoEntry = log.entries.find((entry: any) => entry.action === 'mindme_auto_write')
    expect(autoEntry.affectedNodes).toBe(2)
    const pendingEntry = log.entries.find(
      (entry: any) =>
        entry.connectionId === confirm.body.connection.id &&
        entry.action === 'mindme_propose_changes',
    )
    expect(pendingEntry.affectedNodes).toBe(1)
    const settingEntry = log.entries.find((entry: any) => entry.action === 'connection_settings')
    expect(settingEntry).toMatchObject({
      connectionId: auto.body.connection.id,
      target: '读取确认方式',
      affectedNodes: null,
      result: 'ok',
    })
  })
})

describe('分支级写入范围', () => {
  it('默认整图，可创建指定分支并拒绝非法分支配置', async () => {
    const { connect, maps } = await fixture()
    const plain = await connect()
    expect(plain.body.connection.writeScopeMode).toBe('all')
    expect(plain.body.connection.writeScopeBranches).toEqual([])
    expect(plain.body.connection.writeScopePaused).toBe(false)

    const branch = await connect({
      writeScopeMode: 'branch',
      writeScopeBranches: [{ mapId: maps.mapId, nodeId: maps.childId }],
    })
    expect(branch.status).toBe(201)
    expect(branch.body.connection.writeScopeMode).toBe('branch')
    expect(branch.body.connection.writeScopeBranches).toEqual([
      { mapId: maps.mapId, nodeId: maps.childId },
    ])
    expect(branch.body.connection.writeScopePaused).toBe(false)

    const scoped = { scopeMode: 'specific', mapIds: [maps.mapId] }
    const invalid = [
      { ...scoped, writeScopeMode: 'branch', writeScopeBranches: [] },
      { ...scoped, writeScopeMode: 'branch' },
      {
        ...scoped,
        writeScopeMode: 'all',
        writeScopeBranches: [{ mapId: maps.mapId, nodeId: maps.childId }],
      },
      {
        ...scoped,
        writeScopeMode: 'branch',
        writeScopeBranches: [{ mapId: maps.mapId, nodeId: 'missing-node' }],
      },
      {
        ...scoped,
        writeScopeMode: 'branch',
        writeScopeBranches: [{ mapId: 'missing-map', nodeId: maps.childId }],
      },
      {
        ...scoped,
        writeScopeMode: 'branch',
        writeScopeBranches: [
          { mapId: maps.mapId, nodeId: maps.childId },
          { mapId: maps.mapId, nodeId: maps.childId },
        ],
      },
      {
        ...scoped,
        writeScopeMode: 'branch',
        writeScopeBranches: [{ mapId: maps.mapId, nodeId: maps.childId, extra: 1 }],
      },
      { ...scoped, writeScopeMode: 'weird' },
    ]
    for (const [index, body] of invalid.entries()) {
      const result = await connect(body)
      expect(result.status, `invalid[${index}]`).toBe(400)
    }
  })

  it('指定分支限制五类写入，读取范围不变', async () => {
    const { connect, propose, request, maps } = await fixture()
    const created = await connect({
      writeScopeMode: 'branch',
      writeScopeBranches: [{ mapId: maps.mapId, nodeId: maps.childId }],
      writePolicy: policy({
        text: 'confirm',
        add: 'confirm',
        delete: 'confirm',
        move: 'confirm',
        marker: 'confirm',
      }),
    })
    expect(created.status).toBe(201)
    expect(created.body.connection.writePolicy).toMatchObject({
      text: 'confirm',
      add: 'confirm',
      delete: 'confirm',
      move: 'confirm',
      marker: 'confirm',
    })
    const credential = created.body.credential as string
    const write = (requestId: string, ops: unknown[]) =>
      propose(credential, requestId, ops as any[])

    expect(
      (
        await write('req-scope-add-in', [
          { type: 'add', parentId: maps.childId, text: '分支内新增' },
        ])
      ).status,
    ).toBe(201)
    expect(
      (
        await write('req-scope-add-out', [
          { type: 'add', parentId: maps.rootId, text: '范围外新增' },
        ])
      ).status,
    ).toBe(403)
    expect(
      (
        await write('req-scope-text-in', [
          { type: 'text', nodeId: maps.grandId, text: '分支内改字' },
        ])
      ).status,
    ).toBe(201)
    expect(
      (
        await write('req-scope-text-out', [
          { type: 'text', nodeId: maps.secondId, text: '分支外改字' },
        ])
      ).status,
    ).toBe(403)
    expect(
      (
        await write('req-scope-marker-in', [
          { type: 'marker', nodeId: maps.childId, category: 'priority', value: '1' },
        ])
      ).status,
    ).toBe(201)
    expect(
      (
        await write('req-scope-marker-out', [
          { type: 'marker', nodeId: maps.secondId, category: 'priority', value: '1' },
        ])
      ).status,
    ).toBe(403)
    expect(
      (await write('req-scope-delete-in', [{ type: 'delete', nodeId: maps.grandId }])).status,
    ).toBe(201)
    expect(
      (await write('req-scope-delete-out', [{ type: 'delete', nodeId: maps.secondId }])).status,
    ).toBe(403)
    // 同一父节点内重排分支根不改变成员范围；跨到分支外则拒绝。
    expect(
      (
        await write('req-scope-move-reorder', [
          { type: 'move', nodeId: maps.childId, parentId: maps.rootId, index: 2 },
        ])
      ).status,
    ).toBe(201)
    expect(
      (
        await write('req-scope-move-out', [
          { type: 'move', nodeId: maps.grandId, parentId: maps.rootId, index: 1 },
        ])
      ).status,
    ).toBe(403)
    expect(
      (
        await write('req-scope-move-in', [
          { type: 'move', nodeId: maps.secondId, parentId: maps.childId, index: 0 },
        ])
      ).status,
    ).toBe(403)
    expect(
      (
        await write('req-scope-tree-in', [
          {
            type: 'add_tree',
            parentId: maps.childId,
            nodes: [{ text: '分支内树', children: [{ text: '子节点' }] }],
          },
        ])
      ).status,
    ).toBe(201)
    expect(
      (
        await write('req-scope-tree-out', [
          { type: 'add_tree', parentId: maps.rootId, nodes: [{ text: '分支外树' }] },
        ])
      ).status,
    ).toBe(403)
    const violation = await write('req-scope-code', [
      { type: 'text', nodeId: maps.secondId, text: '再次越界' },
    ])
    expect(violation.status).toBe(403)
    expect(((await violation.json()) as any).code).toBe('WRITE_SCOPE_VIOLATION')

    const readResponse = await request('/api/agent/read', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${credential}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        apiVersion: 1,
        requestId: 'req-scope-read-1',
        action: 'mindme_get_subtree',
        params: { mapId: maps.mapId, nodeId: maps.secondId, depth: 0 },
      }),
    })
    expect(readResponse.status).toBe(200)
    expect(
      ((await readResponse.json()) as any).data.nodes.some(
        (node: any) => node.id === maps.secondId,
      ),
    ).toBe(true)
  })

  it('授权分支根被移动后暂停写入，人工确认后才恢复', async () => {
    const { app, connect, post, propose, request, changeOtherDevice, maps } = await fixture()
    const created = await connect({
      writeScopeMode: 'branch',
      writeScopeBranches: [{ mapId: maps.mapId, nodeId: maps.childId }],
      writePolicy: policy({ text: 'confirm', add: 'confirm' }),
    })
    const credential = created.body.credential as string
    const pending = await propose(credential, 'req-scope-pause-1', [
      { type: 'text', nodeId: maps.childId, text: '移动前提交' },
    ])
    expect(pending.status).toBe(201)
    const pendingId = ((await pending.json()) as any).proposalId as string
    changeOtherDevice({ type: 'reparent', nodeId: maps.childId, parentId: maps.secondId })
    const listed = (await (
      await request('/api/agent/connections', { headers: { cookie: created.auth.cookie } })
    ).json()) as any
    expect(
      listed.connections.find((item: any) => item.id === created.body.connection.id)
        .writeScopePaused,
    ).toBe(true)
    const blocked = await propose(credential, 'req-scope-pause-2', [
      { type: 'text', nodeId: maps.grandId, text: '暂停期间' },
    ])
    expect(blocked.status).toBe(403)
    expect(((await blocked.json()) as any).code).toBe('WRITE_SCOPE_PAUSED')
    const blockedApply = await post(
      `/api/agent/proposals/${pendingId}/decision`,
      { decision: 'apply' },
      created.auth,
    )
    expect(blockedApply.status).toBe(403)
    expect(((await blockedApply.json()) as any).code).toBe('WRITE_SCOPE_PAUSED')
    const pendingList = (await (
      await request('/api/agent/proposals', { headers: { cookie: created.auth.cookie } })
    ).json()) as any
    expect(pendingList.proposals.some((item: any) => item.id === pendingId)).toBe(true)

    const confirmed = await post(
      `/api/agent/connections/${created.body.connection.id}/write-scope/confirm`,
      {},
      created.auth,
    )
    expect(confirmed.status).toBe(200)
    expect(((await confirmed.json()) as any).connection.writeScopePaused).toBe(false)
    const applied = await post(
      `/api/agent/proposals/${pendingId}/decision`,
      { decision: 'apply' },
      created.auth,
    )
    expect(applied.status).toBe(200)
    expect(loadState(app.database.sql).space.maps[maps.mapId].nodes[maps.childId].text).toBe(
      '移动前提交',
    )
    const log = (await (
      await request('/api/agent/access-log', { headers: { cookie: created.auth.cookie } })
    ).json()) as any
    expect(
      log.entries.some(
        (entry: any) =>
          entry.action === 'write_scope_confirm' &&
          entry.connectionId === created.body.connection.id,
      ),
    ).toBe(true)
  })

  it('授权分支节点消失时暂停且不能直接确认，需要重新选择写入范围', async () => {
    const { connect, post, request, changeOtherDevice, maps } = await fixture()
    const created = await connect({
      writeScopeMode: 'branch',
      writeScopeBranches: [{ mapId: maps.mapId, nodeId: maps.childId }],
      writePolicy: policy({ add: 'confirm' }),
    })
    changeOtherDevice({ type: 'delete', nodeId: maps.childId })
    const listed = (await (
      await request('/api/agent/connections', { headers: { cookie: created.auth.cookie } })
    ).json()) as any
    expect(
      listed.connections.find((item: any) => item.id === created.body.connection.id)
        .writeScopePaused,
    ).toBe(true)
    const confirmed = await post(
      `/api/agent/connections/${created.body.connection.id}/write-scope/confirm`,
      {},
      created.auth,
    )
    expect(confirmed.status).toBe(409)
    expect(((await confirmed.json()) as any).code).toBe('WRITE_SCOPE_UNAVAILABLE')
    const reset = await post(
      `/api/agent/connections/${created.body.connection.id}/settings`,
      { writeScopeMode: 'all' },
      created.auth,
    )
    expect(reset.status).toBe(200)
    expect(((await reset.json()) as any).connection.writeScopePaused).toBe(false)
  })

  it('授权分支的上级路径变化也按稳定节点 ID 检测为暂停', async () => {
    const { connect, post, propose, request, changeOtherDevice, maps } = await fixture()
    const created = await connect({
      writeScopeMode: 'branch',
      writeScopeBranches: [{ mapId: maps.mapId, nodeId: maps.grandId }],
      writePolicy: policy({ text: 'confirm' }),
    })
    changeOtherDevice({ type: 'reparent', nodeId: maps.childId, parentId: maps.secondId })
    const listed = (await (
      await request('/api/agent/connections', { headers: { cookie: created.auth.cookie } })
    ).json()) as any
    expect(
      listed.connections.find((item: any) => item.id === created.body.connection.id)
        .writeScopePaused,
    ).toBe(true)
    const blocked = await propose(created.body.credential, 'req-scope-ancestor-paused', [
      { type: 'text', nodeId: maps.grandId, text: '不应写入' },
    ])
    expect(blocked.status).toBe(403)
    expect(((await blocked.json()) as any).code).toBe('WRITE_SCOPE_PAUSED')
    const confirmed = await post(
      `/api/agent/connections/${created.body.connection.id}/write-scope/confirm`,
      {},
      created.auth,
    )
    expect(confirmed.status).toBe(200)
    expect(
      (
        await propose(created.body.credential, 'req-scope-ancestor-resumed', [
          { type: 'text', nodeId: maps.grandId, text: '确认后写入' },
        ])
      ).status,
    ).toBe(201)
  })

  it('收紧为指定分支会把越界待确认提案转为冲突，并保留范围内提案', async () => {
    const { app, connect, post, propose, request, maps } = await fixture()
    const created = await connect({ writePolicy: policy({ text: 'confirm' }) })
    const credential = created.body.credential as string
    const outside = await propose(credential, 'req-scope-conflict-out', [
      { type: 'text', nodeId: maps.secondId, text: '范围外提案' },
    ])
    const inside = await propose(credential, 'req-scope-conflict-in', [
      { type: 'text', nodeId: maps.childId, text: '范围内提案' },
    ])
    expect(outside.status).toBe(201)
    expect(inside.status).toBe(201)
    const outsideId = ((await outside.json()) as any).proposalId as string
    const insideId = ((await inside.json()) as any).proposalId as string
    const tightened = await post(
      `/api/agent/connections/${created.body.connection.id}/settings`,
      {
        writeScopeMode: 'branch',
        writeScopeBranches: [{ mapId: maps.mapId, nodeId: maps.childId }],
      },
      created.auth,
    )
    expect(tightened.status).toBe(200)
    const tightenedBody = (await tightened.json()) as any
    expect(tightenedBody.connection.writeScopeMode).toBe('branch')
    expect(tightenedBody.connection.writeScopeBranches).toEqual([
      { mapId: maps.mapId, nodeId: maps.childId },
    ])
    expect(tightenedBody.connection.writePolicy.text).toBe('confirm')
    const listed = (await (
      await request('/api/agent/proposals', { headers: { cookie: created.auth.cookie } })
    ).json()) as any
    expect(listed.proposals.some((item: any) => item.id === insideId)).toBe(true)
    expect(listed.proposals.some((item: any) => item.id === outsideId)).toBe(false)
    expect(listed.conflicts.find((item: any) => item.id === outsideId).conflictReason).toContain(
      '写入分支',
    )
    const applied = await post(
      `/api/agent/proposals/${insideId}/decision`,
      { decision: 'apply' },
      created.auth,
    )
    expect(applied.status).toBe(200)
    expect(loadState(app.database.sql).space.maps[maps.mapId].nodes[maps.childId].text).toBe(
      '范围内提案',
    )
  })

  it('自动写入也受分支边界约束；合法移动分支锚点后记录新位置不暂停', async () => {
    const { app, connect, post, propose, request, maps } = await fixture()
    const created = await connect({
      writeScopeMode: 'branch',
      writeScopeBranches: [
        { mapId: maps.mapId, nodeId: maps.childId },
        { mapId: maps.mapId, nodeId: maps.secondId },
      ],
      writePolicy: policy({ text: 'auto', move: 'auto' }),
    })
    const credential = created.body.credential as string
    const outside = await propose(credential, 'req-scope-auto-out', [
      { type: 'text', nodeId: maps.thirdId, text: '不应写入' },
    ])
    expect(outside.status).toBe(403)
    expect(((await outside.json()) as any).code).toBe('WRITE_SCOPE_VIOLATION')
    expect(
      (
        await propose(credential, 'req-scope-auto-in', [
          { type: 'text', nodeId: maps.grandId, text: '自动改字' },
        ])
      ).status,
    ).toBe(200)

    const blockedMove = await propose(credential, 'req-scope-auto-move-out', [
      { type: 'move', nodeId: maps.childId, parentId: maps.thirdId, index: 0 },
    ])
    expect(blockedMove.status).toBe(403)
    const moved = await propose(credential, 'req-scope-auto-move-in', [
      { type: 'move', nodeId: maps.childId, parentId: maps.secondId, index: 0 },
    ])
    expect(moved.status).toBe(200)
    expect(loadState(app.database.sql).space.maps[maps.mapId].nodes[maps.childId].parentId).toBe(
      maps.secondId,
    )
    const listed = (await (
      await request('/api/agent/connections', { headers: { cookie: created.auth.cookie } })
    ).json()) as any
    expect(
      listed.connections.find((item: any) => item.id === created.body.connection.id)
        .writeScopePaused,
    ).toBe(false)
    expect(
      (
        await propose(credential, 'req-scope-auto-after-move', [
          { type: 'text', nodeId: maps.childId, text: '移动后仍可写' },
        ])
      ).status,
    ).toBe(200)

    const invalidSelection = await post(
      `/api/agent/connections/${created.body.connection.id}/settings`,
      {
        writeScopeMode: 'branch',
        writeScopeBranches: [{ mapId: maps.mapId, nodeId: 'missing' }],
      },
      created.auth,
    )
    expect(invalidSelection.status).toBe(400)
  })

  it('分支范围的实际写策略保存在 write_scope，旧版可见的 write_config 安全关闭', async () => {
    const { app, connect, post, maps } = await fixture()
    const created = await connect({
      writeScopeMode: 'branch',
      writeScopeBranches: [{ mapId: maps.mapId, nodeId: maps.childId }],
      writePolicy: policy({ text: 'confirm', add: 'auto' }),
    })
    expect(created.body.connection.writePolicy).toMatchObject({ text: 'confirm', add: 'auto' })
    const readRow = () =>
      app.database.sql
        .exec<{ write_config: string; write_scope: string }>(
          'SELECT write_config, write_scope FROM agent_connections WHERE id=?',
          created.body.connection.id,
        )
        .toArray()[0]
    let row = readRow()
    expect(JSON.parse(row.write_config).policy).toEqual(policy())
    expect(JSON.parse(row.write_scope).config.policy).toMatchObject({
      text: 'confirm',
      add: 'auto',
    })
    expect(JSON.parse(row.write_scope).branches[0].nodeId).toBe(maps.childId)

    const switched = await post(
      `/api/agent/connections/${created.body.connection.id}/settings`,
      { writeScopeMode: 'all' },
      created.auth,
    )
    expect(switched.status).toBe(200)
    row = readRow()
    expect(JSON.parse(row.write_config).policy).toMatchObject({ text: 'confirm', add: 'auto' })
    expect(JSON.parse(row.write_scope).mode).toBe('all')
  })
})
