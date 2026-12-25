import { useEffect, useRef, useState } from 'react'
import { Bot, Check, Copy, ExternalLink, Laptop, RefreshCw, Server } from 'lucide-react'
import { appStore, message } from '../app/store'
import { checkServerVersion, compareVersions, repositoryUrl, type ReleaseInfo } from '../app/update'
import { Dialog } from '../components/Dialog'

type GuideTab = 'server' | 'local' | 'agent'

export function buildAgentPrompt(release: ReleaseInfo) {
  return [
    `请将 mindme 部署更新到 ${release.tag}：`,
    `仓库：${repositoryUrl(release.repository)}`,
    `发布页：${release.url}`,
    '请先阅读仓库中的 docs/本地开发.md 或 docs/自托管部署.md，确认当前部署方式；',
    '升级前先备份数据库和私有配置，保留现有数据库、数据卷和会话密钥；',
    `拉取并部署 ${release.tag}，完成构建或容器更新后核验 /api/health、/api/ready、登录与数据完整性。`,
    '不要重置数据库，不要删除数据卷，不要把生产配置或密钥提交到 Git。',
  ].join('\n')
}

export function UpdateGuide({
  latest,
  currentVersion,
  close,
}: {
  latest: ReleaseInfo
  currentVersion: string
  close: () => void
}) {
  const [tab, setTab] = useState<GuideTab>('server')
  const [serverVersion, setServerVersion] = useState<string | null | undefined>(undefined)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const alive = useRef(true)
  const promptRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    setServerVersion(undefined)
    void checkServerVersion().then((version) => {
      if (!cancelled) setServerVersion(version)
    })
    return () => {
      cancelled = true
    }
  }, [latest.version])

  const comparison = serverVersion ? compareVersions(serverVersion, latest.version) : null
  const refreshReady = comparison !== null && comparison >= 0
  const repository = repositoryUrl(latest.repository)
  const localDocs = `${repository}/blob/main/docs/${encodeURIComponent('本地开发.md')}`
  const serverDocs = `${repository}/blob/main/docs/${encodeURIComponent('自托管部署.md')}`
  const agentPrompt = buildAgentPrompt(latest)

  const copyPrompt = async () => {
    setCopyState('idle')
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(agentPrompt)
        setCopyState('copied')
        return
      }
    } catch {
      // 使用下方的文本选择复制兜底。
    }
    const area = promptRef.current
    if (area) {
      area.focus()
      area.select()
      try {
        if (document.execCommand('copy')) {
          setCopyState('copied')
          return
        }
      } catch {
        // 继续显示手动复制提示。
      }
    }
    setCopyState('failed')
  }

  const refreshPage = async () => {
    if (refreshing) return
    setError('')
    setRefreshing(true)
    try {
      await appStore.flushBeforeReload()
      if (!alive.current) return
      window.location.reload()
    } catch (refreshError) {
      if (alive.current) {
        setError(message(refreshError))
        setRefreshing(false)
      }
    }
  }

  return (
    <Dialog
      title={`发现新版本 v${latest.version}`}
      description={`当前页面 v${currentVersion} → GitHub 最新版本 v${latest.version}`}
      close={close}
      className="update-dialog"
      size="md"
    >
      <div className="update-summary">
        <p>
          <strong>当前页面 v{currentVersion}</strong>
          <span aria-hidden="true"> → </span>
          <strong>GitHub 最新版本 v{latest.version}</strong>
        </p>
        {latest.name && latest.name !== latest.tag && <p className="muted small">{latest.name}</p>}
        <a href={latest.url} target="_blank" rel="noopener noreferrer" className="update-link">
          在 GitHub 查看 v{latest.version} Release
          <ExternalLink size={12} aria-hidden="true" />
        </a>
      </div>

      {refreshReady ? (
        <div className="update-ready" role="status">
          <strong>当前服务已部署 v{serverVersion}</strong>
          <p>只需要刷新当前页面即可加载新版本；本地数据和待同步队列会保留。</p>
        </div>
      ) : (
        <>
          <p className="muted update-intro">
            {serverVersion === undefined
              ? '正在确认当前服务版本…'
              : `当前服务尚未确认部署 v${latest.version}。请先按下面的方式更新，再返回本页点击“刷新页面”。`}
          </p>
          <div className="segmented update-tabs" role="tablist" aria-label="部署方式">
            <button
              type="button"
              role="tab"
              id="update-tab-server"
              aria-selected={tab === 'server'}
              aria-controls="update-panel-server"
              className={tab === 'server' ? 'active' : ''}
              onClick={() => setTab('server')}
            >
              <Server size={14} aria-hidden="true" />
              服务器部署
            </button>
            <button
              type="button"
              role="tab"
              id="update-tab-local"
              aria-selected={tab === 'local'}
              aria-controls="update-panel-local"
              className={tab === 'local' ? 'active' : ''}
              onClick={() => setTab('local')}
            >
              <Laptop size={14} aria-hidden="true" />
              本地部署
            </button>
            <button
              type="button"
              role="tab"
              id="update-tab-agent"
              aria-selected={tab === 'agent'}
              aria-controls="update-panel-agent"
              className={tab === 'agent' ? 'active' : ''}
              onClick={() => setTab('agent')}
            >
              <Bot size={14} aria-hidden="true" />
              交给 Agent
            </button>
          </div>

          {tab === 'server' && (
            <section
              className="update-guide"
              role="tabpanel"
              id="update-panel-server"
              aria-labelledby="update-tab-server"
            >
              <h3>服务器部署</h3>
              <ol>
                <li>确认当前版本和部署位置；保留数据库、数据卷、私有环境文件和会话密钥。</li>
                <li>先做一致性数据库备份，并确认备份文件完整可用。</li>
                <li>
                  在服务器获取 <code>{latest.tag}</code>：拉取 GitHub tag，或下载 GitHub Release
                  包。
                </li>
                <li>重新构建并更新应用容器或服务；不要重置数据库，不要删除数据卷。</li>
                <li>
                  检查 <code>/api/health</code> 返回 <code>v{latest.version}</code>、
                  <code>/api/ready</code> 就绪，确认登录和脑图数据正常。
                </li>
              </ol>
              <a
                href={serverDocs}
                target="_blank"
                rel="noopener noreferrer"
                className="update-link"
              >
                查看自托管部署文档
                <ExternalLink size={12} aria-hidden="true" />
              </a>
            </section>
          )}

          {tab === 'local' && (
            <section
              className="update-guide"
              role="tabpanel"
              id="update-panel-local"
              aria-labelledby="update-tab-local"
            >
              <h3>本地部署</h3>
              <ol>
                <li>
                  在项目目录执行 <code>git fetch --tags</code>，并切换到 <code>{latest.tag}</code>。
                </li>
                <li>
                  执行 <code>npm ci</code>、<code>npm run build</code> 和{' '}
                  <code>npm run build:server</code>。
                </li>
                <li>
                  重启本机 Node 服务；<code>npm run dev</code> 仅用于开发调试，不使用生产离线壳。
                </li>
                <li>回到本页面点击“刷新页面”。浏览器里的本地数据会保留。</li>
              </ol>
              <a href={localDocs} target="_blank" rel="noopener noreferrer" className="update-link">
                查看本地开发文档
                <ExternalLink size={12} aria-hidden="true" />
              </a>
            </section>
          )}

          {tab === 'agent' && (
            <section
              className="update-guide"
              role="tabpanel"
              id="update-panel-agent"
              aria-labelledby="update-tab-agent"
            >
              <h3>交给 Agent 部署</h3>
              <p className="muted small">
                如果你使用 Agent 管理部署，可以直接把下面的任务交给它。Mindme
                不会自动执行，也不会复用MCP 连接凭据。
              </p>
              <textarea
                ref={promptRef}
                className="update-agent-prompt"
                aria-label="Agent 部署指令"
                readOnly
                value={agentPrompt}
              />
              <div className="update-copy-row">
                <button type="button" onClick={() => void copyPrompt()}>
                  <Copy size={14} aria-hidden="true" />
                  复制部署指令
                </button>
                <span role="status" aria-live="polite" className="muted small">
                  {copyState === 'copied' ? (
                    <>
                      <Check size={12} aria-hidden="true" /> 已复制部署指令
                    </>
                  ) : copyState === 'failed' ? (
                    '复制失败，请手动选择文本复制'
                  ) : (
                    ''
                  )}
                </span>
              </div>
            </section>
          )}
        </>
      )}

      {error && (
        <p role="alert" className="error-message">
          {error}
        </p>
      )}

      <p className="update-note">
        Mindme 只负责提示和刷新页面，不会自动部署服务器或修改数据库；请先完成部署，再刷新页面。
      </p>
      <div className="dialog-actions update-actions">
        <button type="button" onClick={close} disabled={refreshing}>
          关闭
        </button>
        <button
          type="button"
          className="primary"
          disabled={refreshing}
          onClick={() => void refreshPage()}
        >
          <RefreshCw size={14} aria-hidden="true" />
          {refreshing ? '正在保存…' : refreshReady ? '刷新页面' : '我已部署，刷新页面'}
        </button>
      </div>
    </Dialog>
  )
}
