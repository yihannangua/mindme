import { useEffect, useState } from 'react'
import { Dialog } from '../components/Dialog'
import { SelectField } from '../components/SelectField'
import {
  AI_WRITE_MODE_LABELS,
  AI_WRITE_OPERATIONS,
  AI_WRITE_OPERATION_LABELS,
  type AiProviderView,
  type AiSettingsView,
  type AiUsageHistoryView,
  type AiWriteMode,
  type AiWritePolicy,
} from '../../shared/ai'
import {
  AiClientError,
  clearAiUsageBeforeToday,
  createAiProvider,
  deleteAiProvider,
  fetchAiProviderModels,
  fetchAiUsageCsv,
  getAiSettings,
  getAiUsageHistory,
  saveAiSettings,
  updateAiProvider,
} from '../ai/client'
import { isAgentSoundEnabled, setAgentSoundEnabled } from '../ai/sound'

interface Props {
  close: () => void
  csrf: string
  notify: (text: string) => void
}

interface FormState {
  id: string
  name: string
  baseUrl: string
  apiKey: string
  defaultModel: string
  setDefault: boolean
}

function errorText(error: unknown): string {
  if (error instanceof AiClientError) return error.message
  return error instanceof Error ? error.message : '操作失败，请稍后重试'
}

function newForm(setDefault: boolean): FormState {
  return { id: '', name: '', baseUrl: '', apiKey: '', defaultModel: '', setDefault }
}

function formFromProvider(provider: AiProviderView): FormState {
  return {
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    apiKey: '',
    defaultModel: provider.defaultModel,
    setDefault: provider.isDefault,
  }
}

/**
 * AI 助手模型设置：多个命名连接、密钥（只写不回显）、模型列表与手填、默认连接。
 * 永不显示完整密钥；留空保存表示保留原密钥。
 */
export function AiSettings({ close, csrf, notify }: Props) {
  const [settings, setSettings] = useState<AiSettingsView | null>(null)
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [form, setForm] = useState<FormState | null>(null)
  const [busy, setBusy] = useState('')
  const [deleteArmed, setDeleteArmed] = useState('')
  const [notice, setNotice] = useState('')
  const [adding, setAdding] = useState(false)
  const [writePolicy, setWritePolicy] = useState<AiWritePolicy | null>(null)
  const [singleNodes, setSingleNodes] = useState('')
  const [dailyNodes, setDailyNodes] = useState('')
  const [writeBusy, setWriteBusy] = useState(false)
  const [dailyCalls, setDailyCalls] = useState('')
  const [maxOutputTokens, setMaxOutputTokens] = useState('')
  const [historyDays, setHistoryDays] = useState('')
  const [usageBusy, setUsageBusy] = useState(false)
  const [usageHistoryOpen, setUsageHistoryOpen] = useState(false)
  const [usageHistory, setUsageHistory] = useState<AiUsageHistoryView | null>(null)
  const [usageHistoryLoading, setUsageHistoryLoading] = useState(false)
  const [usageHistoryError, setUsageHistoryError] = useState('')
  const [usageClearArmed, setUsageClearArmed] = useState(false)
  const [usageClearBusy, setUsageClearBusy] = useState(false)
  const [soundEnabled, setSoundEnabled] = useState(() => isAgentSoundEnabled())

  useEffect(() => {
    void (async () => {
      try {
        const result = await getAiSettings()
        setSettings(result)
        if (!result.configured) return
      } catch (caught) {
        setLoadError(errorText(caught))
      }
    })()
  }, [])

  useEffect(() => {
    if (!settings) return
    setWritePolicy((current) => current ?? settings.writePolicy)
    setSingleNodes((current) => current || String(settings.writeLimits.singleNodes))
    setDailyNodes((current) => current || String(settings.writeLimits.dailyNodes))
    setDailyCalls((current) => current || String(settings.usageLimits.dailyCalls))
    setMaxOutputTokens((current) => current || String(settings.usageLimits.maxOutputTokens))
    setHistoryDays((current) => current || String(settings.usageLimits.historyDays))
  }, [settings])

  const applySettings = (next: AiSettingsView) => setSettings(next)

  const saveWriteSettings = async () => {
    if (!writePolicy) return
    const single = Number(singleNodes)
    const daily = Number(dailyNodes)
    if (
      !Number.isInteger(single) ||
      !Number.isInteger(daily) ||
      single < 1 ||
      daily < 1 ||
      single > 50000 ||
      daily > 50000
    ) {
      setError('写入限额必须是 1–50000 的整数。')
      return
    }
    if (single > daily) {
      setError('单次自动写入节点上限不能大于每日上限。')
      return
    }
    setError('')
    setWriteBusy(true)
    try {
      const result = await saveAiSettings(csrf, {
        writePolicy,
        writeLimits: { singleNodes: single, dailyNodes: daily },
      })
      applySettings(result.settings)
      setWritePolicy(result.settings.writePolicy)
      setSingleNodes(String(result.settings.writeLimits.singleNodes))
      setDailyNodes(String(result.settings.writeLimits.dailyNodes))
      setNotice('已保存写入授权与限额。')
      notify('已保存写入授权与限额')
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setWriteBusy(false)
    }
  }

  const saveUsageSettings = async () => {
    const calls = Number(dailyCalls)
    const output = Number(maxOutputTokens)
    if (
      !Number.isInteger(calls) ||
      !Number.isInteger(output) ||
      calls < 1 ||
      calls > 100000 ||
      output < 1 ||
      output > 1000000
    ) {
      setError('每日调用次数上限需在 1–100000，单次最大输出 token 需在 1–1000000 之间。')
      return
    }
    setError('')
    setUsageBusy(true)
    try {
      const result = await saveAiSettings(csrf, {
        usageLimits: {
          dailyCalls: calls,
          maxOutputTokens: output,
          historyDays: Number(historyDays),
        },
      })
      applySettings(result.settings)
      setDailyCalls(String(result.settings.usageLimits.dailyCalls))
      setMaxOutputTokens(String(result.settings.usageLimits.maxOutputTokens))
      setHistoryDays(String(result.settings.usageLimits.historyDays))
      setNotice('已保存调用限额')
      notify('已保存调用限额')
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setUsageBusy(false)
    }
  }

  const loadUsageHistory = async (offset: number, append = false) => {
    setUsageHistoryLoading(true)
    setUsageHistoryError('')
    try {
      const result = await getAiUsageHistory(50, offset)
      setUsageHistory((current) => {
        if (!append || !current) return result
        const seen = new Set(current.records.map((item) => item.id))
        return {
          ...result,
          records: [...current.records, ...result.records.filter((item) => !seen.has(item.id))],
        }
      })
    } catch (caught) {
      setUsageHistoryError(errorText(caught))
    } finally {
      setUsageHistoryLoading(false)
    }
  }

  const exportUsageHistory = async () => {
    setUsageHistoryError('')
    try {
      const { text, filename } = await fetchAiUsageCsv()
      const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }))
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = filename
      anchor.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 10000)
    } catch (caught) {
      setUsageHistoryError(errorText(caught))
    }
  }

  const confirmClearUsageHistory = async () => {
    setUsageClearBusy(true)
    setUsageHistoryError('')
    try {
      const result = await clearAiUsageBeforeToday(csrf)
      setSettings((current) => (current ? { ...current, usage: result.usage } : current))
      setNotice(
        result.removed ? `已清理 ${result.removed} 条今天以前的用量记录` : '没有今天以前的用量记录',
      )
      setUsageClearArmed(false)
      await loadUsageHistory(0)
    } catch (caught) {
      setUsageHistoryError(errorText(caught))
    } finally {
      setUsageClearBusy(false)
    }
  }

  const startCreate = () => {
    setError('')
    setNotice('')
    setDeleteArmed('')
    setAdding(true)
    setForm(newForm(settings?.defaultProviderId === null))
  }

  const startEdit = (provider: AiProviderView) => {
    setError('')
    setNotice('')
    setDeleteArmed('')
    setAdding(false)
    setForm(formFromProvider(provider))
  }

  const saveForm = async () => {
    if (!form) return
    setError('')
    setBusy('save')
    try {
      if (form.id) {
        const body: Record<string, unknown> = {
          name: form.name,
          baseUrl: form.baseUrl,
          defaultModel: form.defaultModel,
          setDefault: form.setDefault,
        }
        if (form.apiKey.trim()) body.apiKey = form.apiKey
        const result = await updateAiProvider(csrf, form.id, body)
        applySettings(result.settings)
        setForm({ ...formFromProvider(result.provider), setDefault: result.provider.isDefault })
        notify('已保存模型连接')
      } else {
        const result = await createAiProvider(csrf, {
          name: form.name,
          baseUrl: form.baseUrl,
          apiKey: form.apiKey,
          defaultModel: form.defaultModel,
          setDefault: form.setDefault,
        })
        applySettings(result.settings)
        setForm({
          ...formFromProvider(result.provider),
          apiKey: '',
          setDefault: result.provider.isDefault,
        })
        setNotice('已添加模型连接。可继续获取模型列表，完成后关闭此窗口。')
        notify('已添加模型连接')
      }
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy('')
    }
  }

  const fetchModels = async () => {
    if (!form?.id) return
    setError('')
    setBusy('models')
    try {
      const result = await fetchAiProviderModels(csrf, form.id)
      applySettings(result.settings)
      setForm((current) =>
        current && current.id === result.provider.id
          ? { ...current, defaultModel: current.defaultModel || result.provider.defaultModel }
          : current,
      )
      notify(
        result.provider.models.length
          ? `已获取 ${result.provider.models.length} 个模型`
          : '模型列表为空，仍可手动填写模型名',
      )
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy('')
    }
  }

  const setDefault = async (provider: AiProviderView) => {
    setError('')
    setBusy('default')
    try {
      const result = await saveAiSettings(csrf, {
        defaultProviderId: provider.id,
        defaultModel: provider.defaultModel || provider.models[0] || null,
      })
      applySettings(result.settings)
      notify('已设为默认模型连接')
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy('')
    }
  }

  const removeProvider = async (provider: AiProviderView) => {
    if (deleteArmed !== provider.id) {
      setDeleteArmed(provider.id)
      return
    }
    setError('')
    setBusy('delete')
    try {
      const result = await deleteAiProvider(csrf, provider.id)
      applySettings(result.settings)
      if (form?.id === provider.id) setForm(null)
      setDeleteArmed('')
      notify('已删除模型连接')
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy('')
    }
  }

  const editingProvider = form?.id
    ? settings?.providers.find((item) => item.id === form.id)
    : undefined
  const formTitle = form?.id ? (adding ? '模型连接已添加' : '编辑模型连接') : '新增模型连接'

  return (
    <Dialog
      title="AI 助手模型设置"
      description="管理模型连接、写入授权与调用限额"
      close={close}
      size="lg"
      className="ai-settings-dialog"
    >
      {loadError && (
        <p className="error-message" role="alert">
          {loadError}
        </p>
      )}
      {!settings && !loadError && <p className="muted">正在读取模型设置…</p>}
      {settings && !settings.configured && (
        <div className="ai-warning" role="alert">
          <b>AI 助手暂不可用</b>
          <p>{settings.unavailableReason ?? '服务器未配置加密密钥。'}</p>
          <p className="muted small">
            请在服务器私有环境文件中配置 <code>{settings.encryptionKeyHintRequired}</code>
            ，可使用{' '}
            <code>
              node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
            </code>{' '}
            生成并单独保存。修改后需要重新创建应用容器。服务器不会降级为明文保存密钥。
          </p>
        </div>
      )}
      {settings && (
        <>
          {!form && (
            <p className="muted small">
              API 密钥只在服务器端加密保存并用它直连模型服务；这里只显示尾号，不会回显完整密钥。
              留空保存表示保留原密钥。
            </p>
          )}
          {notice && <p className="muted small">{notice}</p>}
          {error && (
            <p className="error-message" role="alert">
              {error}
            </p>
          )}

          {!form && (
            <section className="ai-provider-list" aria-label="已配置的模型连接">
              <h3>模型连接 · {settings.providers.length}</h3>
              {!settings.providers.length && (
                <p className="muted">
                  还没有模型连接。添加一个 OpenAI Chat Completions 兼容连接开始使用。
                </p>
              )}
              {settings.providers.map((provider) => (
                <article
                  className="ai-provider-card"
                  key={provider.id}
                  aria-label={`模型连接 ${provider.name}`}
                >
                  <div className="ai-provider-head">
                    <b>{provider.name}</b>
                    {provider.isDefault && <span className="ai-badge">默认</span>}
                    <span className="muted small">
                      {provider.keyHint ? `密钥 ${provider.keyHint}` : '未保存密钥'}
                    </span>
                  </div>
                  <p className="muted small ai-provider-url">{provider.baseUrl}</p>
                  <p className="small">
                    默认模型：<b>{provider.defaultModel || '未填写'}</b>
                    {provider.models.length > 0 && ` · 已获取 ${provider.models.length} 个模型`}
                  </p>
                  <div className="button-row">
                    <button onClick={() => startEdit(provider)}>编辑</button>
                    <button
                      disabled={busy !== '' || provider.isDefault}
                      onClick={() => void setDefault(provider)}
                    >
                      {provider.isDefault ? '已是默认' : '设为默认'}
                    </button>
                    <button
                      className={deleteArmed === provider.id ? 'danger' : ''}
                      disabled={busy !== ''}
                      onClick={() => void removeProvider(provider)}
                    >
                      {deleteArmed === provider.id ? '确认删除（再次点击）' : '删除'}
                    </button>
                    {deleteArmed === provider.id && (
                      <button onClick={() => setDeleteArmed('')}>取消</button>
                    )}
                  </div>
                </article>
              ))}
              <div className="button-row">
                <button
                  className="ai-add-provider"
                  onClick={startCreate}
                  disabled={!settings.configured}
                >
                  添加模型连接
                </button>
              </div>
            </section>
          )}

          {form && (
            <section className="ai-provider-form" aria-label={formTitle}>
              <h3>{formTitle}</h3>
              <label className="field-label">
                名称
                <input
                  aria-label="模型连接名称"
                  value={form.name}
                  maxLength={60}
                  onChange={(event) => setForm({ ...form, name: event.target.value })}
                  placeholder="例如 DeepSeek 官方"
                />
              </label>
              <label className="field-label">
                接口地址（OpenAI Chat Completions 兼容的基础地址）
                <input
                  aria-label="模型连接接口地址"
                  value={form.baseUrl}
                  maxLength={500}
                  onChange={(event) => setForm({ ...form, baseUrl: event.target.value })}
                  placeholder="https://api.deepseek.com"
                />
              </label>
              <label className="field-label">
                API 密钥{form.id && '（留空保留原密钥）'}
                <input
                  aria-label="模型连接 API 密钥"
                  type="password"
                  autoComplete="off"
                  value={form.apiKey}
                  maxLength={500}
                  onChange={(event) => setForm({ ...form, apiKey: event.target.value })}
                  placeholder={form.id ? '不修改请留空' : '只写不回显'}
                />
              </label>
              <div className="field-label">
                默认模型（可从已获取的列表选择，或直接手填）
                {editingProvider && editingProvider.models.length > 0 && (
                  <SelectField
                    ariaLabel="从已获取的模型列表选择默认模型"
                    value={
                      editingProvider.models.includes(form.defaultModel) ? form.defaultModel : ''
                    }
                    onChange={(next) => setForm({ ...form, defaultModel: next })}
                    searchable
                    options={[
                      { value: '', label: '从已获取的模型中选择…' },
                      ...editingProvider.models.map((model) => ({
                        value: model,
                        label: model,
                      })),
                    ]}
                  />
                )}
                <input
                  aria-label="模型连接默认模型"
                  value={form.defaultModel}
                  maxLength={120}
                  onChange={(event) => setForm({ ...form, defaultModel: event.target.value })}
                  placeholder="例如 deepseek-flash"
                />
              </div>
              <label className="ai-check">
                <input
                  type="checkbox"
                  checked={form.setDefault}
                  onChange={(event) => setForm({ ...form, setDefault: event.target.checked })}
                />
                设为默认模型连接
              </label>
              <div className="button-row">
                <button className="primary" disabled={busy !== ''} onClick={() => void saveForm()}>
                  {busy === 'save' ? '保存中…' : '保存模型连接'}
                </button>
                {form.id && (
                  <button disabled={busy !== ''} onClick={() => void fetchModels()}>
                    {busy === 'models' ? '获取中…' : '获取模型列表'}
                  </button>
                )}
                <button
                  onClick={() => {
                    setAdding(false)
                    setForm(null)
                    setError('')
                  }}
                >
                  取消
                </button>
              </div>
              {form.id && editingProvider && editingProvider.modelsFetchedAt && (
                <p className="muted small">
                  模型列表获取时间：{new Date(editingProvider.modelsFetchedAt).toLocaleString()}
                </p>
              )}
            </section>
          )}

          {!form && settings && writePolicy && (
            <section className="ai-write-settings" aria-label="AI 助手写入授权与限额">
              <h3>写入授权与限额</h3>
              <p className="muted small">
                AI 助手的写入策略与MCP 连接完全独立。默认五类都「需确认」。
                「不允许」由服务端强制拒绝；「自动应用」会在范围、冲突与限额检查通过后直接修改脑图。
              </p>
              <div className="ai-write-policy-list">
                {AI_WRITE_OPERATIONS.map((operation) => (
                  <div key={operation} className="ai-write-policy-item">
                    <span className="ai-write-policy-label">
                      {AI_WRITE_OPERATION_LABELS[operation]}
                    </span>
                    <div
                      className="ai-write-policy-seg"
                      role="group"
                      aria-label={`写入策略：${AI_WRITE_OPERATION_LABELS[operation]}`}
                    >
                      {(Object.keys(AI_WRITE_MODE_LABELS) as AiWriteMode[]).map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          className={writePolicy[operation] === mode ? 'active' : ''}
                          aria-pressed={writePolicy[operation] === mode}
                          onClick={() =>
                            setWritePolicy({
                              ...writePolicy,
                              [operation]: mode,
                            })
                          }
                        >
                          {AI_WRITE_MODE_LABELS[mode]}
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
              {AI_WRITE_OPERATIONS.some((operation) => writePolicy[operation] === 'auto') && (
                <div className="ai-warning" role="note">
                  <b>自动应用风险提示：</b>
                  选择「自动应用」后，模型提出且通过范围、冲突与限额检查的修改会直接写入脑图，不会逐次确认。
                  应用前会保存历史快照，可在脑图历史中恢复。
                </div>
              )}
              <div className="ai-write-limits">
                <label className="field-label">
                  单次自动写入节点上限
                  <input
                    aria-label="单次自动写入节点上限"
                    type="number"
                    min={1}
                    max={50000}
                    value={singleNodes}
                    onChange={(event) => setSingleNodes(event.target.value)}
                  />
                </label>
                <label className="field-label">
                  每日自动写入节点上限
                  <input
                    aria-label="每日自动写入节点上限"
                    type="number"
                    min={1}
                    max={50000}
                    value={dailyNodes}
                    onChange={(event) => setDailyNodes(event.target.value)}
                  />
                </label>
              </div>
              <p className="muted small">
                限额只统计自动档成功应用的受影响节点数；confirm 用户确认后应用不占自动限额。今日已用{' '}
                {settings.writeUsage.usedNodes} / {settings.writeLimits.dailyNodes}（
                {settings.writeUsage.day}）。
              </p>
              <div className="button-row">
                <button
                  type="button"
                  className="primary"
                  disabled={writeBusy || busy !== ''}
                  onClick={() => void saveWriteSettings()}
                >
                  {writeBusy ? '保存中…' : '保存写入设置'}
                </button>
              </div>
            </section>
          )}
          {!form && settings && (
            <section className="ai-usage-settings" aria-label="AI 助手调用限额与用量">
              <h3>调用限额与用量</h3>
              <p className="muted small">
                每次向上游发出的调用（含失败或取消）都会计入每日调用次数。输入/输出 token
                使用供应商返回的 usage；未返回时显示「未知」，绝不记 0。
              </p>
              <div className="ai-write-limits">
                <label className="field-label">
                  每日调用次数上限
                  <input
                    aria-label="每日调用次数上限"
                    type="number"
                    min={1}
                    max={100000}
                    value={dailyCalls}
                    onChange={(event) => setDailyCalls(event.target.value)}
                  />
                </label>
                <label className="field-label">
                  单次最大输出 token 上限
                  <input
                    aria-label="单次最大输出 token 上限"
                    type="number"
                    min={1}
                    max={1000000}
                    value={maxOutputTokens}
                    onChange={(event) => setMaxOutputTokens(event.target.value)}
                  />
                </label>
                <div className="field-label">
                  用量历史保留
                  <SelectField
                    ariaLabel="用量历史保留天数"
                    value={historyDays}
                    onChange={setHistoryDays}
                    options={[
                      { value: '30', label: '30 天' },
                      { value: '90', label: '90 天' },
                      { value: '180', label: '180 天' },
                      { value: '365', label: '365 天' },
                      { value: '0', label: '永久保留' },
                    ]}
                  />
                </div>
              </div>
              <p className="muted small">
                早于保留期的历史会自动清理；只影响用量历史，不影响今日调用次数与限额。永久保留时不会自动清理。
              </p>
              <p className="muted small" role="status">
                今日已调用 {settings.usage.calls} / {settings.usage.dailyCallLimit} 次 · 输入{' '}
                {settings.usage.inputTokens === null ? '未知' : settings.usage.inputTokens} · 输出{' '}
                {settings.usage.outputTokens === null ? '未知' : settings.usage.outputTokens}
                {settings.usage.unknownCalls > 0 && ` · ${settings.usage.unknownCalls} 次用量未知`}
                （{settings.usage.day}）。单次最大输出仍受当前模型能力上限约束。
              </p>
              {settings.usage.recent.length > 0 && (
                <ul className="ai-usage-recent" aria-label="最近 5 条调用用量">
                  {settings.usage.recent.slice(0, 5).map((item, index) => (
                    <li key={`${item.at}-${index}`}>
                      {new Date(item.at).toLocaleString()} · {item.model} ·{' '}
                      {item.ok ? '成功' : '失败'} · 输入{' '}
                      {item.known ? (item.inputTokens ?? '未知') : '未知'} · 输出{' '}
                      {item.known ? (item.outputTokens ?? '未知') : '未知'} · {item.durationMs} ms
                    </li>
                  ))}
                </ul>
              )}
              <div className="button-row">
                <button
                  type="button"
                  className="primary"
                  disabled={usageBusy || busy !== ''}
                  onClick={() => void saveUsageSettings()}
                >
                  {usageBusy ? '保存中…' : '保存调用限额'}
                </button>
              </div>
              <div className="ai-usage-history">
                <div className="button-row">
                  <button
                    type="button"
                    aria-expanded={usageHistoryOpen}
                    onClick={() => {
                      if (usageHistoryOpen) {
                        setUsageHistoryOpen(false)
                        setUsageClearArmed(false)
                        return
                      }
                      setUsageHistoryOpen(true)
                      void loadUsageHistory(0)
                    }}
                  >
                    {usageHistoryOpen ? '收起完整用量历史' : '查看完整用量历史'}
                  </button>
                  {usageHistoryOpen && (
                    <button type="button" onClick={() => void exportUsageHistory()}>
                      导出全部用量（CSV）
                    </button>
                  )}
                </div>
                {usageHistoryOpen && (
                  <div className="ai-usage-history-panel">
                    {usageHistoryError && (
                      <p className="error-message" role="alert">
                        {usageHistoryError}
                      </p>
                    )}
                    {usageHistoryLoading && !usageHistory && (
                      <p className="muted small">正在读取用量历史…</p>
                    )}
                    {usageHistory && (
                      <>
                        <p className="muted small">
                          共 {usageHistory.total} 条记录，已显示 {usageHistory.records.length} 条。
                        </p>
                        {usageHistory.records.length === 0 ? (
                          <p className="muted small">暂无调用记录。</p>
                        ) : (
                          <ul className="ai-usage-history-list" aria-label="完整调用用量">
                            {usageHistory.records.map((item) => (
                              <li key={item.id}>
                                {new Date(item.at).toLocaleString()} ·{' '}
                                {item.kind === 'turn' ? '对话' : item.kind} · {item.model} ·{' '}
                                {item.ok ? '成功' : '失败'} · 输入{' '}
                                {item.known ? (item.inputTokens ?? '未知') : '未知'} · 输出{' '}
                                {item.known ? (item.outputTokens ?? '未知') : '未知'} ·{' '}
                                {item.durationMs} ms
                              </li>
                            ))}
                          </ul>
                        )}
                        {usageHistory.records.length < usageHistory.total && (
                          <button
                            type="button"
                            disabled={usageHistoryLoading}
                            onClick={() => void loadUsageHistory(usageHistory.records.length, true)}
                          >
                            {usageHistoryLoading ? '加载中…' : '加载更多用量历史'}
                          </button>
                        )}
                        {usageHistory.total > 0 &&
                          (!usageClearArmed ? (
                            <button
                              type="button"
                              className="danger"
                              disabled={usageHistoryLoading || usageClearBusy}
                              onClick={() => setUsageClearArmed(true)}
                            >
                              清理今天以前的用量记录
                            </button>
                          ) : (
                            <div
                              className="ai-usage-clear-confirm"
                              role="group"
                              aria-label="确认清理用量历史"
                            >
                              <p className="muted small">
                                将删除今天以前的全部用量记录；今天的调用次数与限额计数不受影响。
                              </p>
                              <div className="button-row">
                                <button
                                  type="button"
                                  className="danger"
                                  disabled={usageClearBusy}
                                  onClick={() => void confirmClearUsageHistory()}
                                >
                                  {usageClearBusy ? '清理中…' : '确认清理'}
                                </button>
                                <button
                                  type="button"
                                  disabled={usageClearBusy}
                                  onClick={() => setUsageClearArmed(false)}
                                >
                                  取消
                                </button>
                              </div>
                            </div>
                          ))}
                      </>
                    )}
                  </div>
                )}
              </div>
            </section>
          )}
          {!form && (
            <section className="ai-experience-settings" aria-label="AI 助手对话体验">
              <h3>对话体验</h3>
              <label className="ai-check">
                <input
                  type="checkbox"
                  checked={soundEnabled}
                  onChange={(event) => {
                    setSoundEnabled(event.target.checked)
                    setAgentSoundEnabled(event.target.checked)
                  }}
                />
                回答完成后播放提示音
              </label>
              <p className="muted small">
                只影响这台设备；关闭后，AI 助手回答完成、被停止或出错时都不会播放提示音。
              </p>
            </section>
          )}
        </>
      )}
    </Dialog>
  )
}
