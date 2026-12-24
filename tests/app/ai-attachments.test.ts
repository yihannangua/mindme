import { describe, expect, it } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import {
  attachmentKindLabel,
  extractDocxText,
  extractXlsxText,
  parseAttachmentFile,
} from '../../src/ai/attachments'

function zip(files: Record<string, string>): Uint8Array {
  return zipSync(
    Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)])),
  )
}

const wordDocument = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>预算说明</w:t></w:r></w:p>
    <w:p><w:r><w:t>差旅</w:t><w:tab/><w:t>1200 元</w:t></w:r></w:p>
  </w:body>
</w:document>`

const workbook = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="预算表" sheetId="1" r:id="rId1"/></sheets>
</workbook>`

const sharedStrings = `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <si><t>项目</t></si><si><t>金额</t></si>
</sst>`

const sheet1 = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>差旅</t></is></c><c r="B2"><v>1200</v></c></row>
    <row r="3"><c r="C3" t="b"><v>1</v></c></row>
  </sheetData>
</worksheet>`

const pngBase64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

describe('内置 Agent 附件解析', () => {
  it('解析 .docx 段落、文字与制表符', () => {
    const text = extractDocxText(zip({ 'word/document.xml': wordDocument }))
    expect(text).toContain('预算说明')
    expect(text).toContain('差旅\t1200 元')
  })

  it('解析 .xlsx 的共享字符串、内联字符串、数字与布尔', () => {
    const text = extractXlsxText(
      zip({
        'xl/workbook.xml': workbook,
        'xl/sharedStrings.xml': sharedStrings,
        'xl/worksheets/sheet1.xml': sheet1,
      }),
    )
    expect(text).toContain('【预算表】')
    expect(text).toContain('项目\t金额')
    expect(text).toContain('差旅\t1200')
    expect(text).toContain('TRUE')
  })

  it('损坏的 Office 文件给出可读错误', () => {
    expect(() => extractDocxText(new Uint8Array([1, 2, 3]))).toThrow('不是有效的')
    expect(() => extractXlsxText(strToU8('not a zip'))).toThrow('不是有效的')
    expect(() => extractDocxText(zip({ 'word/styles.xml': '<x/>' }))).toThrow('缺少可读取的正文')
  })

  it('Markdown 文本直读为 text 附件', async () => {
    const attachment = await parseAttachmentFile(
      new File(['## 预算\n- 差旅 1200'], '预算.md', { type: 'text/markdown' }),
    )
    expect(attachment).toMatchObject({ name: '预算.md', kind: 'text', mime: 'text/markdown' })
    expect(attachment.data).toContain('## 预算')
    expect(attachment.bytes).toBeGreaterThan(0)
  })

  it('图片转为 data URL，并标记类型', async () => {
    const attachment = await parseAttachmentFile(
      new File([Uint8Array.from(Buffer.from(pngBase64, 'base64'))], '截图.png', {
        type: 'image/png',
      }),
    )
    expect(attachment.kind).toBe('image')
    expect(attachment.mime).toBe('image/png')
    expect(attachment.data).toBe(`data:image/png;base64,${pngBase64}`)
    expect(attachmentKindLabel(attachment)).toBe('图片')
  })

  it('拒绝旧版 .doc/.xls、不支持的扩展名与空文本', async () => {
    await expect(
      parseAttachmentFile(new File(['x'], '旧文档.doc', { type: 'application/msword' })),
    ).rejects.toThrow('.doc/.xls')
    await expect(
      parseAttachmentFile(new File(['x'], '程序.exe', { type: 'application/octet-stream' })),
    ).rejects.toThrow('不支持的文件类型')
    await expect(
      parseAttachmentFile(new File(['   '], '空.txt', { type: 'text/plain' })),
    ).rejects.toThrow('内容为空')
  })
})
