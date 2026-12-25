import { Search } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Dialog } from '../components/Dialog'
import { MarkerIcon } from '../components/MarkerIcon'
import {
  agentMarkerCatalog,
  markerDisplayName,
  type AgentMarkerCatalogCategory,
} from '../../shared/marker-catalog'
import type { MarkerCategory } from '../domain/types'

export function MarkerCatalogDialog({ close }: { close: () => void }) {
  const catalog = useMemo(() => agentMarkerCatalog(), [])
  const [activeCategory, setActiveCategory] = useState<MarkerCategory>('symbol')
  const [query, setQuery] = useState('')
  const active =
    catalog.categories.find((category) => category.category === activeCategory) ??
    catalog.categories[0]
  const needle = query.trim().toLowerCase()
  const visible = active.values.filter((item) =>
    `${markerDisplayName(active.category, item.value)} ${item.value} ${item.label}`
      .toLowerCase()
      .includes(needle),
  )
  const firstValue = (category: AgentMarkerCatalogCategory) => category.values[0]?.value ?? ''

  return (
    <Dialog
      title="可设置的图标清单"
      description={`${catalog.categories.length} 类 / ${catalog.totalValues} 个 · 同一节点每类只能保留一个图标`}
      size="lg"
      className="marker-catalog-dialog"
      close={close}
    >
      <div className="marker-catalog-note">
        每个图标都显示图形 +
        名称。同一节点同一类别只保留一个值，设置会替换；不同类别可以叠加。旧优先级圈号 ①–④
        只兼容已有数据，不再出现在新清单。
      </div>
      <label className="marker-catalog-search">
        <Search size={15} aria-hidden="true" />
        <input
          type="search"
          value={query}
          placeholder="搜索图标名称或符号"
          aria-label="搜索图标名称或符号"
          onChange={(event) => setQuery(event.target.value)}
        />
        <span>
          {active.label} · {visible.length} / {active.values.length}
        </span>
      </label>
      <div className="marker-catalog-layout">
        <div className="marker-catalog-tabs" role="tablist" aria-label="图标类别">
          {catalog.categories.map((category) => {
            const selected = category.category === active.category
            return (
              <button
                key={category.category}
                type="button"
                role="tab"
                aria-selected={selected}
                className={selected ? 'is-active' : ''}
                onClick={() => {
                  setActiveCategory(category.category)
                  setQuery('')
                }}
              >
                <span className="marker-catalog-tab-icon" aria-hidden="true">
                  <MarkerIcon category={category.category} value={firstValue(category)} />
                </span>
                <span>{category.label}</span>
                <span className="marker-catalog-count">{category.values.length}</span>
              </button>
            )
          })}
        </div>
        <section
          className="marker-catalog-panel"
          role="tabpanel"
          aria-label={`${active.label}图标`}
        >
          <div className="marker-catalog-panel-head">
            <h3>{active.label}</h3>
            <span>{visible.length} 个</span>
          </div>
          {visible.length > 0 ? (
            <ul className="marker-catalog-grid" aria-label={`${active.label}图标列表`}>
              {visible.map((item) => {
                const name = markerDisplayName(active.category, item.value)
                return (
                  <li
                    key={item.value}
                    className="marker-catalog-card"
                    aria-label={`${active.label}：${name}`}
                    title={`${active.label}：${name}`}
                  >
                    <span className="marker-catalog-glyph">
                      <MarkerIcon category={active.category} value={item.value} />
                    </span>
                    <span className="marker-catalog-name">{name}</span>
                  </li>
                )
              })}
            </ul>
          ) : (
            <p className="marker-catalog-empty">没有匹配的图标，换个名字试试。</p>
          )}
          <p className="marker-catalog-usage">
            {catalog.usage} MCP 连接可通过工具 mindme_get_marker_catalog 获取同一目录。
          </p>
        </section>
      </div>
    </Dialog>
  )
}
