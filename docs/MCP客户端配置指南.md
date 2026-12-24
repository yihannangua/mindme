# Mindme MCP 客户端配置指南

本指南用于让外部 Agent 通过 Mindme 的 MCP 工具读取或提案修改脑图。Mindme v1.0.9 起支持两种接入方式：

- **Streamable HTTP（推荐）**：Mindme 服务端直接提供 MCP 入口，客户端配置 URL + Bearer 凭据即可，不需要在客户端电脑安装适配器。
- **本机 stdio 适配器（兼容方式）**：在客户端电脑运行 Mindme 自带的 MCP stdio 适配器，再连接 Mindme HTTP API。旧配置可以继续使用。

两种方式使用同一套 Mindme 连接、授权范围、审批、写操作策略、限额与审计。

> 文中 `https://<你的 Mindme 域名>`、`mmr_...`、`<mapId>` 等都是占位符，请换成自己的真实值。不要把连接凭据、恢复码或私钥写进指南、仓库、日志或截图。

## 先理解两种接线

```text
方式 A（Streamable HTTP）
MCP 客户端 ── HTTPS + Authorization: Bearer mmr_… ──▶ Mindme 服务端 /api/agent/mcp

方式 B（stdio 适配器）
MCP 客户端 ── stdio ──▶ 本机 Node 适配器 ── HTTP API ──▶ Mindme 服务端
```

- 两种接入都需要独立 Mindme 连接凭据；连接在哪里创建、授权哪些脑图、允许哪些写入，都由 Mindme 的「外部 Agent」决定，客户端配置不负责赋权。
- 同一个连接凭据可以同时用于 Streamable HTTP 和 stdio 适配器，二者可以并存，不必一次替换所有设备。
- 如有多个项目或多个 Agent，建立各自的连接与 token。客户端侧的 `serverName`、credential 键、环境变量也应使用独立名字，不要覆盖其他项目正在使用的值。

## 1. 在 Mindme 中准备连接

1. 登录 Mindme，在左侧栏底部打开「外部 Agent」。
2. 创建连接，选择客户端类型、有效期、授权范围（指定脑图或全部脑图）。
3. 选择读取确认方式；按需为五类写操作设置「不允许 / 需确认 / 自动」。
4. 需要限制写入范围时，把「写入范围」设为「指定分支」，选择分支根及其后代；以后在 Mindme 移动授权分支会暂停写入，确认新位置后恢复。
5. 如需 Agent 提交创建新脑图提案，单独开启「允许该连接提交创建新脑图提案（需在 Mindme 确认）」。
6. 确认内容可能发送到外部 Agent 或模型服务后创建连接。凭据只显示一次，请立即保存到客户端的安全存储。

仅在验证时使用读取能力，不要为了测试扩大授权。Agent 不应自行创建、修改或撤销连接，也不应修改授权范围、写策略或服务端环境。

## 2. 方式 A：Streamable HTTP（推荐）

适用于 v1.0.9 及以上、支持 Streamable HTTP 的 MCP 客户端。

### 2.1 配置

在客户端的 MCP 配置中添加一个 server：

| 项目       | 值                                         |
| ---------- | ------------------------------------------ |
| 传输       | Streamable HTTP                            |
| URL        | `https://<你的 Mindme 域名>/api/agent/mcp` |
| 认证请求头 | `Authorization: Bearer mmr_...`            |

本机运行时可把 URL 换成 `http://127.0.0.1:3180/api/agent/mcp`。不同客户端的 JSON/YAML 字段不同，请按客户端自己的文档填写；不要直接把别的客户端的配置格式照搬。

- 入口只接受 `POST`。响应为 JSON 的 MCP Streamable HTTP，不提供常驻 SSE 流，也不会返回会话 ID。
- 服务端默认不发送 CORS 响应头。请使用非浏览器 MCP 客户端；如需浏览器客户端，要通过同源反向代理。
- 远端使用时必须让客户端设备能访问 HTTPS 入口；域名、反向代理、防火墙或网络入口由你的部署决定。入口不可达不是 token 问题。
- 连接凭据只放在请求头或客户端凭据存储中；不要放进 URL、查询参数、截图或共享日志。

### 2.2 验证连接

重载客户端或 MCP server 后，确认工具列表中能看到 Mindme 的 8 个业务工具：

`mindme_list_maps`、`mindme_search_nodes`、`mindme_get_subtree`、`mindme_get_map_outline`、`mindme_get_map_batch`、`mindme_get_marker_catalog`、`mindme_propose_changes`、`mindme_propose_new_map`。

建议按以下顺序验证：

1. 调用 `mindme_get_marker_catalog`（应返回 9 类 93 个图标目录值，只证明连通与鉴权）。
2. 经用户明确授权后调用 `mindme_list_maps`，确认只列出该连接被授权的脑图。
3. 经用户明确授权后读取一个已知 `mapId` 的最小子树，确认内容正确、不串图。
4. 不要擅自调用写入工具；不要在没有明确要求时调用 `mindme_get_map_batch`。
5. 如返回等待确认，请让用户在 Mindme 中处理，不要绕过确认或反复重试。

## 3. 方式 B：本机 stdio 适配器（兼容）

不支持 Streamable HTTP 的客户端，或已有 stdio 配置，可继续使用本机适配器。它需要客户端设备上存在 Node.js 和适配器对应的构建/依赖。

在公开仓库目录中构建服务端产物：

```bash
npm ci
npm run build:server
```

确认适配器存在：

```bash
test -f dist-server/agent/mcp-stdio.js
```

在客户端 MCP 配置中启动它，并提供两个环境变量：

```bash
node /ABSOLUTE/PATH/TO/mindme/dist-server/agent/mcp-stdio.js
```

| 环境变量             | 值                                                                                      |
| -------------------- | --------------------------------------------------------------------------------------- |
| `MINDME_AGENT_URL`   | Mindme HTTP API 的 base URL，如 `https://<你的 Mindme 域名>` 或 `http://127.0.0.1:3180` |
| `MINDME_AGENT_TOKEN` | `mmr_...` 连接凭据                                                                      |

注意：

- `MINDME_AGENT_URL` 不是 MCP URL；不要把 `/api/agent/mcp` 填到 stdio 适配器的这个变量里。
- 每个客户端设备都要有自己的 Node、适配器目录和依赖；不要照抄另一台设备的绝对路径。
- 不能只复制 `dist-server/agent/mcp-stdio.js` 而不带 `node_modules`；适配器仍依赖 `@modelcontextprotocol/sdk` 等依赖。
- 凭据优先使用客户端凭据引用或安全存储；如果只能明文写入配置，请限制文件权限为仅当前用户可读写。
- 已有 stdio 配置在服务端升级后可以继续使用，不需要强制迁移到 Streamable HTTP。

## 4. 升级与重载

- 修改客户端 MCP 配置后，按客户端的机制重载或重启 MCP server；必要时重新打开客户端。
- 服务端升级不改变已建连接的凭据；仍使用原来的 `mmr_...` token。
- 工具列表变更后，以运行时枚举结果为准。旧客户端配置或旧版本适配器可能仍列出旧工具数量。
- 旧的 stdio 适配器与新的 Streamable HTTP 可以同时存在；建议新设备和远程场景使用 Streamable HTTP，旧设备保留 stdio。

## 5. 常见问题

| 现象           | 排查方向                                                                       |
| -------------- | ------------------------------------------------------------------------------ |
| 401 未授权     | 检查 `Authorization: Bearer ...` 是否完整、连接是否过期或被撤销                |
| 404 接口不存在 | 服务端可能关闭了 Agent 接口，或使用了不支持该入口的旧版本；联系服务端维护者    |
| 无法连接/超时  | 确认客户端能访问 Mindme 的 HTTPS 地址、反向代理和网络入口                      |
| 只看到部分脑图 | 检查 Mindme「外部 Agent」的授权范围；不要在客户端侧试图扩大授权                |
| 读取等待确认   | 到 Mindme 的「待确认读取」中处理；不要在客户端反复重试绕过                     |
| 工具数量不对   | 重载 MCP server，确认客户端连接的版本与适配器；以运行时工具枚举为准            |
| 写操作被拒绝   | 查看 Mindme 的连接设置：该操作是否允许、确认方式、分支写入范围、限额与连接状态 |
| 分支写入暂停   | 在 Mindme「外部 Agent」卡片确认授权分支新位置并恢复写入，或重新选择写入范围    |

## 6. 可直接发给设备 Agent 的提示词

以下文字可整段复制给负责安装 MCP server 的 Agent；把尖括号中的内容换成你的真实环境信息，**不要在提示词里放真实 token**：

```text
请帮我给当前客户端配置 Mindme 的 MCP server（客户端电脑可以访问 <MINDME_URL>）。

我的 Mindme 连接凭据已保存在 <CREDENTIAL_STORAGE>，格式是 mmr_...；不要把它打印到回复、日志或命令历史中。

如果当前客户端支持 Streamable HTTP，请优先配置：
- URL: <MINDME_URL>/api/agent/mcp
- 请求头: Authorization: Bearer <从上述凭据存储中读取的 mmr_...>
这个入口只接受 POST，响应是 JSON，不需要本地 Node 适配器。

如果客户端不支持 Streamable HTTP，请按 Mindme 的 MCP 客户端配置指南在本机使用 stdio 适配器：
- 适配器: <MINDME_DIR>/dist-server/agent/mcp-stdio.js
- 环境变量 MINDME_AGENT_URL=<MINDME_URL>
- 环境变量 MINDME_AGENT_TOKEN 来自 <CREDENTIAL_STORAGE>
源码构建需要 Node 22.16+：npm ci && npm run build:server。

先只读检查客户端配置格式，不要覆盖其他 MCP server 的配置或凭据。修改前备份实际配置文件和凭据文件。
完成后重载 MCP server，确认工具枚举有 8 个 mindme_* 工具。然后只按我的明确授权运行只读验证：
1) mindme_get_marker_catalog；2) mindme_list_maps；3) 必要时读取已授权脑图的最小子树。
不要调用写入或删除工具；不要在没有明确要求时调用 mindme_get_map_batch。
遇到等待确认，请让我去 Mindme 界面确认，不要绕过。
```

## 相关文档

- [README](../README.md)
- [数据协议](数据协议.md)
- [自托管部署](自托管部署.md)
