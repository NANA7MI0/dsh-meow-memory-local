// 多帧 zstd 容器解码（与 src/migrate-v0.ts 的 scanFrames / decompressAllFrames 同源语义）。
// 为什么需要：DSH 的 session.v4.jsonl.zstd 是多帧容器（每帧一段事件）；部分 Node 版本的
// zstdDecompressSync 只解第一帧，于是解析不到任何消息。按帧边界逐帧解压才稳。
import { zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 0xFD2FB528

export function scanZstdFrames(buf) {
  const frames = []
  let offset = 0
  while (offset < buf.length) {
    const start = offset
    if (buf.length - offset < 4) throw new Error('torn frame header')
    if (buf.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error('invalid frame magic at byte ' + offset)
    offset += 4
    if (offset === buf.length) throw new Error('torn frame after magic')
    const descriptor = buf.readUInt8(offset)
    offset += 1
    if ((descriptor & 24) !== 0) throw new Error('reserved frame-header bit')
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buf.length - offset < remainingHeaderBytes) throw new Error('torn frame header fields')
    offset += remainingHeaderBytes
    for (;;) {
      if (buf.length - offset < 3) throw new Error('torn block header')
      const blockHeader = buf.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) throw new Error('reserved block type')
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buf.length - offset < payloadBytes) throw new Error('torn block payload')
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buf.length - offset < 4) throw new Error('torn checksum')
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return frames
}

/** 逐帧解压整个容器，返回拼接明文；帧扫描失败时退回整段解压。 */
export function decompressZstdAllFrames(buf) {
  try {
    const frames = scanZstdFrames(buf)
    const parts = []
    for (const f of frames) parts.push(zstdDecompressSync(buf.subarray(f.start, f.end)))
    return Buffer.concat(parts)
  } catch {
    return zstdDecompressSync(buf)
  }
}
