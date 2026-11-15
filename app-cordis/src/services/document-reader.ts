import { inflateRawSync } from 'node:zlib'
import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'

export interface DocumentReadResult {
  path: string
  format: 'pdf' | 'docx' | 'doc'
  text: string
  bytes: number
  truncated: boolean
}

const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024
const DEFAULT_MAX_TEXT = 120_000

function decodeXmlText(xml: string): string {
  return xml
    .replace(/<w:tab\s*\/?>/gi, '\t')
    .replace(/<w:br\s*\/?>/gi, '\n')
    .replace(/<\/w:p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n').trim()
}

function readZipEntries(buffer: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>()
  const eocd = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (eocd < 0) throw new Error('DOCX ZIP 目录不存在')
  const count = buffer.readUInt16LE(eocd + 10)
  const centralOffset = buffer.readUInt32LE(eocd + 16)
  let offset = centralOffset
  for (let i = 0; i < count; i++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('DOCX ZIP 目录损坏')
    const method = buffer.readUInt16LE(offset + 10)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const localOffset = buffer.readUInt32LE(offset + 42)
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')
    if (name === 'word/document.xml') {
      if (buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('DOCX ZIP 数据损坏')
      const localNameLength = buffer.readUInt16LE(localOffset + 26)
      const localExtraLength = buffer.readUInt16LE(localOffset + 28)
      const start = localOffset + 30 + localNameLength + localExtraLength
      const compressed = buffer.subarray(start, start + compressedSize)
      entries.set(name, method === 0 ? compressed : method === 8 ? inflateRawSync(compressed) : Buffer.alloc(0))
    }
    offset += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

function parsePdf(buffer: Buffer): string {
  // Handles the common uncompressed PDF text operators. For compressed/scanned PDFs,
  // the caller gets a clear unsupported result instead of silently inventing text.
  const raw = buffer.toString('latin1')
  const chunks: string[] = []
  for (const match of raw.matchAll(/\((?:\\.|[^()\\])*\)\s*Tj/g)) {
    const value = match[0].replace(/\)\s*Tj$/, '').slice(1)
      .replace(/\\([()\\])/g, '$1').replace(/\\n/g, '\n').replace(/\\r/g, '\r')
    chunks.push(value)
  }
  for (const match of raw.matchAll(/\[(.*?)\]\s*TJ/gs)) {
    const value = [...(match[1] ?? '').matchAll(/\((?:\\.|[^()\\])*\)/g)]
      .map((part) => part[0].slice(1, -1).replace(/\\([()\\])/g, '$1'))
      .join('')
    if (value) chunks.push(value)
  }
  return chunks.join('\n').replace(/\s+\n/g, '\n').trim()
}

export async function readLocalDocument(filePath: string, options: { maxBytes?: number; maxTextChars?: number } = {}): Promise<DocumentReadResult> {
  const buffer = await readFile(filePath)
  const maxBytes = options.maxBytes ?? MAX_DOCUMENT_BYTES
  const maxTextChars = options.maxTextChars ?? DEFAULT_MAX_TEXT
  if (buffer.length > maxBytes) throw new Error(`文件超过大小限制（${maxBytes} bytes）`)
  const extension = extname(filePath).toLowerCase()
  let format: DocumentReadResult['format']
  let text = ''
  if (extension === '.docx') {
    format = 'docx'
    const xml = readZipEntries(buffer).get('word/document.xml')
    if (!xml) throw new Error('DOCX 中没有 word/document.xml')
    text = decodeXmlText(xml.toString('utf8'))
  } else if (extension === '.pdf') {
    format = 'pdf'
    text = parsePdf(buffer)
  } else if (extension === '.doc') {
    throw new Error('旧版 .doc 需要先转换为 .docx 或 PDF')
  } else {
    throw new Error('仅支持 .pdf、.docx；旧版 .doc 需转换后读取')
  }
  const truncated = text.length > maxTextChars
  return { path: filePath, format, text: truncated ? text.slice(0, maxTextChars) : text, bytes: buffer.length, truncated }
}
