import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent,
} from 'react'
import {
  Plus,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Undo2,
  Redo2,
  Upload,
  Download,
  Trash2,
  History,
  Keyboard,
  BookOpen,
  Bot,
  Pin,
  X,
  ChevronRight,
  Cloud,
  RefreshCw,
  LogOut,
  Search,
  Copy,
  CornerDownRight,
} from 'lucide-react'
import type { AiConversationView } from '../shared/ai'
import { appStore, context, message } from './app/store'
import type { Command } from './domain/commands'
import { children, createMap, uniqueName } from './domain/model'
import {
  clone,
  MARKERS,
  type MarkerCategory,
  type NodeFont,
  type Space,
  visibleMarkerValues,
} from './domain/types'
import { editorState } from './persistence/editor-state'
import { sidebarState } from './persistence/sidebar-state'
import {
  frequentMarkers,
  markerCategoryLabel,
  markerLabel,
  markerUsageStorage,
} from './persistence/marker-usage'
import {
  addMapGroup as addMapGroupToSpace,
  moveMapToGroup as moveMapToGroupInSpace,
  normalizeMapGroups,
  renameMapGroup as renameMapGroupInSpace,
  setSpaceMapGroups,
} from './domain/map-groups'
import { groupIdForMap, mapGroupStorage } from './persistence/map-groups'
import { restoreSelection, retainSelection, singleSelection } from './editor/selection'
import { Workspace } from './workspace/Workspace'
import { MapGroupList } from './workspace/MapGroupList'
import { MAP_TAB_DRAG_TYPE } from './workspace/drag-types'
import {
  defaultWorkspace,
  loadWorkspace,
  normalizeWorkspace,
  saveWorkspace,
  type WorkspaceState,
} from './persistence/workspace-state'
import {
  BRANCHES_MIME,
  branchText,
  copyBranches,
  exportBackup,
  importBackup,
  importBackupAiConversations,
  type ImportedBackupMap,
  importDrafts,
  type Backup,
} from './importers/backup'
import { parseOutline, type ImportDraft, type ImportResult } from './importers/outline'
import { parseXmindContent } from './importers/xmind'
import { SyncClient, type ConnectionStatus, type SessionInfo } from './sync/client'
import { MarkerIcon } from './components/MarkerIcon'
import { Dialog } from './components/Dialog'
import { ImportDialog } from './workspace/ImportDialog'
import { Help } from './workspace/Help'
import { AgentConnections } from './workspace/AgentConnections'
import { AiPanel, type AiFlushResult } from './workspace/AiPanel'
import { AiSettings } from './workspace/AiSettings'
import { shortcutGroups, shortcutKey, shortcutPlatform } from './workspace/Shortcuts'
import { startAuthentication, startRegistration } from '@simplewebauthn/browser'
import { APP_VERSION } from './version'
import { hasAvailableUpdate, updateMonitor, type UpdateCheckStatus } from './app/update'
import { UpdateGuide } from './workspace/UpdateGuide'

const date = (at: number) =>
  new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(at)
async function authPost<T>(path: string, body: unknown, csrf?: string): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'content-type': 'application/json',
      ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  })
  const result = (await response.json().catch(() => ({}))) as T & { error?: string }
  if (!response.ok) throw new Error(result.error || `认证请求失败（${response.status}）`)
  return result
}
export default function App() {
  const state = useSyncExternalStore(appStore.subscribe, appStore.getSnapshot),
    space = state.snapshot?.space,
    updateState = useSyncExternalStore(updateMonitor.subscribe, updateMonitor.getSnapshot),
    availableUpdate = hasAvailableUpdate(updateState) ? updateState.latest : null
  const initialWorkspace = useRef(loadWorkspace())
  const [activeId, changeActiveId] = useState(() => editorState.activeMap()),
    [selection, setSelection] = useState(() => restoreSelection(editorState.map(activeId))),
    [workspace, setWorkspace] = useState<WorkspaceState>(
      () => initialWorkspace.current ?? defaultWorkspace(activeId),
    )
  const [sidebarVisibility, setSidebarVisibility] = useState(() => sidebarState.load())
  const { left, right } = sidebarVisibility
  const toggleSidebar = useCallback((side: 'left' | 'right') => {
    setSidebarVisibility((current) => ({ ...current, [side]: !current[side] }))
  }, [])
  useLayoutEffect(() => {
    sidebarState.save(sidebarVisibility)
  }, [sidebarVisibility])
  const [markerUsage, setMarkerUsage] = useState(() => markerUsageStorage.load())
  const [groupCollapsed, setGroupCollapsed] = useState<Record<string, boolean>>(() =>
    mapGroupStorage.loadCollapsed(),
  )
  const mapGroups = mapGroupStorage.view(space?.mapGroups, groupCollapsed)
  const [renameGroupId, setRenameGroupId] = useState('')
  const selectedId = selection.activeId
  const setSelectedId = useCallback((id: string | null) => setSelection(singleSelection(id)), [])
  const setActiveId = useCallback((id: string) => {
    setWorkspace((current) => {
      const pane = current.panes[current.activePaneId]
      if (!pane) return current
      if (pane.mapId === id) {
        changeActiveId(id)
        setSelection(pane.selection)
        return current
      }
      const nextSelection = restoreSelection(editorState.map(id))
      const next = {
        ...current,
        panes: {
          ...current.panes,
          [pane.id]: { ...pane, mapId: id, scopeNodeId: null, selection: nextSelection },
        },
      }
      saveWorkspace(next)
      changeActiveId(id)
      setSelection(nextSelection)
      return next
    })
  }, [])
  const [linkSource, setLinkSource] = useState<string | null>(null)
  const [manualUpdateCheck, setManualUpdateCheck] = useState<{
    status: 'idle' | 'checking' | UpdateCheckStatus
    message: string
  }>({ status: 'idle', message: '' })
  const updateChecking = updateState.checking || manualUpdateCheck.status === 'checking'
  const latestVersionLabel = !updateState.featureEnabled
    ? '版本检测已关闭'
    : updateChecking
      ? '检测中…'
      : updateState.latest
        ? `${availableUpdate ? '发现新版本' : '已是最新版本'} v${updateState.latest.version}`
        : manualUpdateCheck.status === 'offline'
          ? '当前离线，无法检测'
          : manualUpdateCheck.status === 'error' || updateState.error
            ? '检测失败'
            : '尚未检测'
  const [dialog, setDialog] = useState(''),
    [toast, setToast] = useState(''),
    [editRequest, setEditRequest] = useState(0),
    [focusRequest, setFocusRequest] = useState(0),
    [fitRequests, setFitRequests] = useState<Record<string, number>>({}),
    [filter, setFilter] = useState('')
  const [aiOpen, setAiOpen] = useState(false),
    [aiSettingsVersion, setAiSettingsVersion] = useState(0),
    [aiSelectionVersion, setAiSelectionVersion] = useState(0),
    [aiConversationsVersion, setAiConversationsVersion] = useState(0)
  const [aiContextAnchors, setAiContextAnchors] = useState<{
    mapId: string
    nodeIds: string[]
  } | null>(null)
  const [syncStatus, setSyncStatus] = useState<ConnectionStatus>('local'),
    [syncDetail, setSyncDetail] = useState(''),
    [sessionChecked, setSessionChecked] = useState(false),
    [session, setSession] = useState<SessionInfo | null>(null)
  const [name, setName] = useState(''),
    [dialogError, setDialogError] = useState(''),
    [recoveryNotice, setRecoveryNotice] = useState(''),
    [setupToken, setSetupToken] = useState(''),
    [recoveryCode, setRecoveryCode] = useState(''),
    [recoveryCodes, setRecoveryCodes] = useState<string[]>([]),
    [deleteId, setDeleteId] = useState(''),
    [purgeConfirmed, setPurgeConfirmed] = useState(false)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null),
    sync = useRef<SyncClient | null>(null),
    draggedTab = useRef<string | null>(null),
    loginContainer = useRef<HTMLDivElement>(null)
  const notify = useCallback((text: string) => {
    setToast(text)
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(''), 5000)
  }, [])
  const guard = useCallback(
    async <T,>(action: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await action()
      } catch (error) {
        notify(message(error))
        return undefined
      }
    },
    [notify],
  )
  const aiFlush = useCallback(async (): Promise<AiFlushResult> => {
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
    const latestSeq = () => appStore.getSnapshot().snapshot?.serverSeq ?? 0
    const hasPending = () =>
      (appStore.getSnapshot().snapshot?.outbox ?? []).some((op) =>
        ['pending', 'retry', 'sending'].includes(op.state),
      )
    const saveDeadline = Date.now() + 10000
    while (appStore.hasUnpersisted && Date.now() < saveDeadline) await sleep(50)
    if (appStore.hasUnpersisted)
      return { ok: false, seq: latestSeq(), reason: '本地保存尚未完成，无法基于最新内容提问。' }
    if (!hasPending()) return { ok: true, seq: latestSeq() }
    if (!session?.authenticated)
      return {
        ok: false,
        seq: latestSeq(),
        reason: '尚未登录或登录已失效，无法把本地改动同步到云端。',
      }
    sync.current?.retry()
    const syncDeadline = Date.now() + 8000
    while (Date.now() < syncDeadline) {
      await sleep(100)
      if (!hasPending()) return { ok: true, seq: latestSeq() }
    }
    if (!hasPending()) return { ok: true, seq: latestSeq() }
    return {
      ok: false,
      seq: latestSeq(),
      reason: '本地改动尚未同步到云端（同步可能失败或仍在进行）。',
    }
  }, [session?.authenticated])
  useEffect(() => {
    void appStore.init()
  }, [])
  useEffect(() => {
    updateMonitor.start()
    return () => updateMonitor.stop()
  }, [])
  const groupMigrationStarted = useRef(false)
  useEffect(() => {
    if (!space || groupMigrationStarted.current) return
    if (mapGroupStorage.legacyMigrated()) {
      groupMigrationStarted.current = true
      return
    }
    if (space.mapGroups?.groups.length) {
      groupMigrationStarted.current = true
      mapGroupStorage.markLegacyMigrated()
      return
    }
    // 云端状态未确认前先等待，避免新设备用旧本机分组覆盖云端已有分组。
    if (!sessionChecked) return
    if (session?.configured && session.authenticated && syncStatus !== 'synced') return
    groupMigrationStarted.current = true
    const legacy = mapGroupStorage.legacyData()
    if (legacy) {
      const normalized = normalizeMapGroups(legacy.mapGroups, { maps: space.maps })
      if (normalized.groups.length) {
        void guard(async () => {
          await appStore.transform(
            (current) => setSpaceMapGroups(current, normalized),
            undefined,
            false,
            true,
          )
          mapGroupStorage.markLegacyMigrated()
        })
        return
      }
    }
    mapGroupStorage.markLegacyMigrated()
  }, [space, sessionChecked, session?.configured, session?.authenticated, syncStatus, guard])
  useEffect(() => {
    if (!state.snapshot) return
    const client = new SyncClient(
      appStore,
      (status, detail) => {
        setSyncStatus(status)
        setSyncDetail(detail ?? '')
      },
      (info) => {
        setSession(info)
        setSessionChecked(true)
      },
      import.meta.env.DEV,
    )
    sync.current = client
    client.start()
    const reconnect = () => {
      if (!navigator.onLine) setSyncStatus('offline')
      // online 只表示网络连接变化，不保证认证接口此时已可达；由客户端继续重试。
      client.retry()
    }
    const leave = () => {
      if (document.visibilityState === 'hidden') void guard(() => appStore.flushHistory(true))
      else reconnect()
    }
    const pagehide = () => void appStore.flushHistory(true).catch(() => undefined)
    const timer = setInterval(() => void guard(() => appStore.flushHistory()), 15000)
    window.addEventListener('online', reconnect)
    window.addEventListener('offline', reconnect)
    document.addEventListener('visibilitychange', leave)
    window.addEventListener('pagehide', pagehide)
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (appStore.hasUnpersisted) event.preventDefault()
    }
    window.addEventListener('beforeunload', beforeUnload)
    return () => {
      client.stop()
      clearInterval(timer)
      window.removeEventListener('online', reconnect)
      window.removeEventListener('offline', reconnect)
      document.removeEventListener('visibilitychange', leave)
      window.removeEventListener('pagehide', pagehide)
      window.removeEventListener('beforeunload', beforeUnload)
    }
  }, [!!state.snapshot, guard])
  const tabs = Object.values(space?.tabs ?? {})
    .filter((tab) => tab.open && space?.maps[tab.mapId]?.deletedAt === null)
    .sort((a, b) => a.order - b.order)
  const map =
    space?.tabs[activeId]?.open && space.maps[activeId]?.deletedAt === null
      ? space.maps[activeId]
      : undefined
  const openAiForSelection = useCallback(() => {
    // 无选区时默认以当前脑图根节点为对话依据（并在画布上选中根节点）。
    if (map && selection.ids.length === 0) setSelection(singleSelection(map.rootId))
    setAiOpen(true)
    setAiSelectionVersion((value) => value + 1)
  }, [map, selection.ids.length])
  const node = selectedId ? map?.nodes[selectedId] : undefined
  const activePane = workspace.panes[workspace.activePaneId]
  useEffect(() => {
    setLinkSource(null)
  }, [activeId])
  useEffect(() => {
    if (linkSource && !map?.nodes[linkSource]) setLinkSource(null)
  }, [map, linkSource])
  useEffect(() => {
    const activePane = workspace.panes[workspace.activePaneId]
    if (
      space &&
      !map &&
      (activePane?.mapId !== '' || (!initialWorkspace.current && activePane?.mapId === ''))
    )
      setActiveId(tabs[0]?.mapId ?? '')
  }, [
    !!space,
    map?.id,
    tabs.map((t) => t.mapId).join(','),
    workspace.activePaneId,
    workspace.panes,
  ])
  useEffect(() => {
    if (!space) return
    const fallback = tabs[0]?.mapId ?? activeId
    const next = normalizeWorkspace(workspace, new Set(Object.keys(space.maps)), fallback)
    if (JSON.stringify(next) !== JSON.stringify(workspace)) setWorkspace(next)
    const activePane = next.panes[next.activePaneId]
    if (activePane && activePane.mapId !== activeId) setActiveId(activePane.mapId)
  }, [
    !!space,
    Object.keys(space?.maps ?? {}).join(','),
    workspace.activePaneId,
    workspace.panes[workspace.activePaneId]?.mapId,
  ])
  const changeWorkspace = useCallback((next: WorkspaceState) => {
    initialWorkspace.current = next
    setWorkspace(next)
    saveWorkspace(next)
    const activePane = next.panes[next.activePaneId]
    if (activePane) {
      changeActiveId(activePane.mapId)
      setSelection(activePane.selection)
    }
  }, [])
  const activatePane = useCallback((paneId: string) => {
    setWorkspace((current) => {
      const pane = current.panes[paneId]
      if (!pane || current.activePaneId === paneId) return current
      const next = { ...current, activePaneId: paneId }
      saveWorkspace(next)
      changeActiveId(pane.mapId)
      setSelection(pane.selection)
      return next
    })
  }, [])
  const paneSelection = useCallback(
    (paneId: string, nextSelection: ReturnType<typeof singleSelection>) => {
      setWorkspace((current) => {
        const pane = current.panes[paneId]
        if (!pane) return current
        const next = {
          ...current,
          panes: { ...current.panes, [paneId]: { ...pane, selection: nextSelection } },
        }
        saveWorkspace(next)
        if (current.activePaneId === paneId) setSelection(nextSelection)
        return next
      })
    },
    [],
  )
  const commandForMap = useCallback(
    async (mapId: string, action: Command, applied?: (selectedId: string | undefined) => void) => {
      try {
        const selected = await appStore.command(mapId, action, applied)
        return selected
      } catch (error) {
        notify(message(error))
        throw error
      }
    },
    [notify],
  )
  useEffect(() => {
    appStore.setActive(activeId)
  }, [activeId])
  useEffect(() => {
    if (map)
      setSelection((old) => retainSelection(old, { has: (id) => Object.hasOwn(map.nodes, id) }))
  }, [map])
  useLayoutEffect(() => {
    if (!space || (!map && tabs.length)) return
    editorState.saveActiveMap(map?.id ?? '')
    if (map)
      editorState.updateMap(map.id, {
        selectedId: node?.id ?? null,
        selectedIds: selection.ids.filter((id) => !!map.nodes[id]),
        anchorId: selection.anchorId && map.nodes[selection.anchorId] ? selection.anchorId : null,
      })
  }, [!!space, map?.id, selection, !!node, tabs.length])
  const command = useCallback(
    async (command: Command) => {
      if (
        selection.ids.length > 1 &&
        !['delete-many', 'fold', 'layout', 'reparent-many', 'marker-many', 'style-many'].includes(
          command.type,
        )
      )
        setSelectedId(selectedId)
      try {
        const selected = await appStore.command(activeId, command, (id) => {
          if (id) {
            setSelectedId(id)
            if (command.type === 'delete' || command.type === 'delete-many')
              setFocusRequest((request) => request + 1)
          }
        })
        return selected
      } catch (error) {
        notify(message(error))
        throw error
      }
    },
    [activeId, notify, selection.ids.length, selectedId, setSelectedId],
  )
  const markerPressed = (category: MarkerCategory, value: string) =>
    selection.ids.length > 0 &&
    selection.ids.every((id) => map?.nodes[id]?.markers[category] === value)
  const applyMarker = (category: MarkerCategory, value: string, returnToCanvas: boolean) => {
    if (!node) return
    const removing = markerPressed(category, value)
    void guard(async () => {
      await command(
        selection.ids.length > 1
          ? { type: 'marker-many', nodeIds: selection.ids, category, value }
          : { type: 'marker', nodeId: node.id, category, value },
      )
      // 每次成功设置计一次，多选不按节点数放大；移除不计数。
      if (!removing) setMarkerUsage(markerUsageStorage.record(category, value))
      if (returnToCanvas) setFocusRequest((request) => request + 1)
    })
  }
  // 适应请求按分区独立递增，切换活动分区不改变其他画布收到的请求。
  const toggleLink = () => {
    if (linkSource) {
      setLinkSource(null)
      notify('已取消连线')
      return
    }
    if (!node) return
    setLinkSource(node.id)
    notify('连线模式：点击目标节点完成连线；按 Esc 取消')
  }
  const finishLink = (targetId: string) => {
    const source = linkSource
    setLinkSource(null)
    if (!source || source === targetId) return
    void guard(async () => {
      await command({ type: 'link-add', fromId: source, toId: targetId })
      notify('已添加连线，点击连线文字可修改')
    })
  }
  const summarize = () => {
    if (!map) return
    let nodeIds: string[]
    if (selection.ids.length > 1) nodeIds = selection.ids
    else if (node) {
      const childIds = children(map, node.id).map((child) => child.id)
      if (!childIds.length) {
        notify('该节点没有子节点可概括')
        return
      }
      if (node.collapsed) {
        notify('请先展开该节点再概括子节点')
        return
      }
      nodeIds = childIds
    } else return
    void guard(async () => {
      await command({ type: 'summary-add', nodeIds })
      setFitRequests((current) => ({
        ...current,
        [workspace.activePaneId]: (current[workspace.activePaneId] ?? 0) + 1,
      }))
      notify('已添加概括，点击概括文字可修改')
    })
  }
  const requestFit = useCallback((paneId: string) => {
    setFitRequests((current) => ({ ...current, [paneId]: (current[paneId] ?? 0) + 1 }))
  }, [])
  const autoLayout = () => {
    if (!map) return
    void guard(async () => {
      await command({ type: 'layout' })
      requestFit(workspace.activePaneId)
      notify('已均衡布局')
    })
  }
  const foldAll = () => {
    if (!map) return
    void guard(async () => {
      await command(
        node ? { type: 'fold', nodeId: node.id, recursive: true } : { type: 'fold-all' },
      )
      requestFit(workspace.activePaneId)
    })
  }
  const drillDown = () => {
    if (!map || !node || !node.parentId || activePane?.scopeNodeId === node.id) return
    setWorkspace((current) => {
      const pane = current.panes[current.activePaneId]
      if (!pane || pane.mapId !== map.id) return current
      const next = {
        ...current,
        panes: {
          ...current.panes,
          [pane.id]: { ...pane, scopeNodeId: node.id, selection: singleSelection(node.id) },
        },
      }
      initialWorkspace.current = next
      saveWorkspace(next)
      setSelection(singleSelection(node.id))
      return next
    })
    requestFit(workspace.activePaneId)
  }
  const run = (command: Command) => {
    void commandSafe(command)
  }
  const commandSafe = async (action: Command) => {
    try {
      return await command(action)
    } catch {
      return undefined
    }
  }
  const tabChange = (id: string, change: Partial<Space['tabs'][string]>) =>
    guard(() =>
      appStore.transform(
        (space) => {
          const next = clone(space)
          next.tabs[id] = {
            ...(next.tabs[id] ?? {
              mapId: id,
              order: Object.keys(next.tabs).length,
              open: false,
              pinned: false,
            }),
            ...change,
          }
          return next
        },
        undefined,
        false,
      ),
    )
  const openMap = async (id: string) => {
    await tabChange(id, { open: true })
    setActiveId(id)
  }
  const closeTab = async (id: string) => {
    await guard(() => appStore.flushHistory(true))
    await tabChange(id, { open: false })
    if (id === activeId) setActiveId(tabs.find((tab) => tab.mapId !== id)?.mapId ?? '')
  }
  const openDialog = (kind: string) => {
    setDialogError('')
    setPurgeConfirmed(false)
    if (kind === 'new') setName('')
    if (kind === 'rename') setName(map?.title ?? '')
    if (kind === 'new-group') setName('')
    if (kind === 'login') setManualUpdateCheck({ status: 'idle', message: '' })
    setDialog(kind)
  }
  const checkForUpdates = async () => {
    setManualUpdateCheck({ status: 'checking', message: '' })
    try {
      const result = await updateMonitor.check(true)
      setManualUpdateCheck({ status: result.status, message: result.error ?? '' })
    } catch (error) {
      setManualUpdateCheck({
        status: 'error',
        message: error instanceof Error ? error.message : '检测失败，请稍后重试',
      })
    }
  }
  const openGroupRename = (id: string) => {
    const group = mapGroups.groups.find((item) => item.id === id)
    if (!group) return
    setRenameGroupId(id)
    setName(group.name)
    setDialogError('')
    setDialog('rename-group')
  }
  const createMapGroup = async () => {
    try {
      await appStore.transform(
        (current) => addMapGroupToSpace(current, name, `group-${crypto.randomUUID()}`),
        undefined,
        false,
        true,
      )
      setDialog('')
    } catch (error) {
      setDialogError(message(error))
    }
  }
  const renameMapGroup = async () => {
    try {
      await appStore.transform(
        (current) => renameMapGroupInSpace(current, renameGroupId, name),
        undefined,
        false,
        true,
      )
      setDialog('')
    } catch (error) {
      setDialogError(message(error))
    }
  }
  const toggleMapGroup = (id: string) => setGroupCollapsed(mapGroupStorage.toggleCollapsed(id))
  const assignMapGroup = (mapId: string, groupId: string | null) => {
    void guard(async () => {
      await appStore.transform(
        (current) => moveMapToGroupInSpace(current, mapId, groupId),
        undefined,
        false,
        true,
      )
      notify(groupId ? '已移动到分组' : '已移到未分组')
    })
  }
  const newMap = async () => {
    try {
      let id = ''
      await appStore.transform(
        (space) => {
          const next = createMap(space, name || uniqueName(space, '未命名脑图'), context())
          id = Object.keys(next.maps).find((id) => !space.maps[id])!
          return next
        },
        undefined,
        false,
      )
      setActiveId(id)
      setDialog('')
    } catch (error) {
      setDialogError(message(error))
    }
  }
  const importResult = useCallback(
    async (result: ImportResult, intoSelection: boolean) => {
      let last = activeId,
        insertedIntoNode = false
      await appStore.transform(
        (space) => {
          const target =
            intoSelection && selectedId && space.maps[activeId]?.nodes[selectedId]
              ? { mapId: activeId, nodeId: selectedId }
              : undefined
          insertedIntoNode = !!target
          const next = importDrafts(space, result, context(), target)
          last =
            Object.keys(next.maps)
              .filter((id) => !space.maps[id])
              .at(-1) ?? activeId
          return next
        },
        intoSelection && selectedId ? activeId : undefined,
        true,
        true,
      )
      // 向已有节点粘贴只增加内容，保留当前选择、缩放和平移。
      if (!insertedIntoNode) {
        setActiveId(last)
        requestFit(workspace.activePaneId)
      }
    },
    [activeId, selectedId, workspace.activePaneId, requestFit],
  )
  const importJson = async (backup: Backup) => {
    let active = activeId
    const importedMaps = new Map<string, ImportedBackupMap>()
    await appStore.transform(
      (space) => {
        const next = importBackup(space, backup, context(), (mapping) =>
          importedMaps.set(mapping.sourceMapId, mapping),
        )
        active =
          Object.values(next.tabs)
            .filter((tab) => tab.open && !space.maps[tab.mapId])
            .sort((a, b) => a.order - b.order)
            .at(-1)?.mapId ?? activeId
        return next
      },
      undefined,
      false,
      true,
    )
    setActiveId(active)
    requestFit(workspace.activePaneId)
    if (backup.aiConversations?.length) {
      const db = appStore.getAiDatabase()
      if (db) {
        try {
          const existing = await db.listAiConversations<AiConversationView>()
          const imported = importBackupAiConversations(
            backup,
            importedMaps,
            context(),
            new Set(existing.map((conversation) => conversation.id)),
          )
          if (imported.length) await db.replaceAiConversations([...existing, ...imported])
          setAiConversationsVersion((value) => value + 1)
        } catch (error) {
          notify(`脑图已恢复，但 AI 对话恢复失败：${message(error)}`)
        }
      }
    }
  }
  const branchClipboard = useRef<{ drafts: ImportDraft[]; text: string } | null>(null)
  const copySelected = () => {
    if (!map || !node) return
    const drafts = copyBranches(map, selection.ids.length > 1 ? selection.ids : [node.id]),
      text = branchText(drafts)
    branchClipboard.current = { drafts, text }
    void guard(async () => {
      await navigator.clipboard.writeText(text)
      notify('已复制分支')
    })
  }
  const pasteSelected = () => {
    setSelectedId(selectedId)
    void guard(async () => {
      const text = await navigator.clipboard.readText()
      const internal = branchClipboard.current
      const result =
        internal?.text === text ? { drafts: internal.drafts, warnings: [] } : parseOutline(text)
      await importResult(result, true)
      notify('已粘贴内容')
    })
  }
  const paste = (event: ClipboardEvent) => {
    event.preventDefault()
    setSelectedId(selectedId)
    const data = event.clipboardData,
      internal = data.getData('application/x-mindme-branch+json'),
      internals = data.getData(BRANCHES_MIME),
      xml = ['application/x-xmind', 'application/x-xmind-xml', 'application/xml', 'text/xml']
        .map((type) => data.getData(type))
        .find((value) => value.includes('xmap-content'))
    void guard(async () => {
      let result: ImportResult
      if (internals) {
        if (internals.length > 16 * 1024 * 1024) throw new Error('剪贴板内容过大')
        const value = JSON.parse(internals) as { drafts?: ImportDraft[] }
        if (
          !value ||
          !Array.isArray(value.drafts) ||
          !value.drafts.every((draft) => Array.isArray(draft.nodes))
        )
          throw new Error('多分支剪贴板格式损坏')
        result = { drafts: value.drafts, warnings: [] }
      } else if (internal) {
        if (internal.length > 16 * 1024 * 1024) throw new Error('剪贴板内容过大')
        const draft = JSON.parse(internal) as ImportDraft
        if (!draft || !Array.isArray(draft.nodes)) throw new Error('分支剪贴板格式损坏')
        result = { drafts: [draft], warnings: [] }
      } else if (branchClipboard.current?.text === data.getData('text/plain'))
        result = { drafts: branchClipboard.current.drafts, warnings: [] }
      else if (xml) result = parseXmindContent(xml)
      else {
        result = parseOutline(data.getData('text/plain'))
        result.warnings.push('剪贴板仅提供纯文字，外部标记无法保留；XMind 文件导入可保留可识别标记')
      }
      await importResult(result, true)
      notify(result.warnings.join('；') || '已粘贴分支')
    })
  }
  const download = async (single = false) => {
    if (!space) return
    let aiConversations: AiConversationView[] = []
    try {
      const rows = await appStore.getAiDatabase()?.listAiConversations<AiConversationView>()
      aiConversations = rows ?? []
    } catch {
      // 浏览器无 IndexedDB 时仍可导出脑图备份。
    }
    const backup = exportBackup(space, Date.now(), single ? activeId : undefined, aiConversations),
      url = URL.createObjectURL(
        new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' }),
      ),
      anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `mindme-${single ? (map?.title.replace(/[/\\:*?"<>|]/g, '_').slice(0, 70) ?? '脑图') : '全空间'}-${new Date().toISOString().slice(0, 10)}.json`
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 10000)
  }
  useEffect(() => {
    if (
      dialog !== 'login' ||
      session?.authMode === 'passkey' ||
      !session?.googleClientId ||
      !session.configured
    )
      return
    let cancelled = false
    const setup = () => {
      const google = (
        window as unknown as {
          google?: {
            accounts: {
              id: {
                initialize: (options: object) => void
                renderButton: (element: HTMLElement, options: object) => void
              }
            }
          }
        }
      ).google
      if (cancelled || !google || !loginContainer.current) return
      google.accounts.id.initialize({
        client_id: session.googleClientId,
        callback: ({ credential }: { credential: string }) => {
          void guard(async () => {
            await sync.current!.login(credential)
            setSession(sync.current!.session)
            setDialog('')
          })
        },
      })
      google.accounts.id.renderButton(loginContainer.current, {
        theme: 'outline',
        size: 'large',
        text: 'signin_with',
      })
    }
    const existing = document.querySelector<HTMLScriptElement>('script[data-google-identity]')
    if (existing) {
      setup()
      existing.addEventListener('load', setup, { once: true })
    } else {
      const script = document.createElement('script')
      script.src = 'https://accounts.google.com/gsi/client'
      script.async = true
      script.dataset.googleIdentity = 'true'
      script.onload = setup
      script.onerror = () => setDialogError('无法加载 Google 登录，请检查网络后重试')
      document.head.append(script)
    }
    return () => {
      cancelled = true
      existing?.removeEventListener('load', setup)
    }
  }, [dialog, session?.googleClientId, guard])
  const passkeyLogin = () =>
    void guard(async () => {
      const { flowId, options } = await authPost<{
        flowId: string
        options: Parameters<typeof startAuthentication>[0]['optionsJSON']
      }>('/auth/passkey/login/options', {})
      const response = await startAuthentication({ optionsJSON: options })
      await authPost('/auth/passkey/login/verify', { flowId, response })
      await sync.current!.completeExternalLogin()
      setSession(sync.current!.session)
      setRecoveryCode('')
      setRecoveryNotice('')
      setDialogError('')
    })
  const registerPasskey = () =>
    void guard(async () => {
      const csrf = session?.authenticated ? session.csrf : undefined
      const request = await authPost<{
        flowId: string
        options: Parameters<typeof startRegistration>[0]['optionsJSON']
      }>(
        '/auth/passkey/register/options',
        !session?.authenticated || (session.setupAvailable && !session.passkeyReady)
          ? { setupToken }
          : {},
        csrf,
      )
      const response = await startRegistration({ optionsJSON: request.options })
      const result = await authPost<{ recoveryCodes?: string[] }>(
        '/auth/passkey/register/verify',
        { flowId: request.flowId, response, ...(setupToken ? { setupToken } : {}) },
        csrf,
      )
      if (result.recoveryCodes) setRecoveryCodes(result.recoveryCodes)
      setSetupToken('')
      await sync.current!.completeExternalLogin()
      setSession(sync.current!.session)
      setDialogError('')
      notify('Passkey 已添加')
    })
  const recoverLogin = () =>
    void guard(async () => {
      await authPost('/auth/recovery/login', {
        code: recoveryCode,
      })
      setRecoveryCode('')
      await sync.current!.completeExternalLogin()
      setSession(sync.current!.session)
      setRecoveryNotice('此恢复码已使用。请添加新的 Passkey，并随后更换剩余恢复码。')
      notify('已通过离线恢复码登录')
    })
  const rotateRecoveryCodes = () =>
    void guard(async () => {
      const result = await authPost<{ recoveryCodes: string[] }>(
        '/auth/recovery/rotate',
        {},
        session?.csrf,
      )
      setRecoveryCodes(result.recoveryCodes)
    })
  const save = () => {
    void guard(async () => {
      await appStore.retrySave()
      sync.current?.retry()
      notify('已保存到本机')
    })
  }
  useEffect(() => {
    const onSave = (event: globalThis.KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.key.toLowerCase() === 's' &&
        !event.isComposing
      ) {
        event.preventDefault()
        event.stopPropagation()
        void guard(async () => {
          await appStore.retrySave()
          sync.current?.retry()
          notify('已保存到本机')
        })
      }
    }
    window.addEventListener('keydown', onSave, true)
    return () => window.removeEventListener('keydown', onSave, true)
  }, [guard, notify])
  useEffect(() => {
    const onSidebarShortcut = (event: globalThis.KeyboardEvent) => {
      if (
        dialog ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.repeat ||
        event.altKey ||
        event.shiftKey ||
        !(event.metaKey || event.ctrlKey)
      )
        return
      const target = event.target
      if (
        target instanceof HTMLElement &&
        (target.closest('input, select, [contenteditable]:not([contenteditable="false"])') ||
          (target.closest('textarea') && !target.classList.contains('node-input-capture')))
      )
        return
      const side =
        event.key === '[' || event.code === 'BracketLeft'
          ? 'left'
          : event.key === ']' || event.code === 'BracketRight'
            ? 'right'
            : null
      if (!side) return
      event.preventDefault()
      event.stopPropagation()
      toggleSidebar(side)
      // 关闭侧栏后让键盘可继续操作当前画布，保留选择与视角。
      if (target instanceof HTMLElement && target.closest('aside'))
        setFocusRequest((request) => request + 1)
    }
    window.addEventListener('keydown', onSidebarShortcut, true)
    return () => window.removeEventListener('keydown', onSidebarShortcut, true)
  }, [dialog, toggleSidebar])
  if (!state.snapshot)
    return (
      <main className="boot">
        <div className="brand">
          <i />
          mindme
          <span className="app-version" aria-label={`当前版本 v${APP_VERSION}`}>
            v{APP_VERSION}
          </span>
        </div>
        <h1>{state.status === 'error' ? '暂时无法读取本地空间' : '正在打开你的脑图…'}</h1>
        {state.error && <p role="alert">{state.error}</p>}
        <p>内容保存在此浏览器的本地数据库中。</p>
        {state.status === 'error' && (
          <button className="primary" onClick={() => location.reload()}>
            重新打开
          </button>
        )}
      </main>
    )
  const visibleSyncStatus: ConnectionStatus =
    syncStatus === 'synced' &&
    (state.pendingTasks > 0 ||
      state.status !== 'saved' ||
      state.snapshot.outbox.some((op) => ['pending', 'retry', 'sending'].includes(op.state)))
      ? 'pending'
      : syncStatus
  const statusLabels: Record<ConnectionStatus, string> = {
    local: '本地空间',
    connecting: '连接云端',
    synced: '已同步',
    pending: '待同步',
    offline: '离线 · 本地保存',
    unauthorized: '登录以同步',
    error: '同步失败',
    attention: '有冲突草稿',
    'account-mismatch': '本地账号不匹配',
  }
  const accountMismatch = visibleSyncStatus === 'account-mismatch'
  const maps = Object.values(space!.maps).filter((map) => map.deletedAt === null),
    trash = Object.values(space!.maps).filter((map) => map.deletedAt !== null)
  return (
    <div className="application">
      <header className="top">
        <div className="brand">
          <i />
          mindme
          <span className="app-version" aria-label={`当前版本 v${APP_VERSION}`}>
            v{APP_VERSION}
          </span>
        </div>
        <span className="space-label">
          个人空间 <ChevronRight size={12} />
        </span>
        <div className="top-right">
          {availableUpdate && (
            <button
              className="update-notice"
              onClick={() => setDialog('update')}
              aria-label={`发现新版本 v${availableUpdate.version}，查看更新方式`}
              title={`发现新版本 v${availableUpdate.version}`}
            >
              <RefreshCw size={13} aria-hidden="true" />
              <span>发现新版本 v{availableUpdate.version}</span>
            </button>
          )}
          <span className={`save-state ${state.status === 'error' ? 'danger' : ''}`}>
            {state.status !== 'error' && (state.status === 'saving' || state.pendingTasks > 0)
              ? '正在本地保存…'
              : state.status === 'error'
                ? '本地未保存'
                : '本地已保存'}
          </span>
          <button
            className={`sync-status ${['error', 'attention', 'account-mismatch'].includes(visibleSyncStatus) ? 'warn' : ''}`}
            title={syncDetail || '查看同步与账号'}
            onClick={() => openDialog('login')}
          >
            <Cloud size={14} />
            {statusLabels[visibleSyncStatus]}
          </button>
          <button className="avatar" aria-label="账号与同步" onClick={() => openDialog('login')}>
            我
          </button>
        </div>
      </header>
      {state.status === 'error' && (
        <div className="save-error" role="alert">
          {state.error}。内存中的内容仍保留，可重试保存或导出备份。
          <button onClick={save}>重试保存</button>
          <button onClick={() => download()}>导出应急备份</button>
        </div>
      )}
      <div className="agent-shell">
        <div
          className="layout"
          style={
            {
              '--left-width': left ? '200px' : '0px',
              '--right-width': right ? '248px' : '0px',
            } as React.CSSProperties
          }
        >
          <aside className={`sidebar ${left ? '' : 'hidden'}`} aria-label="脑图列表">
            <button className="new-map" onClick={() => openDialog('new')}>
              <Plus size={15} />
              新建脑图
            </button>
            <div className="section-label">
              <span>
                我的脑图 <span>· {maps.length}</span>
              </span>
              <button
                className="new-group"
                aria-label="新建分组"
                title="新建分组"
                onClick={() => openDialog('new-group')}
              >
                <Plus size={11} /> 分组
              </button>
            </div>
            <label className="map-search">
              <Search size={13} />
              <input
                aria-label="按名称筛选脑图"
                placeholder="查找脑图"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
            </label>
            <MapGroupList
              maps={maps}
              activeId={activeId}
              filter={filter}
              groups={mapGroups}
              onOpenMap={(id) => void openMap(id)}
              onToggleGroup={toggleMapGroup}
              onRenameGroup={openGroupRename}
              onAssignMap={assignMapGroup}
            />
            <div className="side-bottom">
              <button onClick={() => openDialog('import')}>
                <Upload size={14} />
                导入内容
              </button>
              <button onClick={() => openDialog('backup')}>
                <Download size={14} />
                备份与恢复
              </button>
              <button onClick={() => openDialog('trash')}>
                <Trash2 size={14} />
                回收站 <span>{trash.length || ''}</span>
              </button>
              <button onClick={() => openDialog('shortcuts')}>
                <Keyboard size={14} />
                快捷键
              </button>
              <button onClick={() => openDialog('help')}>
                <BookOpen size={14} />
                使用指南
              </button>
              <button
                aria-pressed={aiOpen}
                title="基于当前选中节点及其子树与AI 助手对话"
                onClick={openAiForSelection}
              >
                <Bot size={14} />
                AI 助手
              </button>
              {session?.authenticated && (
                <button onClick={() => openDialog('agent')}>
                  <Bot size={14} />
                  MCP 连接{!session.agentReadonly && '（未启用）'}
                </button>
              )}
              {!!state.snapshot.drafts.length && (
                <button className="danger" onClick={() => openDialog('drafts')}>
                  冲突草稿 · {state.snapshot.drafts.length}
                </button>
              )}
              <p className="sidehint">Mac · 个人使用</p>
            </div>
          </aside>
          <main className="editor">
            <div className="tabs" role="tablist" aria-label="已打开脑图">
              {tabs.map((tab) => (
                <div
                  key={tab.mapId}
                  className={`tab ${tab.mapId === activeId ? 'active' : ''}`}
                  draggable
                  onDragStart={(event) => {
                    draggedTab.current = tab.mapId
                    event.dataTransfer.effectAllowed = 'copy'
                    event.dataTransfer.setData(MAP_TAB_DRAG_TYPE, tab.mapId)
                  }}
                  onDragEnd={() => {
                    draggedTab.current = null
                    window.dispatchEvent(
                      new CustomEvent('mindme-tab-dragend', { detail: { mapId: tab.mapId } }),
                    )
                  }}
                  onDragOver={(event) => event.preventDefault()}
                  onDrop={(event) => {
                    event.preventDefault()
                    const from = draggedTab.current
                    if (!from || from === tab.mapId) return
                    void guard(() =>
                      appStore.transform(
                        (space) => {
                          const next = clone(space),
                            ordered = Object.values(next.tabs)
                              .sort((a, b) => a.order - b.order)
                              .map((t) => t.mapId),
                            source = ordered.indexOf(from)
                          ordered.splice(source, 1)
                          ordered.splice(ordered.indexOf(tab.mapId), 0, from)
                          ordered.forEach((id, index) => {
                            next.tabs[id].order = index
                          })
                          return next
                        },
                        undefined,
                        false,
                      ),
                    )
                  }}
                >
                  <button
                    className="tab-pin"
                    aria-label={`${tab.pinned ? '取消固定' : '固定'} ${space!.maps[tab.mapId].title}`}
                    onClick={() => void tabChange(tab.mapId, { pinned: !tab.pinned })}
                  >
                    {tab.pinned ? <Pin size={11} /> : <span>◇</span>}
                  </button>
                  <button
                    role="tab"
                    aria-selected={tab.mapId === activeId}
                    className="tab-title"
                    onClick={() => setActiveId(tab.mapId)}
                  >
                    {space!.maps[tab.mapId].title}
                  </button>
                  <button
                    className="tab-close"
                    aria-label={`关闭 ${space!.maps[tab.mapId].title}`}
                    onClick={() => void closeTab(tab.mapId)}
                  >
                    <X size={13} />
                  </button>
                </div>
              ))}
              <button aria-label="新建脑图标签" onClick={() => openDialog('new')}>
                <Plus size={18} />
              </button>
            </div>
            <div className="toolbar">
              <button
                aria-label={left ? '收起脑图列表' : '展开脑图列表'}
                title="脑图列表 ⌘["
                aria-expanded={left}
                onClick={() => toggleSidebar('left')}
              >
                {left ? <PanelLeftClose size={16} /> : <PanelLeftOpen size={16} />}
              </button>
              <span className="tool-title">脑图</span>
              <button
                disabled={!node}
                onClick={() => node && run({ type: 'add', nodeId: node.id, kind: 'child' })}
              >
                ＋ 子主题 <kbd>Tab</kbd>
              </button>
              <button
                disabled={!node?.parentId}
                onClick={() => node && run({ type: 'add', nodeId: node.id, kind: 'sibling' })}
              >
                ＋ 同级主题
              </button>
              <i />
              <button
                disabled={!node}
                onClick={() => node && run({ type: 'fold', nodeId: node.id })}
              >
                折叠 / 展开
              </button>
              <button
                disabled={!map}
                title={node ? '折叠或展开选中节点的整个子树' : '未选中节点时折叠或展开整张脑图'}
                onClick={foldAll}
              >
                全部折叠 / 展开
              </button>
              <button
                disabled={!node || !node.parentId || activePane?.scopeNodeId === node.id}
                title="以下方选中节点为中心，只显示它下面的内容"
                onClick={drillDown}
              >
                <CornerDownRight size={14} />
                下钻
              </button>
              <button
                aria-pressed={!!linkSource}
                disabled={!node && !linkSource}
                title={linkSource ? '取消连线模式' : '选择目标节点，自动生成可编辑文字的曲线连线'}
                onClick={toggleLink}
              >
                {linkSource ? '取消连线' : '连线'}
              </button>
              <button
                disabled={!node}
                title="为选中节点的全部子节点，或多个连续同级节点添加概括"
                onClick={summarize}
              >
                概括
              </button>
              <button disabled={!map} title="均衡分配左右分支并整理整张脑图" onClick={autoLayout}>
                自动布局
              </button>
              <button
                aria-label="撤销"
                title="撤销 ⌘Z"
                disabled={!state.canUndo}
                onClick={() => void guard(() => appStore.history(activeId, 'undo'))}
              >
                <Undo2 size={15} />
              </button>
              <button
                aria-label="重做"
                title="重做 ⇧⌘Z"
                disabled={!state.canRedo}
                onClick={() => void guard(() => appStore.history(activeId, 'redo'))}
              >
                <Redo2 size={15} />
              </button>
              {markerUsage.length > 0 && (
                <div className="frequent-markers" role="group" aria-label="常用图标">
                  <i aria-hidden="true" />
                  {frequentMarkers(markerUsage).map(({ category, value, count }) => (
                    <button
                      key={`${category}:${value}`}
                      aria-label={`常用图标：${markerLabel(category, value)}`}
                      title={`${markerLabel(category, value)} · 已使用 ${count} 次`}
                      aria-pressed={markerPressed(category, value)}
                      disabled={!node}
                      onClick={(event) => applyMarker(category, value, event.detail > 0)}
                    >
                      <svg width="20" height="20">
                        <MarkerIcon category={category} value={value} />
                      </svg>
                    </button>
                  ))}
                </div>
              )}
              <div className="toolbar-right">
                <button
                  aria-pressed={aiOpen}
                  title="基于当前选中节点及其子树与AI 助手对话（只读问答）"
                  onClick={openAiForSelection}
                >
                  <Bot size={13} />
                  对话
                </button>
                <button onClick={() => openDialog('import')}>导入</button>
                <button disabled={!map} onClick={() => openDialog('history')}>
                  <History size={13} />
                  历史版本
                </button>
                <button disabled={!map} onClick={() => openDialog('map-menu')}>
                  •••
                </button>
                <i />
                <button
                  aria-label={right ? '收起节点面板' : '展开节点面板'}
                  title="节点面板 ⌘]"
                  aria-expanded={right}
                  onClick={() => toggleSidebar('right')}
                >
                  {right ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />}
                </button>
              </div>
            </div>
            {space && tabs.length ? (
              <Workspace
                space={space!}
                workspace={workspace}
                activeSelection={selection}
                onWorkspaceChange={changeWorkspace}
                onActivate={activatePane}
                onSelection={paneSelection}
                onCommand={commandForMap}
                onHistory={(mapId, direction) =>
                  void guard(() => appStore.history(mapId, direction))
                }
                canUndo={state.canUndo}
                canRedo={state.canRedo}
                markerUsage={markerUsage}
                onMarker={(category, value) => applyMarker(category, value, true)}
                aiContextAnchors={aiContextAnchors}
                linkSource={linkSource}
                onLinkTarget={finishLink}
                onLinkCancel={() => {
                  setLinkSource(null)
                  notify('已取消连线')
                }}
                onLinkStart={toggleLink}
                onSummarize={summarize}
                onFit={requestFit}
                paste={paste}
                save={save}
                notify={notify}
                copied={(draft, text) => {
                  branchClipboard.current = { drafts: draft, text }
                }}
                editRequest={editRequest}
                focusRequest={focusRequest}
                fitRequests={fitRequests}
                saveState={state}
                notification={toast}
                closeNotification={() => setToast('')}
              />
            ) : (
              <div className="empty-canvas">
                <div className="empty-mark">＋</div>
                <h1>给想法一个起点</h1>
                <p>打开左侧脑图，或从一张空白脑图开始。</p>
                <button className="primary" onClick={() => openDialog('new')}>
                  新建脑图
                </button>
              </div>
            )}
          </main>
          <aside className={`properties ${right ? '' : 'hidden'}`} aria-label="节点属性">
            <div className="panel-heading">
              {selection.ids.length > 1 ? `已选 ${selection.ids.length} 个节点` : '节点'}
            </div>
            {selection.ids.length > 1 && (
              <p className="muted small selection-note">
                可拖动任一已选节点整批挂接。编辑和新增会收为当前节点；样式和图标对全部所选节点生效；复制、剪切、删除对全部所选分支生效。
              </p>
            )}
            <section>
              <label className="field-label">主题文字</label>
              <div className="node-text-preview">{node?.text || '选择一个节点'}</div>
              <div className="property-meta">
                <span>层级</span>
                <b>
                  {!node
                    ? '—'
                    : !node.parentId
                      ? '中心主题'
                      : node.parentId === map?.rootId
                        ? '一级分支'
                        : '子主题'}
                </b>
              </div>
              <div className="button-row">
                <button disabled={!node} onClick={() => setEditRequest((v) => v + 1)}>
                  编辑
                </button>
                <button
                  className="danger"
                  disabled={
                    !node ||
                    (selection.ids.length > 1
                      ? !map || selection.ids.includes(map.rootId)
                      : !node.parentId)
                  }
                  onClick={() =>
                    node &&
                    run(
                      selection.ids.length > 1
                        ? { type: 'delete-many', nodeIds: selection.ids }
                        : { type: 'delete', nodeId: node.id },
                    )
                  }
                >
                  删除分支
                </button>
              </div>
              <p className="muted small">
                {node && !node.parentId
                  ? '中心主题与脑图名称同步更新。'
                  : selection.ids.length > 1
                    ? '删除所选分支时包含各自子分支，可撤销。'
                    : '删除节点时包含整个子分支，可撤销。'}
              </p>
            </section>
            <section className="node-style-controls" aria-label="节点样式">
              <h3>节点样式</h3>
              <label className="field-label" htmlFor="node-font-family">
                字体
              </label>
              <select
                id="node-font-family"
                disabled={!node}
                value={
                  selection.ids.length &&
                  selection.ids.every(
                    (id) => (map?.nodes[id]?.fontFamily ?? null) === (node?.fontFamily ?? null),
                  )
                    ? (node?.fontFamily ?? '')
                    : 'mixed'
                }
                onChange={(event) =>
                  run({
                    type: 'style-many',
                    nodeIds: selection.ids,
                    style: { fontFamily: (event.target.value || null) as NodeFont | null },
                  })
                }
              >
                <option value="mixed" disabled>
                  多种字体
                </option>
                <option value="">默认字体</option>
                <option value="sans">无衬线</option>
                <option value="serif">衬线</option>
                <option value="mono">等宽</option>
              </select>
              <label className="field-label" htmlFor="node-font-size">
                字号
              </label>
              <select
                id="node-font-size"
                disabled={!node}
                value={
                  selection.ids.length &&
                  selection.ids.every(
                    (id) => (map?.nodes[id]?.fontSize ?? null) === (node?.fontSize ?? null),
                  )
                    ? (node?.fontSize ?? '')
                    : 'mixed'
                }
                onChange={(event) =>
                  run({
                    type: 'style-many',
                    nodeIds: selection.ids,
                    style: { fontSize: event.target.value ? Number(event.target.value) : null },
                  })
                }
              >
                <option value="mixed" disabled>
                  多种字号
                </option>
                <option value="">默认字号</option>
                {Array.from({ length: 39 }, (_, i) => i + 10).map((size) => (
                  <option key={size} value={size}>
                    {size} px
                  </option>
                ))}
              </select>
              <span className="field-label">背景色</span>
              <div className="node-color-controls" role="group" aria-label="节点背景色">
                {['#ffffff', '#fff0e8', '#fff6cb', '#e3f4e9', '#e3f1fb', '#f1e7f8', '#273b48'].map(
                  (color) => (
                    <button
                      key={color}
                      type="button"
                      className="node-color-swatch"
                      aria-label={`背景色 ${color}`}
                      title={`背景色 ${color}`}
                      aria-pressed={
                        selection.ids.length > 0 &&
                        selection.ids.every(
                          (id) => map?.nodes[id]?.backgroundColor?.toLowerCase() === color,
                        )
                      }
                      disabled={!node}
                      style={{ backgroundColor: color }}
                      onClick={() =>
                        run({
                          type: 'style-many',
                          nodeIds: selection.ids,
                          style: { backgroundColor: color },
                        })
                      }
                    />
                  ),
                )}
                <label className="node-color-custom" title="自定义背景色">
                  <input
                    type="color"
                    aria-label="自定义背景色"
                    disabled={!node}
                    value={node?.backgroundColor ?? '#ffffff'}
                    onChange={(event) =>
                      run({
                        type: 'style-many',
                        nodeIds: selection.ids,
                        style: { backgroundColor: event.target.value },
                      })
                    }
                  />
                </label>
                <button
                  type="button"
                  disabled={!node}
                  onClick={() =>
                    run({
                      type: 'style-many',
                      nodeIds: selection.ids,
                      style: { backgroundColor: null },
                    })
                  }
                >
                  恢复默认
                </button>
              </div>
            </section>
            <section>
              <h3>
                常用标记 <span>兼容 XMind 8</span>
              </h3>
              {(Object.keys(MARKERS) as MarkerCategory[]).map((category) => (
                <div className="marker-group" key={category}>
                  <span>{markerCategoryLabel(category)}</span>
                  <div>
                    {visibleMarkerValues(category).map((value) => (
                      <button
                        key={value}
                        aria-label={markerLabel(category, value)}
                        aria-pressed={markerPressed(category, value)}
                        disabled={!node}
                        onClick={(event) => applyMarker(category, value, event.detail > 0)}
                      >
                        <svg width="20" height="20">
                          <MarkerIcon category={category} value={value} />
                        </svg>
                      </button>
                    ))}
                  </div>
                </div>
              ))}
              <p className="muted small">
                同类替换，不同类别可并存；多选时统一设置，全部已有该标记时再点统一移除。
              </p>
            </section>
            <section>
              <h3>分支操作</h3>
              <div className="branch-actions">
                <div>
                  <button disabled={!node} onClick={copySelected}>
                    复制分支
                  </button>
                  <button onClick={pasteSelected}>粘贴内容</button>
                </div>
                <button
                  disabled={!node?.parentId}
                  onClick={() => node && run({ type: 'add', nodeId: node.id, kind: 'parent' })}
                >
                  新增父主题 <kbd>⌘ ↵</kbd>
                </button>
                <button
                  disabled={!node}
                  onClick={() => node && run({ type: 'fold', nodeId: node.id, recursive: true })}
                >
                  子树全部折叠 / 展开
                </button>
                <div>
                  <button disabled={!node} onClick={toggleLink}>
                    {linkSource ? '取消连线' : '连线'}
                  </button>
                  <button disabled={!node} onClick={summarize}>
                    概括
                  </button>
                </div>
                <div>
                  <button
                    disabled={!node?.parentId}
                    onClick={() => node && run({ type: 'sort', nodeId: node.id, delta: -1 })}
                  >
                    同级上移
                  </button>
                  <button
                    disabled={!node?.parentId}
                    onClick={() => node && run({ type: 'sort', nodeId: node.id, delta: 1 })}
                  >
                    同级下移
                  </button>
                </div>
              </div>
            </section>
            <div className="panel-foot">
              <span className="status-dot" />
              {state.status === 'saved' ? '本地自动保存已开启' : '正在保留你的修改'}
              <button onClick={save}>立即保存</button>
              <p>滚轮缩放，按住空白处左键拖动画布。</p>
            </div>
          </aside>
        </div>
        <AiPanel
          open={aiOpen}
          onClose={() => setAiOpen(false)}
          map={map ?? null}
          selectionIds={selection.ids.filter((id) => !!map?.nodes[id])}
          onSelectionChange={(ids) =>
            paneSelection(workspace.activePaneId, {
              ids,
              activeId: ids.at(-1) ?? null,
              anchorId: ids[0] ?? null,
            })
          }
          serverSeq={state.snapshot.serverSeq}
          csrf={session?.csrf ?? ''}
          authenticated={session?.authenticated === true}
          settingsVersion={aiSettingsVersion}
          selectionVersion={aiSelectionVersion}
          conversationsVersion={aiConversationsVersion}
          flush={aiFlush}
          onOpenSettings={() => openDialog('ai-settings')}
          onContextAnchorsChange={setAiContextAnchors}
        />
      </div>
      {!!toast && (
        <div className="toast" role="status">
          {toast}
          <button aria-label="关闭提示" onClick={() => setToast('')}>
            <X size={12} />
          </button>
        </div>
      )}
      {dialog === 'update' && availableUpdate && (
        <UpdateGuide
          latest={availableUpdate}
          currentVersion={APP_VERSION}
          close={() => setDialog('')}
        />
      )}
      {dialog === 'import' && (
        <ImportDialog
          close={() => setDialog('')}
          target={!!node}
          importResult={importResult}
          importJson={importJson}
        />
      )}
      {['new', 'rename'].includes(dialog) && (
        <Dialog
          title={dialog === 'new' ? '新建脑图' : '重命名脑图'}
          description="给想法一个起点"
          close={() => setDialog('')}
        >
          <form
            onSubmit={(event) => {
              event.preventDefault()
              if (dialog === 'new') void newMap()
              else if (map)
                void appStore
                  .command(map.id, { type: 'text', nodeId: map.rootId, text: name })
                  .then(() => setDialog(''))
                  .catch((error) => setDialogError(message(error)))
            }}
          >
            <label className="field-label" htmlFor="map-name">
              脑图名称
            </label>
            <input
              id="map-name"
              autoFocus
              value={name}
              placeholder="未命名脑图"
              onChange={(event) => setName(event.target.value)}
            />
            <p className="muted">名称与中心主题文字保持一致，回收站中的名称仍然保留。</p>
            {dialogError && (
              <p role="alert" className="error-message">
                {dialogError}
              </p>
            )}
            <div className="dialog-actions">
              <button type="button" onClick={() => setDialog('')}>
                取消
              </button>
              <button className="primary">{dialog === 'new' ? '创建脑图' : '保存名称'}</button>
            </div>
          </form>
        </Dialog>
      )}
      {['new-group', 'rename-group'].includes(dialog) && (
        <Dialog
          title={dialog === 'new-group' ? '新建分组' : '重命名分组'}
          description="让脑图更好找"
          close={() => setDialog('')}
        >
          <form
            onSubmit={(event) => {
              event.preventDefault()
              if (dialog === 'new-group') void createMapGroup()
              else void renameMapGroup()
            }}
          >
            <label className="field-label" htmlFor="group-name">
              分组名称
            </label>
            <input
              id="group-name"
              autoFocus
              maxLength={40}
              value={name}
              placeholder="例如：工作"
              onChange={(event) => setName(event.target.value)}
            />
            <p className="muted">分组名称和归属会随脑图同步；分组折叠状态只保存在当前浏览器。</p>
            {dialogError && (
              <p role="alert" className="error-message">
                {dialogError}
              </p>
            )}
            <div className="dialog-actions">
              <button type="button" onClick={() => setDialog('')}>
                取消
              </button>
              <button className="primary">
                {dialog === 'new-group' ? '创建分组' : '保存名称'}
              </button>
            </div>
          </form>
        </Dialog>
      )}
      {dialog === 'map-menu' && map && (
        <Dialog title={map.title} description="分组、导出或移入回收站" close={() => setDialog('')}>
          <label className="field-label" htmlFor="map-group">
            分组
          </label>
          <select
            id="map-group"
            className="map-group-select"
            aria-label="移动脑图到分组"
            value={groupIdForMap(mapGroups, map.id) ?? ''}
            onChange={(event) => {
              assignMapGroup(map.id, event.target.value || null)
              setDialog('')
            }}
          >
            <option value="">未分组</option>
            {[...mapGroups.groups]
              .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
              .map((group) => (
                <option key={group.id} value={group.id}>
                  {group.name}
                </option>
              ))}
          </select>
          <div className="menu-actions map-menu-actions">
            <button onClick={() => openDialog('rename')}>重命名脑图</button>
            <button
              onClick={() => {
                download(true)
                setDialog('')
              }}
            >
              导出当前脑图 JSON
            </button>
            <button
              className="danger"
              onClick={() =>
                void guard(async () => {
                  await appStore.command(map.id, { type: 'trash' })
                  setDialog('')
                  notify('已移入回收站，保留 30 天')
                })
              }
            >
              移入回收站
            </button>
          </div>
        </Dialog>
      )}
      {dialog === 'backup' && (
        <Dialog
          title="备份与恢复"
          description="导出或导入 JSON 备份"
          close={() => setDialog('')}
          size="md"
        >
          <p className="muted">
            JSON 备份包含节点、标记、折叠与标签状态，并可包含 AI
            对话（含消息、归档状态与上下文选择）；旧版无 AI
            字段的备份仍可导入。不包含历史版本和回收站；恢复时创建新副本。
          </p>
          <div className="backup-chips" aria-label="备份包含的内容">
            <span>节点</span>
            <span>标记</span>
            <span>折叠</span>
            <span>标签状态</span>
            <span>AI 对话</span>
          </div>
          <div className="backup-group-label">导出</div>
          <div className="menu-actions backup-actions">
            <button disabled={!map} onClick={() => download(true)}>
              <Download size={15} />
              导出当前脑图
            </button>
            <button onClick={() => download()}>
              <Download size={15} />
              导出全空间 · {maps.length} 张脑图
            </button>
          </div>
          <div className="backup-group-label">导入</div>
          <div className="menu-actions backup-actions">
            <button onClick={() => openDialog('import')}>
              <Upload size={15} />
              导入 JSON 备份
            </button>
          </div>
        </Dialog>
      )}
      {dialog === 'history' && map && (
        <Dialog
          title="历史版本"
          description="最多保留 10 个版本 · 恢复前先保存当前内容"
          close={() => setDialog('')}
          size="md"
        >
          <p className="muted">
            连续编辑每 5 分钟保存一个版本，短会话离开时补存，最多保留 10 个。恢复前保存当前内容。
          </p>
          {map.history.length ? (
            [...map.history].reverse().map((version) => (
              <div className="record" key={version.id}>
                <div>
                  <b>{date(version.at)}</b>
                  <p>
                    {version.content.title} · {Object.keys(version.content.nodes).length} 个节点 ·{' '}
                    {version.reason === 'restore'
                      ? '恢复前保护版本'
                      : version.reason === 'leave'
                        ? '离开时补存'
                        : version.reason === 'agent'
                          ? 'Agent 提案应用前版本'
                          : '自动版本'}
                  </p>
                </div>
                <button
                  onClick={() => {
                    setDeleteId(version.id)
                    openDialog('restore')
                  }}
                >
                  查看并恢复
                </button>
              </div>
            ))
          ) : (
            <div className="empty-record">尚未生成历史版本。内容会持续自动保存到本机。</div>
          )}
        </Dialog>
      )}
      {dialog === 'restore' && map && (
        <Dialog
          title="恢复历史版本"
          description="恢复前先预览 · 当前内容会保留为保护版本"
          close={() => openDialog('history')}
          size="md"
        >
          {(() => {
            const version = map.history.find((v) => v.id === deleteId)
            return (
              version && (
                <>
                  <div className="restore-summary">
                    <span className="restore-summary-icon" aria-hidden="true">
                      ↺
                    </span>
                    <div>
                      <b>
                        {date(version.at)} · {Object.keys(version.content.nodes).length} 个节点
                      </b>
                      <small>{version.content.title}</small>
                    </div>
                  </div>
                  <p className="restore-preview-label">内容预览 · 前 40 个节点</p>
                  <div className="version-preview">
                    {Object.values(version.content.nodes)
                      .slice(0, 40)
                      .map((node) => (
                        <p key={node.id}>
                          {node.parentId ? '↳ ' : ''}
                          {node.text}
                        </p>
                      ))}
                  </div>
                  <p className="agent-info-note">
                    当前内容会先保存为保护版本。此恢复会作为新的修改参与同步。
                  </p>
                  <div className="dialog-actions">
                    <button type="button" onClick={() => openDialog('history')}>
                      取消
                    </button>
                    <button
                      className="primary"
                      onClick={() =>
                        void guard(async () => {
                          await appStore.command(map.id, { type: 'restore', versionId: deleteId })
                          setDialog('')
                          setSelectedId(null)
                          requestFit(workspace.activePaneId)
                        })
                      }
                    >
                      确认恢复此版本
                    </button>
                  </div>
                </>
              )
            )
          })()}
        </Dialog>
      )}
      {dialog === 'trash' && (
        <Dialog
          title={`回收站 · ${trash.length}`}
          description="删除后保留 30 天，到期自动清理"
          close={() => setDialog('')}
          size="md"
        >
          <p className="muted">删除后保留 30 天，到期自动清理；在永久删除前名称仍占用。</p>
          {trash.length ? (
            trash.map((item) => (
              <div className="record" key={item.id}>
                <div>
                  <b>{item.title}</b>
                  <p>
                    {date(item.deletedAt!)} ·{' '}
                    {Math.max(
                      0,
                      Math.ceil((item.deletedAt! + 30 * 86400000 - Date.now()) / 86400000),
                    )}{' '}
                    天后清理
                  </p>
                </div>
                <button
                  onClick={() =>
                    void guard(async () => {
                      await appStore.command(item.id, { type: 'untrash' })
                      setActiveId(item.id)
                      notify('脑图已恢复')
                    })
                  }
                >
                  恢复
                </button>
                <button
                  className="danger"
                  onClick={() => {
                    setDeleteId(item.id)
                    openDialog('purge')
                  }}
                >
                  永久删除
                </button>
              </div>
            ))
          ) : (
            <div className="empty-record">回收站是空的</div>
          )}
        </Dialog>
      )}
      {dialog === 'purge' && (
        <Dialog title="永久删除脑图" description="这一步无法撤销" close={() => openDialog('trash')}>
          <p className="danger-confirm-text">
            「{space!.maps[deleteId]?.title}」的节点与历史版本将永久删除，无法恢复。
          </p>
          <label className="confirm-check">
            <input
              type="checkbox"
              checked={purgeConfirmed}
              onChange={(event) => setPurgeConfirmed(event.target.checked)}
            />
            我确认这张脑图不再需要，且理解无法恢复
          </label>
          <div className="dialog-actions">
            <button onClick={() => openDialog('trash')}>取消</button>
            <button
              className="danger-solid"
              disabled={!purgeConfirmed}
              onClick={() =>
                void guard(async () => {
                  await appStore.command(deleteId, { type: 'purge' })
                  openDialog('trash')
                })
              }
            >
              确认永久删除
            </button>
          </div>
        </Dialog>
      )}
      {dialog === 'shortcuts' && (
        <Dialog
          title="快捷键"
          description="按任务分组 · 画布聚焦时生效"
          close={() => setDialog('')}
          size="md"
        >
          <p className="muted">
            画布聚焦时使用；侧栏快捷键也可在工具栏操作。文字输入、中文输入法组合和系统文字剪贴板优先处理。
          </p>
          <div className="shortcut-groups">
            {shortcutGroups.map((group) => (
              <section className="shortcut-group" key={group.title}>
                <h3>{group.title}</h3>
                <div className="shortcut-list">
                  {group.shortcuts.map(({ key, action }) => (
                    <div className="shortcut-row" key={key}>
                      <span>{action}</span>
                      <kbd>{shortcutKey(key, shortcutPlatform())}</kbd>
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </div>
          <button onClick={() => setDialog('help-shortcuts')}>在使用指南中搜索快捷键 →</button>
        </Dialog>
      )}
      {(dialog === 'help' || dialog === 'help-shortcuts') && (
        <Help close={() => setDialog('')} shortcuts={dialog === 'help-shortcuts'} />
      )}
      {dialog === 'ai-settings' && (
        <AiSettings
          close={() => {
            setDialog('')
            setAiSettingsVersion((value) => value + 1)
          }}
          csrf={session?.csrf ?? ''}
          notify={notify}
        />
      )}
      {dialog === 'agent' && (
        <AgentConnections
          close={() => setDialog('')}
          csrf={session?.csrf ?? ''}
          maps={maps}
          notify={notify}
          enabled={session?.agentReadonly === true}
        />
      )}
      {dialog === 'drafts' && (
        <Dialog
          title="冲突草稿"
          description="以下修改没有覆盖云端内容"
          close={() => setDialog('')}
          size="md"
        >
          <p className="muted">以下修改没有覆盖云端内容。请复制需要的文字，再选择保留位置。</p>
          {state.snapshot.drafts.map((draft) => (
            <div className="draft" key={draft.id}>
              <b>{draft.reason}</b>
              <p className="muted">{date(draft.at)}</p>
              <textarea aria-label="冲突草稿内容" readOnly value={draft.text} />
              <div className="button-row">
                <button
                  onClick={() =>
                    void guard(async () => {
                      await navigator.clipboard.writeText(draft.text)
                      notify('已复制草稿')
                    })
                  }
                >
                  <Copy size={14} />
                  复制草稿
                </button>
                <button
                  className="danger"
                  onClick={() => void guard(() => appStore.discardDraft(draft.id))}
                >
                  已找回，移除此草稿
                </button>
              </div>
            </div>
          ))}
        </Dialog>
      )}
      {dialog === 'login' && (
        <Dialog
          title="账号与同步"
          description="查看同步状态、账号与版本更新"
          size="md"
          className="account-dialog"
          close={() => {
            setDialog('')
            setRecoveryCodes([])
            setRecoveryCode('')
            setSetupToken('')
            setRecoveryNotice('')
          }}
        >
          <div className="account-summary">
            <Cloud size={30} />
            <h3>{statusLabels[visibleSyncStatus]}</h3>
            <p className="muted">
              {syncDetail ||
                (visibleSyncStatus === 'offline'
                  ? '当前离线，修改已保留在本机；恢复联网后自动重试。'
                  : session === null
                    ? '暂时无法确认云端登录状态，联网后会自动重试；本地修改仍保留。'
                    : session.configured
                      ? session.authenticated
                        ? '已登录，修改会在本地保存后自动同步。'
                        : session.authMode === 'passkey'
                          ? '使用 Passkey 验证身份后，同步本地保存的修改。'
                          : '指定 Google 账号登录后，同步本地保存的修改。'
                      : '云端尚未配置。当前可在本机编辑、保存和导出备份。')}
            </p>
          </div>
          <div className="account-stats">
            <div className="record">
              <span>本地保存</span>
              <b>{state.status === 'saved' ? '已完成' : '等待保存'}</b>
            </div>
            <div className="record">
              <span>待确认操作</span>
              <b>{state.snapshot.outbox.length}</b>
            </div>
          </div>
          {accountMismatch && (
            <div className="save-error" role="alert">
              <p>
                此浏览器保存空间与当前登录账号不匹配。先下载当前可用脑图
                JSON，在新的浏览器配置登录目标账号后导入。JSON
                不含历史版本、回收站和冲突草稿；旧浏览器配置仍保留更完整的本地数据，请勿清除。若刚切换账号或点过重试，先别继续重试；单凭此提示无法确认待同步操作是否已到达云端。
              </p>
              <button className="primary" onClick={() => download()}>
                <Download size={14} />
                下载全空间 JSON 备份
              </button>
            </div>
          )}
          <div className="button-row">
            <button
              disabled={accountMismatch}
              onClick={() => {
                sync.current?.retry()
                notify('已重新尝试同步')
              }}
            >
              <RefreshCw size={14} />
              重试同步
            </button>
            {session?.authenticated && (
              <button
                onClick={() =>
                  void guard(async () => {
                    await sync.current?.logout()
                    setDialog('')
                    setRecoveryCodes([])
                  })
                }
              >
                <LogOut size={14} />
                退出登录
              </button>
            )}
          </div>
          <section className="update-settings" aria-labelledby="ai-settings-title">
            <h3 id="ai-settings-title">AI 助手模型</h3>
            <p className="muted small">
              在服务器端加密保存模型 API 密钥，接口只返回尾号提示，不回显完整密钥。
              {session?.aiConfigured === false && ' 当前服务器尚未配置AI 助手加密密钥。'}
            </p>
            <button
              type="button"
              className="ai-settings-button"
              disabled={!session?.authenticated}
              onClick={() => openDialog('ai-settings')}
            >
              管理AI 助手模型设置
            </button>
          </section>
          <section className="update-settings" aria-labelledby="update-settings-title">
            <h3 id="update-settings-title">版本更新</h3>
            <div className="update-version-row">
              <span>
                当前版本 <b>v{APP_VERSION}</b>
              </span>
              <button
                type="button"
                onClick={() => void checkForUpdates()}
                disabled={!updateState.featureEnabled || updateChecking}
              >
                {updateChecking ? '检测中…' : '检测新版本'}
              </button>
            </div>
            <div className="record update-latest-row">
              <span>最新版本</span>
              <b>{latestVersionLabel}</b>
              {availableUpdate && (
                <button type="button" onClick={() => setDialog('update')}>
                  查看更新方式
                </button>
              )}
            </div>
            {manualUpdateCheck.status === 'error' && manualUpdateCheck.message && (
              <p className="update-check-message" role="alert">
                {manualUpdateCheck.message}
              </p>
            )}
            <label className="update-switch">
              <input
                type="checkbox"
                role="switch"
                checked={updateState.autoCheck}
                disabled={!updateState.featureEnabled}
                onChange={(event) => updateMonitor.setAutoCheck(event.target.checked)}
              />
              <span>自动检测新版本</span>
            </label>
            <p className="muted small update-hint">
              仅保存在当前浏览器；关闭后仍可手动检测。检测需要访问 GitHub API。
            </p>
          </section>
          {session?.authMode === 'passkey' && session.configured && !session.authenticated && (
            <div className="auth-actions">
              {session.passkeyReady && (
                <button className="primary" onClick={passkeyLogin}>
                  使用 Passkey 登录
                </button>
              )}
              {!session.passkeyReady && session.setupAvailable && (
                <div className="auth-setup">
                  <label htmlFor="passkey-setup-token">首次设置令牌</label>
                  <input
                    id="passkey-setup-token"
                    type="password"
                    autoComplete="off"
                    value={setupToken}
                    onChange={(event) => setSetupToken(event.target.value)}
                  />
                  <button onClick={registerPasskey} disabled={!setupToken.trim()}>
                    创建 Passkey 并显示恢复码
                  </button>
                </div>
              )}
              {!session.passkeyReady && !session.setupAvailable && (
                <p className="muted">Passkey 尚未初始化，请在服务器上生成一次性设置令牌。</p>
              )}
              {session.passkeyReady && (
                <div className="auth-setup">
                  <label htmlFor="recovery-code">离线恢复码</label>
                  <input
                    id="recovery-code"
                    type="password"
                    autoComplete="one-time-code"
                    value={recoveryCode}
                    onChange={(event) => setRecoveryCode(event.target.value)}
                    placeholder="输入一个未使用的恢复码"
                  />
                  <button onClick={recoverLogin} disabled={!recoveryCode.trim()}>
                    使用恢复码登录
                  </button>
                </div>
              )}
            </div>
          )}
          {session?.authMode !== 'passkey' && !session?.authenticated && (
            <>
              <div ref={loginContainer} className="google-login" />
              {session?.devLogin && (
                <div className="auth-actions">
                  <p className="muted">
                    仅本机开发环境（localhost + DEV_AUTH）可用，正式部署不会出现。
                  </p>
                  <button
                    onClick={() =>
                      void guard(async () => {
                        await authPost('/auth/dev-login', {})
                        window.location.reload()
                      })
                    }
                  >
                    本地测试登录
                  </button>
                </div>
              )}
            </>
          )}
          {session?.authMode === 'passkey' && session.authenticated && (
            <div className="auth-actions">
              {!session.passkeyReady && session.setupAvailable && (
                <div className="auth-setup">
                  <label htmlFor="passkey-setup-token-authenticated">首次设置令牌</label>
                  <input
                    id="passkey-setup-token-authenticated"
                    type="password"
                    autoComplete="off"
                    value={setupToken}
                    onChange={(event) => setSetupToken(event.target.value)}
                  />
                  <button onClick={registerPasskey} disabled={!setupToken.trim()}>
                    设置 Passkey 并生成恢复码
                  </button>
                </div>
              )}
              {(session.passkeyReady || !session.setupAvailable) && (
                <button onClick={registerPasskey}>添加 Passkey</button>
              )}
              <button onClick={rotateRecoveryCodes}>更换离线恢复码</button>
              {recoveryNotice && <p className="muted">{recoveryNotice}</p>}
            </div>
          )}
          {recoveryCodes.length > 0 && (
            <section className="recovery-codes" aria-live="polite">
              <h4>请立即离线保存这组恢复码</h4>
              <p>每个恢复码只能使用一次。关闭此窗口后将无法再次查看。</p>
              <textarea readOnly value={recoveryCodes.join('\n')} rows={8} />
              <button
                onClick={() =>
                  void guard(async () => {
                    await navigator.clipboard.writeText(recoveryCodes.join('\n'))
                    notify('恢复码已复制')
                  })
                }
              >
                <Copy size={14} />
                复制恢复码
              </button>
            </section>
          )}
          {dialogError && <p className="error-message">{dialogError}</p>}
          <button onClick={() => openDialog('drafts')}>
            查看冲突草稿 · {state.snapshot.drafts.length}
          </button>
        </Dialog>
      )}
    </div>
  )
}
