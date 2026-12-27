// 多帧 zstd（DSH 会话日志的实际格式）解压与归档解析的回归测试。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { decompressZstdAllFrames, scanZstdFrames } from '../scripts/zstd-frames.mjs'
import { parseSession, renderThinking } from '../scripts/export-archive.mjs'

test('多帧 zstd 逐帧解压：拼出所有帧的明文', () => {
  const framesText = ['line1\n', 'line2\n', 'line3\n']
  const multi = Buffer.concat(framesText.map((t) => zstdCompressSync(Buffer.from(t))))
  assert.equal(scanZstdFrames(multi).length, 3)
  assert.equal(decompressZstdAllFrames(multi).toString('utf8'), framesText.join(''))
})

test('单帧 zstd 照常解压', () => {
  const one = zstdCompressSync(Buffer.from('a\nb\n'))
  assert.equal(scanZstdFrames(one).length, 1)
  assert.equal(decompressZstdAllFrames(one).toString('utf8'), 'a\nb\n')
})

test('parseSession 读多帧 zstd 会话日志：真实用户消息、助手正文与思考链都解析出来', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zstd-arch-'))
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  const events = [
    { type: 'session', seq: 0, time: 1000, id: 'session-test-1', createdAt: 1000, cwd: '/tmp/x' },
    { type: 'session/title', seq: 1, time: 1001, data: { title: '标题一' } },
    { type: 'session/title', seq: 2, time: 1002, data: { title: '标题二' } },
    { type: 'request/header', seq: 3, time: 1003, data: { header: { config: { provider: 'token-plan', model: 'm1' } } } },
    { type: 'user/message', seq: 4, time: 2000, data: { content: [{ type: 'text', text: '用户真消息' }], source: { kind: 'user' } } },
    { type: 'user/message', seq: 5, time: 2001, data: { content: [{ type: 'text', text: '<system-reminder>注入' }], source: { kind: 'runtime-context' } } },
    { type: 'assistant/message', seq: 6, time: 3000, data: { message: { content: [{ type: 'reasoning', text: '思考内容' }, { type: 'text', text: '助手回复' }] } } },
  ]
  fs.writeFileSync(file, Buffer.concat(events.map((e) => zstdCompressSync(Buffer.from(JSON.stringify(e) + '\n')))))
  try {
    const s = parseSession(file)
    assert.equal(s.title, '标题二')
    assert.equal(s.messages.length, 2)
    assert.equal(s.messages[0].text, '用户真消息')
    assert.equal(s.messages[1].text, '助手回复')
    assert.equal(s.turns.length, 1)
    assert.equal(s.turns[0].thinkings[0].text, '思考内容')
    assert.deepEqual(s.models, ['token-plan/m1'])
    const th = renderThinking(s)
    assert.ok(th.includes('用户真消息') && th.includes('思考内容'))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
