import type { ReactNode } from 'react'

/**
 * 内置 Agent 回复的轻量 Markdown 渲染器。
 * 只生成 React 元素，不使用 dangerouslySetInnerHTML；链接只允许 http(s)/mailto。
 * 流式输出中的未闭合代码围栏按代码块显示到末尾。
 */

function safeHref(raw: string): string | null {
  const value = raw.trim()
  if (/^(https?:\/\/|mailto:)/i.test(value)) return value
  return null
}

function inlineNodes(text: string, prefix: string): ReactNode[] {
  const nodes: ReactNode[] = []
  let buffer = ''
  let count = 0
  const push = (node: ReactNode) => {
    if (buffer) {
      nodes.push(buffer)
      buffer = ''
    }
    nodes.push(node)
  }
  let index = 0
  while (index < text.length) {
    const character = text[index]
    if (character === '【') {
      const end = text.indexOf('】', index + 1)
      if (end > index + 1) {
        push(
          <strong key={`${prefix}-n${count++}`} className="ai-node-name">
            {text.slice(index, end + 1)}
          </strong>,
        )
        index = end + 1
        continue
      }
    }
    if (character === '`') {
      const end = text.indexOf('`', index + 1)
      if (end > index + 1) {
        push(
          <code key={`${prefix}-c${count++}`} className="ai-md-inline-code">
            {text.slice(index + 1, end)}
          </code>,
        )
        index = end + 1
        continue
      }
    }
    if (text.startsWith('**', index) || text.startsWith('__', index)) {
      const marker = text.slice(index, index + 2)
      const end = text.indexOf(marker, index + 2)
      if (end > index + 2) {
        push(
          <strong key={`${prefix}-s${count++}`}>
            {inlineNodes(text.slice(index + 2, end), `${prefix}-s${count}`)}
          </strong>,
        )
        index = end + 2
        continue
      }
    }
    if (text.startsWith('~~', index)) {
      const end = text.indexOf('~~', index + 2)
      if (end > index + 2) {
        push(
          <del key={`${prefix}-d${count++}`}>
            {inlineNodes(text.slice(index + 2, end), `${prefix}-d${count}`)}
          </del>,
        )
        index = end + 2
        continue
      }
    }
    if (character === '*' || character === '_') {
      const previous = index > 0 ? text[index - 1] : ''
      if (character === '_' && /[A-Za-z0-9]/.test(previous)) {
        buffer += character
        index++
        continue
      }
      if (text[index + 1] && !/\s/.test(text[index + 1])) {
        const end = text.indexOf(character, index + 1)
        if (end > index + 1 && text[end - 1] !== ' ') {
          push(
            <em key={`${prefix}-e${count++}`}>
              {inlineNodes(text.slice(index + 1, end), `${prefix}-e${count}`)}
            </em>,
          )
          index = end + 1
          continue
        }
      }
    }
    if (character === '[') {
      const match = /^\[([^\]\n]+)\]\(([^)\s]+)\)/.exec(text.slice(index))
      if (match) {
        const href = safeHref(match[2])
        if (href)
          push(
            <a key={`${prefix}-a${count++}`} href={href} target="_blank" rel="noopener noreferrer">
              {inlineNodes(match[1], `${prefix}-a${count}`)}
            </a>,
          )
        else push(match[1])
        index += match[0].length
        continue
      }
    }
    buffer += character
    index++
  }
  if (buffer) nodes.push(buffer)
  return nodes
}

function leadingSpaces(line: string): number {
  return line.match(/^\s*/)?.[0].length ?? 0
}

function splitTableRow(line: string): string[] {
  let text = line.trim()
  if (text.startsWith('|')) text = text.slice(1)
  if (text.endsWith('|')) text = text.slice(0, -1)
  return text.split('|').map((cell) => cell.trim())
}

function isTableDivider(line: string): boolean {
  if (!line.includes('|')) return false
  const cells = splitTableRow(line)
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell))
}

function startsBlock(line: string): boolean {
  return (
    /^\s{0,3}(```+|~~~+)/.test(line) ||
    /^\s{0,3}#{1,6}\s+/.test(line) ||
    /^\s{0,3}>\s?/.test(line) ||
    /^\s{0,3}([-+*]|\d+[.)])\s+/.test(line) ||
    /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)
  )
}

function parseList(
  lines: string[],
  start: number,
  prefix: string,
): { node: ReactNode; next: number } | null {
  const first = /^(\s*)([-+*]|\d+[.)])\s+/.exec(lines[start])
  if (!first) return null
  const baseIndent = first[1].length
  const ordered = /\d/.test(first[2])
  const items: string[][] = []
  let current: string[] | null = null
  let index = start
  while (index < lines.length) {
    const line = lines[index]
    if (!line.trim()) {
      const next = lines[index + 1] ?? ''
      const nextItem = /^(\s*)([-+*]|\d+[.)])\s+/.exec(next)
      if (
        next.trim() &&
        (leadingSpaces(next) > baseIndent || (nextItem && nextItem[1].length === baseIndent))
      ) {
        current?.push('')
        index++
        continue
      }
      index++
      break
    }
    const match = /^(\s*)([-+*]|\d+[.)])\s+(.*)$/.exec(line)
    if (match && match[1].length === baseIndent) {
      if (current) items.push(current)
      current = [match[3]]
      index++
      continue
    }
    if (leadingSpaces(line) > baseIndent && current) {
      current.push(line.slice(baseIndent))
      index++
      continue
    }
    break
  }
  if (current) items.push(current)
  if (!items.length) return null
  const children = items.map((item, itemIndex) => (
    <li key={`${prefix}-li${itemIndex}`}>
      {blockNodes(item.join('\n'), `${prefix}-li${itemIndex}`)}
    </li>
  ))
  return {
    node: ordered ? (
      <ol key={`${prefix}-ol`} className="ai-md-list">
        {children}
      </ol>
    ) : (
      <ul key={`${prefix}-ul`} className="ai-md-list">
        {children}
      </ul>
    ),
    next: index,
  }
}

function blockNodes(text: string, prefix: string): ReactNode[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const blocks: ReactNode[] = []
  let index = 0
  let blockIndex = 0
  const nextKey = (kind: string) => `${prefix}-${kind}${blockIndex++}`
  while (index < lines.length) {
    const line = lines[index]
    if (!line.trim()) {
      index++
      continue
    }
    const fence = /^\s{0,3}(```+|~~~+)\s*([\w.+#-]*)\s*$/.exec(line)
    if (fence) {
      const marker = fence[1]
      const code: string[] = []
      index++
      while (index < lines.length && !lines[index].trim().startsWith(marker)) {
        code.push(lines[index])
        index++
      }
      if (index < lines.length) index++
      blocks.push(
        <pre key={nextKey('pre')} className="ai-md-pre">
          <code className={fence[2] ? `language-${fence[2]}` : undefined}>{code.join('\n')}</code>
        </pre>,
      )
      continue
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line)
    if (heading) {
      const level = heading[1].length
      const content = inlineNodes(heading[2], `${prefix}-h${blockIndex}`)
      const key = nextKey('h')
      switch (level) {
        case 1:
          blocks.push(<h1 key={key}>{content}</h1>)
          break
        case 2:
          blocks.push(<h2 key={key}>{content}</h2>)
          break
        case 3:
          blocks.push(<h3 key={key}>{content}</h3>)
          break
        case 4:
          blocks.push(<h4 key={key}>{content}</h4>)
          break
        case 5:
          blocks.push(<h5 key={key}>{content}</h5>)
          break
        default:
          blocks.push(<h6 key={key}>{content}</h6>)
      }
      index++
      continue
    }
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      blocks.push(<hr key={nextKey('hr')} />)
      index++
      continue
    }
    if (/^\s{0,3}>\s?/.test(line)) {
      const quoted: string[] = []
      while (index < lines.length && /^\s{0,3}>\s?/.test(lines[index])) {
        quoted.push(lines[index].replace(/^\s{0,3}>\s?/, ''))
        index++
      }
      blocks.push(
        <blockquote key={nextKey('quote')}>
          {blockNodes(quoted.join('\n'), `${prefix}-quote${blockIndex}`)}
        </blockquote>,
      )
      continue
    }
    if (line.includes('|') && index + 1 < lines.length && isTableDivider(lines[index + 1])) {
      const headers = splitTableRow(line)
      const rows: string[][] = []
      index += 2
      while (index < lines.length && lines[index].trim() && lines[index].includes('|')) {
        rows.push(splitTableRow(lines[index]))
        index++
      }
      blocks.push(
        <div key={nextKey('table')} className="ai-md-table-wrap">
          <table>
            <thead>
              <tr>
                {headers.map((cell, cellIndex) => (
                  <th key={cellIndex}>
                    {inlineNodes(cell, `${prefix}-th${blockIndex}-${cellIndex}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {headers.map((_, cellIndex) => (
                    <td key={cellIndex}>
                      {inlineNodes(
                        row[cellIndex] ?? '',
                        `${prefix}-td${blockIndex}-${rowIndex}-${cellIndex}`,
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      )
      continue
    }
    if (/^(\s*)([-+*]|\d+[.)])\s+/.test(line)) {
      const list = parseList(lines, index, `${prefix}-list${blockIndex}`)
      if (list) {
        blocks.push(list.node)
        index = list.next
        continue
      }
    }
    const paragraph: string[] = [line]
    index++
    while (index < lines.length && lines[index].trim() && !startsBlock(lines[index])) {
      if (
        lines[index].includes('|') &&
        index + 1 < lines.length &&
        isTableDivider(lines[index + 1])
      )
        break
      paragraph.push(lines[index])
      index++
    }
    blocks.push(
      <p key={nextKey('p')}>{inlineNodes(paragraph.join('\n'), `${prefix}-p${blockIndex}`)}</p>,
    )
  }
  return blocks
}

export function AiMarkdown({ text }: { text: string }) {
  if (!text) return null
  return <div className="ai-markdown">{blockNodes(text, 'md')}</div>
}
