import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMindmeServer } from '../../server/app'
import { configFromEnv } from '../../server/config'
import { loadState } from '../../shared/state'
import { createMap, makeNode } from '../../src/domain/model'
import { execute } from '../../src/domain/commands'
import { emptySpace } from '../../src/domain/types'
import { operation, ctx } from '../helpers'

const secret = 'agent-proposal-secret-longer-than-thirty-two-chars'
const cleanup: (() => Promise<unknown>)[] = []

interface ListedProposal {
  id: string
  items: {
    kind: 'add' | 'text'
    nodeId?: string
    parentId?: string
    after: string
  }[]
}

async function listedProposal(
  request: (path: string, init?: RequestInit) => Promise<Response>,
  cookie: string,
  id: string,
) {
  const response = await request('/api/agent/proposals', { headers: { cookie } })
  const body = (await response.json()) as { proposals: ListedProposal[] }
  const proposal = body.proposals.find((candidate) => candidate.id === id)
  if (!proposal) throw new Error('未找到待确认提案')
  return proposal
}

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
  const dir = await mkdtemp(join(tmpdir(), 'mindme-proposal-'))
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
  const app = createMindmeServer(config, { verifyIdentity: async () => 'proposal-subject' })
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
  const connect = async (overrides: Record<string, unknown>) => {
    const auth = await login()
    const response = await post(
      '/api/agent/connections',
      {
        name: 'Pi 提案测试',
        clientType: 'pi',
        scopeMode: 'specific',
        mapIds: [],
        confirmMode: 'direct',
        expiresInDays: null,
        acknowledgeExternal: true,
        ...overrides,
      },
      auth,
    )
    return { status: response.status, body: await response.json(), auth }
  }
  const propose = (credential: string, body: unknown) =>
    request('/api/agent/propose', {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const maps = seedSpace(app)
  return { app, config, request, login, post, connect, propose, maps }
}

function seedSpace(app: ReturnType<typeof createMindmeServer>) {
  const before = emptySpace()
  let space = createMap(before, '提案脑图', ctx(1000))
  const map = Object.values(space.maps)[0]
  const child = makeNode('child-a', map.rootId, '原始文字', 1)
  space.maps[map.id].nodes[child.id] = child
  const synced = app.space.sync(0, [operation(before, space, 'proposal-seed', 1000)], Date.now())
  if (synced.results[0]?.status !== 'accepted') throw new Error('种子数据未写入')
  return { mapId: map.id, rootId: map.rootId, childId: child.id }
}

describe('外部 Agent 确认后写入提案', () => {
  it('没有写入权限的连接不能提交提案', async () => {
    const { maps, connect, propose } = await fixture()
    const created = await connect({ mapIds: [maps.mapId] })
    const response = await propose(created.body.credential, {
      apiVersion: 1,
      requestId: 'req-prop-noperm',
      action: 'mindme_propose_changes',
      params: {
        mapId: maps.mapId,
        summary: '新增分支',
        ops: [{ type: 'add', parentId: maps.rootId, text: '新分支' }],
      },
    })
    expect(response.status).toBe(403)
  })

  it('提案只创建待确认记录，确认后整份应用并保存历史版本', async () => {
    const { app, maps, request, connect, propose, post } = await fixture()
    const created = await connect({ mapIds: [maps.mapId], allowWrite: true })
    expect(created.body.connection.permissions).toContain('write')
    const credential = created.body.credential as string
    const proposed = await propose(credential, {
      apiVersion: 1,
      requestId: 'req-prop-0001',
      action: 'mindme_propose_changes',
      params: {
        mapId: maps.mapId,
        summary: '补充分支并改写文字',
        ops: [
          { type: 'add', parentId: maps.rootId, text: '新增的分支' },
          { type: 'text', nodeId: maps.childId, text: '改写后的文字' },
        ],
      },
    })
    expect(proposed.status).toBe(201)
    const proposal = await proposed.json()
    expect(proposal.status).toBe('pending')
    const stateBefore = loadState(app.database.sql)
    expect(
      Object.values(stateBefore.space.maps[maps.mapId].nodes).some(
        (node) => node.text === '新增的分支',
      ),
    ).toBe(false)

    const listed = (await (
      await request('/api/agent/proposals', { headers: { cookie: created.auth.cookie } })
    ).json()) as {
      proposals: { id: string; items: { kind: string; before?: string; after: string }[] }[]
    }
    expect(listed.proposals).toHaveLength(1)
    expect(listed.proposals[0].items).toHaveLength(2)
    expect(listed.proposals[0].items.find((item) => item.kind === 'text')?.before).toBe('原始文字')

    const response = await post(
      `/api/agent/proposals/${proposal.proposalId}/decision`,
      { decision: 'apply' },
      created.auth,
    )
    expect(response.status).toBe(200)
    const applied = await response.json()
    expect(applied.status).toBe('applied')

    const state = loadState(app.database.sql)
    const map = state.space.maps[maps.mapId]
    expect(Object.values(map.nodes).some((node) => node.text === '新增的分支')).toBe(true)
    expect(map.nodes[maps.childId].text).toBe('改写后的文字')
    expect(map.history.some((version) => version.reason === 'agent')).toBe(true)

    const again = await post(
      `/api/agent/proposals/${proposal.proposalId}/decision`,
      { decision: 'apply' },
      created.auth,
    )
    expect(again.status).toBe(409)
  })

  it('目标文字在提案后发生变化时停止应用且不写入', async () => {
    const { app, maps, connect, propose, post } = await fixture()
    const created = await connect({ mapIds: [maps.mapId], allowWrite: true })
    const credential = created.body.credential as string
    const proposed = await propose(credential, {
      apiVersion: 1,
      requestId: 'req-prop-0002',
      action: 'mindme_propose_changes',
      params: {
        mapId: maps.mapId,
        summary: '改写文字',
        ops: [{ type: 'text', nodeId: maps.childId, text: '提案里的文字' }],
      },
    })
    expect(proposed.status).toBe(201)
    const { proposalId } = await proposed.json()

    const current = loadState(app.database.sql)
    const next = execute(
      current.space,
      maps.mapId,
      { type: 'text', nodeId: maps.childId, text: '另一台设备的文字' },
      ctx(3000),
    ).space
    const synced = app.space.sync(
      current.seq,
      [operation(current.space, next, 'other-device', 3000, 1, current.seq)],
      Date.now(),
    )
    expect(synced.results[0]?.status).toBe('accepted')

    const response = await post(
      `/api/agent/proposals/${proposalId}/decision`,
      { decision: 'apply' },
      created.auth,
    )
    expect(response.status).toBe(409)
    const after = loadState(app.database.sql)
    expect(after.space.maps[maps.mapId].nodes[maps.childId].text).toBe('另一台设备的文字')
  })

  it('拒绝、删除或移动类操作与范围外脑图都会被拒绝', async () => {
    const { maps, connect, propose } = await fixture()
    const created = await connect({ mapIds: [maps.mapId], allowWrite: true })
    const credential = created.body.credential as string
    const deniedOp = await propose(credential, {
      apiVersion: 1,
      requestId: 'req-prop-0003',
      action: 'mindme_propose_changes',
      params: {
        mapId: maps.mapId,
        summary: '删除节点',
        ops: [{ type: 'delete', nodeId: maps.childId }],
      },
    })
    expect(deniedOp.status).toBe(403)
    const unknownMap = await propose(credential, {
      apiVersion: 1,
      requestId: 'req-prop-0004',
      action: 'mindme_propose_changes',
      params: {
        mapId: 'no-such-map',
        summary: '越权',
        ops: [{ type: 'add', parentId: maps.rootId, text: 'x' }],
      },
    })
    expect(unknownMap.status).toBe(404)
  })

  it('同批新增多个同级子节点按提交顺序分配递增 order', async () => {
    const { app, maps, connect, propose, post, request } = await fixture()
    const created = await connect({ mapIds: [maps.mapId], allowWrite: true })
    const names = ['第一', '第二', '第三']
    const proposed = await propose(created.body.credential as string, {
      apiVersion: 1,
      requestId: 'req-prop-order-1',
      action: 'mindme_propose_changes',
      params: {
        mapId: maps.mapId,
        summary: '批量新增子节点',
        ops: names.map((text) => ({ type: 'add', parentId: maps.rootId, text })),
      },
    })
    expect(proposed.status).toBe(201)
    const { proposalId } = (await proposed.json()) as { proposalId: string }
    const proposal = await listedProposal(request, created.auth.cookie, proposalId)
    expect(proposal.items.map((item) => item.after)).toEqual(names)

    const applied = await post(
      `/api/agent/proposals/${proposalId}/decision`,
      { decision: 'apply' },
      created.auth,
    )
    expect(applied.status).toBe(200)
    const map = loadState(app.database.sql).space.maps[maps.mapId]
    const added = Object.values(map.nodes)
      .filter((node) => names.includes(node.text))
      .sort((a, b) => a.order - b.order)
    expect(added.map((node) => [node.text, node.order])).toEqual([
      ['第一', 2],
      ['第二', 3],
      ['第三', 4],
    ])
    expect(added.map((node) => node.id).sort()).toEqual(
      proposal.items.map((item) => item.nodeId!).sort(),
    )
  })

  it('add_tree 一次提交整棵树，一次确认后按层级与数组顺序应用', async () => {
    const { app, maps, connect, propose, post, request } = await fixture()
    const created = await connect({ mapIds: [maps.mapId], allowWrite: true })
    const proposed = await propose(created.body.credential as string, {
      apiVersion: 1,
      requestId: 'req-prop-tree-1',
      action: 'mindme_propose_changes',
      params: {
        mapId: maps.mapId,
        summary: '新增一整章大纲',
        ops: [
          {
            type: 'add_tree',
            parentId: maps.rootId,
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
    })
    expect(proposed.status).toBe(201)
    const { proposalId } = (await proposed.json()) as { proposalId: string }
    const proposal = await listedProposal(request, created.auth.cookie, proposalId)
    expect(proposal.items.map((item) => item.after)).toEqual([
      '第一章',
      '背景',
      '目标',
      '指标',
      '第二章',
    ])
    const nodeId = (text: string) => proposal.items.find((item) => item.after === text)?.nodeId
    expect(nodeId('背景')).toBeTruthy()
    expect(proposal.items.find((item) => item.after === '背景')?.parentId).toBe(nodeId('第一章'))
    expect(proposal.items.find((item) => item.after === '指标')?.parentId).toBe(nodeId('目标'))
    expect(new Set(proposal.items.map((item) => item.nodeId)).size).toBe(5)

    const applied = await post(
      `/api/agent/proposals/${proposalId}/decision`,
      { decision: 'apply' },
      created.auth,
    )
    expect(applied.status).toBe(200)
    const map = loadState(app.database.sql).space.maps[maps.mapId]
    const childTexts = (parentId: string) =>
      Object.values(map.nodes)
        .filter((node) => node.parentId === parentId)
        .sort((a, b) => a.order - b.order)
        .map((node) => node.text)
    expect(childTexts(maps.rootId)).toEqual(['原始文字', '第一章', '第二章'])
    expect(childTexts(nodeId('第一章')!)).toEqual(['背景', '目标'])
    expect(childTexts(nodeId('目标')!)).toEqual(['指标'])
    expect(map.nodes[nodeId('第一章')!]?.parentId).toBe(maps.rootId)
  })

  it('审批页回传展开后的 ops 可改文字并级联取消分支，缺父引用会被拒绝', async () => {
    const { app, maps, connect, propose, post, request } = await fixture()
    const created = await connect({ mapIds: [maps.mapId], allowWrite: true })
    const proposed = await propose(created.body.credential as string, {
      apiVersion: 1,
      requestId: 'req-prop-tree-edit-1',
      action: 'mindme_propose_changes',
      params: {
        mapId: maps.mapId,
        summary: '大纲草稿',
        ops: [
          {
            type: 'add_tree',
            parentId: maps.rootId,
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
    })
    expect(proposed.status).toBe(201)
    const { proposalId } = (await proposed.json()) as { proposalId: string }
    const proposal = await listedProposal(request, created.auth.cookie, proposalId)
    const toOps = (skip: Set<string>, edits: Record<string, string>) =>
      proposal.items.flatMap((item) => {
        if (item.kind !== 'add' || skip.has(item.after)) return []
        return [
          {
            type: 'add' as const,
            nodeId: item.nodeId,
            parentId: item.parentId,
            text: edits[item.after] ?? item.after,
          },
        ]
      })

    const orphan = await post(
      `/api/agent/proposals/${proposalId}/decision`,
      { decision: 'apply', ops: toOps(new Set(['目标']), {}) },
      created.auth,
    )
    expect(orphan.status).toBe(400)
    const stillPending = await listedProposal(request, created.auth.cookie, proposalId)
    expect(stillPending.items).toHaveLength(5)

    const applied = await post(
      `/api/agent/proposals/${proposalId}/decision`,
      {
        decision: 'apply',
        ops: toOps(new Set(['目标', '指标']), { 背景: '背景（已改）', 第一章: '第一章（已改）' }),
      },
      created.auth,
    )
    expect(applied.status).toBe(200)
    const map = loadState(app.database.sql).space.maps[maps.mapId]
    const first = proposal.items.find((item) => item.after === '第一章')!
    expect(map.nodes[first.nodeId!].text).toBe('第一章（已改）')
    expect(map.nodes[first.nodeId!].parentId).toBe(maps.rootId)
    const remains = Object.values(map.nodes).filter((node) =>
      ['第一章（已改）', '背景（已改）', '第二章'].includes(node.text),
    )
    expect(remains).toHaveLength(3)
    expect(Object.values(map.nodes).some((node) => node.text === '目标')).toBe(false)
    expect(Object.values(map.nodes).some((node) => node.text === '指标')).toBe(false)
    expect(
      Object.values(map.nodes)
        .filter((node) => node.parentId === first.nodeId)
        .map((node) => [node.text, node.order]),
    ).toEqual([['背景（已改）', 1]])
  })

  it('审批页回传的展开 ops 可超过 100 项并保持 120 个新节点的顺序', async () => {
    const { app, maps, connect, propose, post, request } = await fixture()
    const created = await connect({ mapIds: [maps.mapId], allowWrite: true })
    const names = Array.from({ length: 120 }, (_, index) => `批量-${index}`)
    const proposed = await propose(created.body.credential as string, {
      apiVersion: 1,
      requestId: 'req-prop-tree-large-1',
      action: 'mindme_propose_changes',
      params: {
        mapId: maps.mapId,
        summary: '新增 120 个子节点',
        ops: [{ type: 'add_tree', parentId: maps.rootId, nodes: names.map((text) => ({ text })) }],
      },
    })
    expect(proposed.status).toBe(201)
    const { proposalId } = (await proposed.json()) as { proposalId: string }
    const proposal = await listedProposal(request, created.auth.cookie, proposalId)
    expect(proposal.items).toHaveLength(120)
    const ops = proposal.items.map((item) => ({
      type: 'add',
      nodeId: item.nodeId,
      parentId: item.parentId,
      text: item.after,
    }))
    const applied = await post(
      `/api/agent/proposals/${proposalId}/decision`,
      { decision: 'apply', ops },
      created.auth,
    )
    expect(applied.status).toBe(200)
    const map = loadState(app.database.sql).space.maps[maps.mapId]
    expect(
      Object.values(map.nodes)
        .filter((node) => node.parentId === maps.rootId && node.text.startsWith('批量-'))
        .sort((a, b) => a.order - b.order)
        .map((node) => [node.text, node.order]),
    ).toEqual(names.map((text, index) => [text, index + 2]))
  })

  it('拒绝空树、未知或前向父引用、重复新节点 id、过深树与超限树', async () => {
    const { maps, connect, propose } = await fixture()
    const created = await connect({ mapIds: [maps.mapId], allowWrite: true })
    const credential = created.body.credential as string
    const submit = (requestId: string, ops: unknown[]) =>
      propose(credential, {
        apiVersion: 1,
        requestId,
        action: 'mindme_propose_changes',
        params: { mapId: maps.mapId, summary: '树校验', ops },
      })

    expect(
      (
        await submit('req-tree-invalid-empty', [
          { type: 'add_tree', parentId: maps.rootId, nodes: [] },
        ])
      ).status,
    ).toBe(400)
    expect(
      (
        await submit('req-tree-invalid-forward', [
          { type: 'add', nodeId: 'new-child-x', parentId: 'new-parent-x', text: '子' },
          { type: 'add', nodeId: 'new-parent-x', parentId: maps.rootId, text: '父' },
        ])
      ).status,
    ).toBe(404)
    expect(
      (
        await submit('req-tree-invalid-duplicate', [
          { type: 'add', nodeId: 'same-new-id', parentId: maps.rootId, text: '甲' },
          { type: 'add', nodeId: 'same-new-id', parentId: maps.rootId, text: '乙' },
        ])
      ).status,
    ).toBe(400)
    expect(
      (
        await submit('req-tree-invalid-many', [
          {
            type: 'add_tree',
            parentId: maps.rootId,
            nodes: Array.from({ length: 501 }, (_, index) => ({ text: `超限-${index}` })),
          },
        ])
      ).status,
    ).toBe(413)
    let deep: { text: string; children?: unknown[] } = { text: '叶' }
    for (let index = 0; index < 32; index++) deep = { text: `层-${index}`, children: [deep] }
    expect(
      (
        await submit('req-tree-invalid-deep', [
          { type: 'add_tree', parentId: maps.rootId, nodes: [deep] },
        ])
      ).status,
    ).toBe(413)
    expect(
      (
        await submit('req-tree-max', [
          {
            type: 'add_tree',
            parentId: maps.rootId,
            nodes: Array.from({ length: 500 }, (_, index) => ({ text: `上限-${index}` })),
          },
        ])
      ).status,
    ).toBe(201)
  })

  it('旧版没有 nodeId 的待确认新增提案仍可审批应用', async () => {
    const { app, maps, connect, propose, post, request } = await fixture()
    const created = await connect({ mapIds: [maps.mapId], allowWrite: true })
    const proposed = await propose(created.body.credential as string, {
      apiVersion: 1,
      requestId: 'req-prop-legacy-1',
      action: 'mindme_propose_changes',
      params: {
        mapId: maps.mapId,
        summary: '旧格式提案',
        ops: [
          { type: 'add', parentId: maps.rootId, text: '旧甲' },
          { type: 'add', parentId: maps.rootId, text: '旧乙' },
        ],
      },
    })
    expect(proposed.status).toBe(201)
    const { proposalId } = (await proposed.json()) as { proposalId: string }
    const row = app.database.sql
      .exec<{ ops: string }>('SELECT ops FROM agent_proposals WHERE id=?', proposalId)
      .toArray()[0]
    const legacy = (JSON.parse(row.ops) as Record<string, unknown>[]).map((op) => {
      const { nodeId: _nodeId, ...rest } = op
      return rest
    })
    app.database.sql.exec(
      'UPDATE agent_proposals SET ops=? WHERE id=?',
      JSON.stringify(legacy),
      proposalId,
    )
    const proposal = await listedProposal(request, created.auth.cookie, proposalId)
    expect(proposal.items.every((item) => item.nodeId === undefined)).toBe(true)
    const ops = proposal.items.map((item) => ({
      type: 'add',
      parentId: item.parentId,
      text: item.after,
    }))
    const applied = await post(
      `/api/agent/proposals/${proposalId}/decision`,
      { decision: 'apply', ops },
      created.auth,
    )
    expect(applied.status).toBe(200)
    const map = loadState(app.database.sql).space.maps[maps.mapId]
    expect(
      Object.values(map.nodes)
        .filter((node) => node.text === '旧甲' || node.text === '旧乙')
        .sort((a, b) => a.order - b.order)
        .map((node) => [node.text, node.order]),
    ).toEqual([
      ['旧甲', 2],
      ['旧乙', 3],
    ])
  })
})
