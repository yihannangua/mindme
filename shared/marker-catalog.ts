import { MARKERS, visibleMarkerValues, type MarkerCategory } from '../src/domain/types'

/** 界面、帮助和 Agent 共用的图标中文标签；不要另抄第二份。 */
export const MARKER_CATEGORY_LABELS: Record<MarkerCategory, string> = {
  priority: '优先级',
  expression: '表情',
  progress: '进度',
  flag: '旗子',
  star: '星星',
  person: '人像',
  arrow: '箭头',
  symbol: '符号',
  month: '月份',
}

const MARKER_VALUE_LABELS: Partial<Record<MarkerCategory, Record<string, string>>> = {
  expression: {
    smile: '微笑',
    grin: '大笑',
    angry: '生气',
    cry: '哭',
    surprised: '惊讶',
    sleepy: '困',
    neutral: '平静',
  },
  arrow: {
    up: '向上',
    'up-right': '右上',
    right: '向右',
    'down-right': '右下',
    down: '向下',
    'down-left': '左下',
    left: '向左',
    'up-left': '左上',
    rotate: '旋转',
  },
  symbol: {
    plus: '加号',
    minus: '减号',
    question: '问号',
    info: '信息',
    exclamation: '感叹号',
    cross: '叉号',
    check: '勾选',
    pause: '暂停',
    chart: '图表',
    people: '人群',
    'thumb-down': '反对',
    quote: '引用',
    tools: '工具',
    plane: '飞机',
    heart: '爱心',
    'thumb-up': '赞同',
    'trend-up': '上升',
    key: '钥匙',
    dollar: '金额',
    music: '音乐',
    pencil: '编辑',
    pie: '饼图',
    cart: '购物车',
    phone: '电话',
    thermometer: '温度',
    trophy: '奖杯',
  },
}

const legacyPriority: Record<string, string> = { '①': '1', '②': '2', '③': '3', '④': '4' }

export const markerCategoryLabel = (category: MarkerCategory) => MARKER_CATEGORY_LABELS[category]

export const markerLabel = (category: MarkerCategory, value: string) => {
  if (category === 'progress') {
    const index = (MARKERS.progress as readonly string[]).indexOf(value)
    return `进度 ${index < 0 ? 0 : index}/8`
  }
  if (category === 'priority') return `优先级 ${legacyPriority[value] ?? value}`
  return `${MARKER_CATEGORY_LABELS[category]} ${MARKER_VALUE_LABELS[category]?.[value] ?? value}`
}

const MARKER_COLOR_LABELS: Record<string, string> = {
  red: '红',
  orange: '橙',
  blue: '蓝',
  green: '绿',
  purple: '紫',
  teal: '青',
  gray: '灰',
}

/** 图标清单里用的短名：红旗、橙星、蓝色人像、1 月……不出现原始 value。 */
export const markerDisplayName = (category: MarkerCategory, value: string) => {
  if (category === 'flag') return `${MARKER_COLOR_LABELS[value] ?? value}旗`
  if (category === 'star') return `${MARKER_COLOR_LABELS[value] ?? value}星`
  if (category === 'person') return `${MARKER_COLOR_LABELS[value] ?? value}色人像`
  if (category === 'month') return `${Number(value)} 月`
  if (category === 'arrow') return MARKER_VALUE_LABELS.arrow?.[value] ?? value
  if (category === 'expression') return MARKER_VALUE_LABELS.expression?.[value] ?? value
  if (category === 'symbol') return MARKER_VALUE_LABELS.symbol?.[value] ?? value
  return markerLabel(category, value)
}

export const MARKER_CATALOG_VERSION = 'marker-catalog-v1'

export interface AgentMarkerCatalogCategory {
  category: MarkerCategory
  label: string
  values: { value: string; label: string }[]
}

export interface AgentMarkerCatalog {
  version: string
  totalValues: number
  categories: AgentMarkerCatalogCategory[]
  usage: string
}

export const MARKER_CATALOG_USAGE =
  'marker 操作使用 category + value；同一节点同一 category 只保留一个 value（设置会替换），不同 category 可并存。value 为 null 表示清除该类别图标。新写入只接受本清单列出的 value；旧优先级圈号 ①–④ 仅兼容已有数据。'

/** Agent 只读工具 mindme_get_marker_catalog 的唯一数据源。 */
export function agentMarkerCatalog(): AgentMarkerCatalog {
  const categories = (Object.keys(MARKERS) as MarkerCategory[]).map((category) => ({
    category,
    label: MARKER_CATEGORY_LABELS[category],
    values: visibleMarkerValues(category).map((value) => ({
      value,
      label: markerLabel(category, value),
    })),
  }))
  return {
    version: MARKER_CATALOG_VERSION,
    totalValues: categories.reduce((sum, item) => sum + item.values.length, 0),
    categories,
    usage: MARKER_CATALOG_USAGE,
  }
}

export function isValidWritableMarker(category: unknown, value: unknown): value is string {
  return (
    typeof category === 'string' &&
    Object.hasOwn(MARKERS, category) &&
    (visibleMarkerValues(category as MarkerCategory) as readonly string[]).includes(value as string)
  )
}
