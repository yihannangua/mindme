import { DOMParser } from '@xmldom/xmldom'
import { strFromU8, unzipSync } from 'fflate'
import { AI_LIMITS, type AiAttachment } from '../../shared/ai'

/** 本地验收时 file input 的 accept 文案：图片、Markdown/文本、Word、Excel。 */
export const ATTACHMENT_ACCEPT =
  '.png,.jpg,.jpeg,.webp,.gif,.md,.markdown,.txt,.csv,.docx,.xlsx,image/png,image/jpeg,image/webp,image/gif,text/markdown,text/plain,text/csv,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
}
const TEXT_EXTENSIONS = new Set(['md', 'markdown', 'txt', 'csv'])
const OFFICE_MAX_XML_BYTES = 20 * 1024 * 1024

type XmlDocumentLike = NonNullable<ReturnType<DOMParser['parseFromString']>>
type XmlElementLike = NonNullable<XmlDocumentLike['documentElement']>
type XmlDocumentWithRoot = XmlDocumentLike & { documentElement: XmlElementLike }

function parseXml(xml: string, label: string): XmlDocumentWithRoot {
  if (!xml.trim() || /<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml))
    throw new Error(`${label} 含有不支持的 XML 声明或内容为空`)
  let invalid = false
  let doc: XmlDocumentLike
  try {
    doc = new DOMParser({
      onError: () => {
        invalid = true
      },
    }).parseFromString(xml, 'application/xml')
  } catch {
    throw new Error(`${label} 格式损坏`)
  }
  if (invalid || !doc?.documentElement) throw new Error(`${label} 格式损坏`)
  return doc as XmlDocumentWithRoot
}

function isElement(node: unknown): boolean {
  return !!node && (node as { nodeType?: number }).nodeType === 1
}

function childElements(node: XmlElementLike | undefined | null): XmlElementLike[] {
  if (!node) return []
  try {
    return Array.from(node.childNodes ?? []).filter(isElement) as unknown as XmlElementLike[]
  } catch {
    return []
  }
}

function localNameOf(node: XmlElementLike): string {
  return node.localName || node.nodeName.split(':').pop() || ''
}

function descendants(node: XmlElementLike): XmlElementLike[] {
  const out: XmlElementLike[] = []
  const visit = (current: XmlElementLike) => {
    for (const child of childElements(current)) {
      out.push(child)
      visit(child)
    }
  }
  visit(node)
  return out
}

function nodeText(node: XmlElementLike): string {
  let out = ''
  try {
    for (const child of Array.from(node.childNodes ?? [])) {
      const cursor = child as unknown as { nodeType?: number; nodeValue?: string | null }
      if (cursor.nodeType === 3) out += cursor.nodeValue ?? ''
      else if (cursor.nodeType === 1) {
        const element = child as unknown as XmlElementLike
        const name = localNameOf(element)
        if (name === 'tab') out += '\t'
        else if (name === 'br') out += '\n'
        else out += nodeText(element)
      }
    }
  } catch {
    // 无法读取的节点按空文本处理。
  }
  return out
}

function readZip(
  bytes: Uint8Array,
  wanted: (name: string) => boolean,
  label: string,
): Record<string, Uint8Array> {
  try {
    return unzipSync(bytes, {
      filter: (file) => wanted(file.name) && file.originalSize <= OFFICE_MAX_XML_BYTES,
    })
  } catch {
    throw new Error(`${label}不是有效的 .docx/.xlsx 压缩包，或文件已损坏`)
  }
}

/** 从 .docx 的 word/document.xml 提取正文段落（含表格内段落）。 */
export function extractDocxText(bytes: Uint8Array): string {
  const files = readZip(bytes, (name) => name === 'word/document.xml', 'Word 文档')
  const entry = files['word/document.xml']
  if (!entry) throw new Error('Word 文档过大或缺少可读取的正文（需为 .docx 格式）')
  const doc = parseXml(strFromU8(entry), 'Word 文档')
  const paragraphs = descendants(doc.documentElement).filter(
    (element) => localNameOf(element) === 'p',
  )
  const lines = paragraphs
    .map((paragraph) => nodeText(paragraph).replace(/\s+$/g, ''))
    .filter((line) => line.trim())
  const text = lines.join('\n').trim()
  if (!text) throw new Error('Word 文档中没有可提取的文字')
  if (text.length > AI_LIMITS.attachmentTextChars)
    throw new Error(`Word 文档文字超过 ${AI_LIMITS.attachmentTextChars} 个字符上限，请裁剪后重试`)
  return text
}

function columnIndexFromRef(ref: string): number | null {
  const match = /^([A-Z]+)/.exec(ref.toUpperCase())
  if (!match) return null
  let index = 0
  for (const letter of match[1]) index = index * 26 + (letter.charCodeAt(0) - 64)
  return index - 1
}

/** 从 .xlsx 提取共享字符串与各工作表为 TSV 文本。 */
export function extractXlsxText(bytes: Uint8Array): string {
  const files = readZip(
    bytes,
    (name) =>
      name === 'xl/sharedStrings.xml' ||
      name === 'xl/workbook.xml' ||
      /^xl\/worksheets\/sheet\d+\.xml$/.test(name),
    'Excel 文档',
  )
  let shared: string[] = []
  if (files['xl/sharedStrings.xml']) {
    const sharedDoc = parseXml(strFromU8(files['xl/sharedStrings.xml']), 'Excel 共享字符串')
    shared = descendants(sharedDoc.documentElement)
      .filter((element) => localNameOf(element) === 'si')
      .map((item) => nodeText(item))
  }
  let sheetNames: string[] = []
  if (files['xl/workbook.xml']) {
    const workbook = parseXml(strFromU8(files['xl/workbook.xml']), 'Excel 工作簿')
    sheetNames = descendants(workbook.documentElement)
      .filter((element) => localNameOf(element) === 'sheet')
      .map((sheet) => sheet.getAttribute('name') || '')
  }
  const sheetFiles = Object.keys(files)
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
    .sort((left, right) => {
      const a = Number(/sheet(\d+)\.xml$/.exec(left)?.[1] ?? 0)
      const b = Number(/sheet(\d+)\.xml$/.exec(right)?.[1] ?? 0)
      return a - b
    })
  if (!sheetFiles.length) throw new Error('Excel 文档中没有可读取的工作表（需为 .xlsx 格式）')
  const blocks: string[] = []
  let total = 0
  for (let sheetIndex = 0; sheetIndex < sheetFiles.length; sheetIndex++) {
    const sheetDoc = parseXml(strFromU8(files[sheetFiles[sheetIndex]]), 'Excel 工作表')
    const lines: string[] = []
    for (const row of descendants(sheetDoc.documentElement).filter(
      (element) => localNameOf(element) === 'row',
    )) {
      const values: string[] = []
      let nextIndex = 0
      for (const cell of childElements(row).filter((element) => localNameOf(element) === 'c')) {
        const ref = cell.getAttribute('r') || ''
        const column = columnIndexFromRef(ref)
        const index = column ?? nextIndex
        nextIndex = index + 1
        const type = cell.getAttribute('t') || ''
        const children = childElements(cell)
        const valueNode = children.find((child) => localNameOf(child) === 'v')
        let value = valueNode?.textContent ?? ''
        if (type === 's') value = shared[Number(value)] ?? ''
        else if (type === 'inlineStr') {
          const inline = children.find((child) => localNameOf(child) === 'is')
          value = inline ? nodeText(inline) : ''
        } else if (type === 'b') value = value === '1' ? 'TRUE' : 'FALSE'
        values[index] = value
      }
      const line = Array.from(values, (value) => value ?? '')
        .join('\t')
        .replace(/\t+$/g, '')
      if (line.trim()) lines.push(line)
      if (lines.length % 100 === 0) {
        total = blocks.reduce((sum, block) => sum + block.length, 0) + lines.join('\n').length
        if (total > AI_LIMITS.attachmentTextChars)
          throw new Error(
            `Excel 文档文字超过 ${AI_LIMITS.attachmentTextChars} 个字符上限，请裁剪后重试`,
          )
      }
    }
    const name = sheetNames[sheetIndex] || `工作表 ${sheetIndex + 1}`
    blocks.push(`【${name}】\n${lines.join('\n')}`)
  }
  const text = blocks.join('\n\n').trim()
  if (!text) throw new Error('Excel 文档中没有可提取的文字')
  if (text.length > AI_LIMITS.attachmentTextChars)
    throw new Error(`Excel 文档文字超过 ${AI_LIMITS.attachmentTextChars} 个字符上限，请裁剪后重试`)
  return text
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
  return btoa(binary)
}

/**
 * 将用户选择的文件转换为可随消息发送的 AiAttachment：
 * 图片 → data URL；md/txt/csv → 文本；docx/xlsx → 提取后的文字。
 */
export async function parseAttachmentFile(file: File): Promise<AiAttachment> {
  const name = (file.name || '').trim()
  if (!name || name.length > 120) throw new Error('附件名称过长或为空')
  const extension = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : ''
  const bytes = file.size
  const imageExtension = IMAGE_MIME[extension]
    ? extension
    : Object.keys(IMAGE_MIME).find((key) => IMAGE_MIME[key] === (file.type || '').toLowerCase())
  if (imageExtension) {
    if (bytes < 1 || bytes > AI_LIMITS.attachmentImageBytes)
      throw new Error(
        `单张图片不能超过 ${Math.floor(AI_LIMITS.attachmentImageBytes / (1024 * 1024))} MiB`,
      )
    const base64 = bytesToBase64(new Uint8Array(await file.arrayBuffer()))
    if (!base64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw new Error('图片内容无法读取')
    return {
      name,
      kind: 'image',
      mime: IMAGE_MIME[imageExtension],
      data: `data:${IMAGE_MIME[imageExtension]};base64,${base64}`,
      bytes,
    }
  }
  if (extension === 'doc' || extension === 'xls')
    throw new Error('暂不支持旧版 .doc/.xls，请另存为 .docx/.xlsx 后重试')
  if (extension === 'docx' || extension === 'xlsx') {
    if (bytes > AI_LIMITS.attachmentOfficeBytes)
      throw new Error(
        `${extension === 'docx' ? 'Word' : 'Excel'} 文件不能超过 ${Math.floor(AI_LIMITS.attachmentOfficeBytes / (1024 * 1024))} MiB`,
      )
    const data = new Uint8Array(await file.arrayBuffer())
    const text = extension === 'docx' ? extractDocxText(data) : extractXlsxText(data)
    return { name, kind: 'text', mime: file.type || 'application/octet-stream', data: text, bytes }
  }
  if (TEXT_EXTENSIONS.has(extension)) {
    if (bytes > 2 * 1024 * 1024) throw new Error('文本附件不能超过 2 MiB，请裁剪后重试')
    const data = await file.text()
    if (!data.trim()) throw new Error('附件内容为空')
    if (data.length > AI_LIMITS.attachmentTextChars)
      throw new Error(`文本附件超过 ${AI_LIMITS.attachmentTextChars} 个字符上限，请裁剪后重试`)
    return {
      name,
      kind: 'text',
      mime:
        extension === 'csv'
          ? 'text/csv'
          : extension === 'md' || extension === 'markdown'
            ? 'text/markdown'
            : 'text/plain',
      data,
      bytes,
    }
  }
  throw new Error(
    '不支持的文件类型。支持图片（PNG/JPEG/GIF/WebP）、Markdown/文本/CSV、Word（.docx）、Excel（.xlsx）',
  )
}

export function attachmentKindLabel(attachment: Pick<AiAttachment, 'kind' | 'mime'>): string {
  if (attachment.kind === 'image') return '图片'
  if (attachment.mime.includes('word')) return 'Word'
  if (attachment.mime.includes('sheet') || attachment.mime.includes('excel')) return 'Excel'
  return '文本'
}

function attachmentImageBytes(attachment: AiAttachment): number {
  if (attachment.bytes !== undefined) return attachment.bytes
  const comma = attachment.data.indexOf(',')
  return Math.max(0, Math.floor(((attachment.data.length - comma - 1) * 3) / 4))
}

/** 校验当前待发送附件合计是否超过共享限额；返回用户可读错误。 */
export function attachmentLimitError(attachments: AiAttachment[]): string | null {
  if (attachments.length > AI_LIMITS.attachments)
    return `一次对话最多添加 ${AI_LIMITS.attachments} 个附件。`
  const textChars = attachments
    .filter((attachment) => attachment.kind === 'text')
    .reduce((sum, attachment) => sum + attachment.data.length, 0)
  if (textChars > AI_LIMITS.attachmentTextTotalChars)
    return `文本附件合计不能超过 ${AI_LIMITS.attachmentTextTotalChars} 个字符。`
  const images = attachments.filter((attachment) => attachment.kind === 'image')
  if (images.length > AI_LIMITS.attachmentImageCount)
    return `一次对话最多添加 ${AI_LIMITS.attachmentImageCount} 张图片。`
  const imageBytes = images.reduce((sum, attachment) => sum + attachmentImageBytes(attachment), 0)
  if (imageBytes > AI_LIMITS.attachmentImageTotalBytes)
    return `图片附件合计不能超过 ${Math.floor(AI_LIMITS.attachmentImageTotalBytes / (1024 * 1024))} MiB。`
  return null
}
