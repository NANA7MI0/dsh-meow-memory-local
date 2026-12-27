#!/usr/bin/env node
// 会话归档导出（从 dsh-soul 的 archive.js 移植；独立脚本：不 import 宿主/插件模块，避免 peer 依赖）。
// 产出两份：<outDir>/<日期>_<标题>.md（正文：User / Assistant）与 <outDir>/<日期>_<标题>.thinking.md（真实用户消息 + 其后的 reasoning 原文）。
// 用法：node scripts/export-archive.mjs [--full] [--since-days N] [--out-dir D] [--sessions-dir D]
//                                   [--home H] [--json] [--dry] [--auto]
//   --home  meow 全局数据目录（写 archive-state.json；缺省走 env MEOW_MEMORY_HOME > 指针 > ~/.dsh-meow）
//   --auto  自动触发（与手动参数一致；保留占位，便于日志区分）
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { decompressZstdAllFrames } from './zstd-frames.mjs'

const argv = process.argv.slice(2)
const flag = (f) => argv.includes(f)
const opt = (f) => { const i = argv.indexOf(f); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined }
const asJson = flag('--json')
const dry = flag('--dry')
const full = flag('--full')
const sinceDays = Number(opt('--since-days') || 0)
const dshHome = String(process.env.DSH_HOME || '').trim() || path.join(os.homedir(), '.dsh')
const sessionsDir = opt('--sessions-dir') || String(process.env.MEOW_SESSIONS_DIR || '').trim() || path.join(dshHome, 'sessions')
const outDir = opt('--out-dir') || String(process.env.MEOW_ARCHIVE_DIR || '').trim() || String(process.env.SOUL_ARCHIVE_DIR || '').trim() || path.join(dshHome, 'sessions-export', 'dsh')
function meowHome() {
  const explicit = opt('--home')
  if (explicit) return explicit
  const env = String(process.env.MEOW_MEMORY_HOME || '').trim()
  if (env) return env
  try {
    const p = JSON.parse(fs.readFileSync(path.join(dshHome, 'storages', 'meow-memory-home.json'), 'utf8'))
    if (p && typeof p.homeDir === 'string' && p.homeDir.trim()) return p.homeDir.trim()
  } catch { /* no pointer */ }
  return path.join(os.homedir(), '.dsh-meow')
}
const statePath = path.join(meowHome(), 'archive-state.json')
function readState() { try { const v = JSON.parse(fs.readFileSync(statePath, 'utf8')); return v && typeof v === 'object' ? v : {} } catch { return {} } }
function writeState(patch) {
  if (dry) return
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true })
    const next = { ...readState(), ...patch }
    const tmp = statePath + '.tmp-' + process.pid
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2))
    fs.renameSync(tmp, statePath)
  } catch { /* 状态写不进不影响归档 */ }
}

function pickGeneration(dir) {
  let best = null
  for (const name of fs.readdirSync(dir)) {
    const m = /^session(?:\.v([1-9][0-9]*))?\.jsonl(?:\.zstd)?$/.exec(name)
    if (!m) continue
    const ver = m[1] ? Number(m[1]) : 0
    const fullPath = path.join(dir, name)
    const st = fs.statSync(fullPath)
    if (!best || ver > best.ver || (ver === best.ver && st.mtimeMs > best.mtimeMs)) best = { file: fullPath, ver, mtimeMs: st.mtimeMs }
  }
  return best
}
function readText(file) { const buf = fs.readFileSync(file); return file.endsWith('.zstd') ? decompressZstdAllFrames(buf).toString('utf8') : buf.toString('utf8') }
function contentText(content) {
  if (!Array.isArray(content)) return ''
  return content.filter((c) => c && c.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n').trim()
}
function stamp(ms) { const d = new Date(ms); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') }
function localDate(ms) { const d = new Date(ms); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') }
function writeAtomic(file, content) { const tmp = file + '.tmp-' + process.pid; fs.writeFileSync(tmp, content); fs.renameSync(tmp, file) }
function dayKey(ms) { const d = new Date(ms); return d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') }
function safeName(title) { return String(title || '未命名').replace(/[\\/:*?"<>|\n\r\t]/g, '_').replace(/\s+/g, '_').slice(0, 40) }

export function parseSession(file) {
  const lines = readText(file).split('\n').filter(Boolean)
  let head = null, title = ''
  const messages = [], turns = [], models = new Set()
  let currentTurn = null
  for (const line of lines) {
    let ev; try { ev = JSON.parse(line) } catch { continue }
    if (ev.type === 'session') { head = ev; continue }
    if (ev.type === 'session/title') { const nt = ev.data?.title; if (typeof nt === 'string' && nt) title = nt; continue }
    if (ev.type === 'request/header') {
      const h = ev.data?.header?.config
      const m = h?.model || ev.data?.model || ev.data?.modelId
      if (m) models.add(h?.provider ? String(h.provider) + '/' + String(m) : String(m))
      continue
    }
    if (ev.type === 'user/message') {
      const text = contentText(ev.data?.content)
      const src = ev.data?.source ?? ev.data?.message?.source
      const kind = (src && typeof src.kind === 'string' && src.kind) ? src.kind : 'user'
      // 归档只保留真实用户消息（注入的 runtime-context / skill-catalog / 记忆快照等不算 User）
      if (text && kind === 'user') { messages.push({ role: 'user', time: ev.time, text }); currentTurn = { time: ev.time, text, thinkings: [] }; turns.push(currentTurn) }
      continue
    }
    if (ev.type === 'assistant/message') {
      const c = ev.data?.message?.content
      const text = contentText(c)
      if (text) messages.push({ role: 'assistant', time: ev.time, text })
      if (Array.isArray(c)) {
        for (const b of c) {
          if (b && b.type === 'reasoning' && typeof b.text === 'string' && b.text.trim() && currentTurn) currentTurn.thinkings.push({ time: ev.time, text: b.text })
        }
      }
      continue
    }
  }
  if (!head) return null
  return { id: head.id, title: title || '未命名', createdAt: head.createdAt || (messages[0]?.time ?? Date.now()), cwd: head.cwd || '', preset: head.agentPreset || '', messages, models: [...models], turns }
}
export function renderMarkdown(session) {
  const L = ['---', 'source: dsh', 'session_id: ' + JSON.stringify(session.id), 'title: ' + JSON.stringify(session.title), 'date: ' + JSON.stringify(localDate(session.createdAt)), 'message_count: ' + session.messages.length, 'project_directory: ' + JSON.stringify(session.cwd), 'agent_preset: ' + JSON.stringify(session.preset), 'models_used: ' + JSON.stringify(session.models), '---', '', '# ' + session.title, '']
  for (const m of session.messages) { L.push('## ' + (m.role === 'user' ? 'User' : 'Assistant') + ' [' + stamp(m.time) + ']'); L.push(''); L.push(m.text); L.push('') }
  return L.join('\n')
}
export function renderThinking(session) {
  const thinkCount = session.turns.reduce((n, t) => n + t.thinkings.length, 0)
  const L = ['---', 'source: dsh', 'session_id: ' + JSON.stringify(session.id), 'title: ' + JSON.stringify(session.title), 'date: ' + JSON.stringify(localDate(session.createdAt)), 'kind: thinking', 'user_message_count: ' + session.turns.length, 'thinking_count: ' + thinkCount, '---', '', '# ' + session.title + '（思考链）', '']
  if (session.turns.length === 0 || thinkCount === 0) L.push('（本会话没有可提取的思考链）', '')
  for (const t of session.turns) {
    L.push('## User [' + stamp(t.time) + ']'); L.push(''); L.push(t.text); L.push('')
    for (const th of t.thinkings) { L.push('### 思考 [' + stamp(th.time) + ']'); L.push(''); L.push(th.text); L.push('') }
  }
  return L.join('\n')
}

export function exportAll(opts = {}) {
  const sDir = opts.sessionsDir || sessionsDir, oDir = opts.outDir || outDir
  const sinceMs = opts.sinceDays ? Date.now() - opts.sinceDays * 86400000 : 0
  const result = { exported: 0, thinkingFiles: 0, skipped: 0, failed: 0, removedDuplicates: 0, files: [], errors: [] }
  if (!fs.existsSync(sDir)) throw new Error('会话目录不存在: ' + sDir)
  fs.mkdirSync(oDir, { recursive: true })
  const allExisting = new Map()
  for (const f of fs.readdirSync(oDir)) {
    if (!f.endsWith('.md') || f.endsWith('.thinking.md')) continue
    const fp = path.join(oDir, f)
    try {
      const head = fs.readFileSync(fp, 'utf8').slice(0, 2000)
      const m = /session_id:\s*"([^"]+)"/.exec(head)
      if (!m) continue
      const st = fs.statSync(fp)
      const list = allExisting.get(m[1]) || []
      list.push({ name: f, mtimeMs: st.mtimeMs })
      allExisting.set(m[1], list)
    } catch { /* skip */ }
  }
  // 同一 session_id 只保留 mtime 最新的一份（多份时旧的清掉 + 它的 thinking 文件），避免旧污染文件长期残留。
  const existing = new Map()
  let removedDuplicates = 0
  for (const [sid, list] of allExisting) {
    list.sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.name.localeCompare(b.name))
    existing.set(sid, list[0])
    for (const dup of list.slice(1)) {
      if (opts.dry) continue
      try {
        fs.unlinkSync(path.join(oDir, dup.name))
        const th = path.join(oDir, dup.name.replace(/\.md$/, '.thinking.md'))
        if (fs.existsSync(th)) fs.unlinkSync(th)
        removedDuplicates++
      } catch { /* 删不掉留着下次再清 */ }
    }
  }
  const usedNames = new Set([...existing.values()].map((x) => x.name))
  const roots = fs.readdirSync(sDir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.'))
  for (const root of roots) {
    let entries; try { entries = fs.readdirSync(path.join(sDir, root.name), { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (!e.isDirectory() || !e.name.startsWith('session-')) continue
      const dir = path.join(sDir, root.name, e.name)
      const pick = pickGeneration(dir)
      if (!pick) { result.skipped++; continue }
      if (sinceMs && pick.mtimeMs < sinceMs) { result.skipped++; continue }
      const prev = existing.get(e.name)
      const thinkingOf = (p) => p.replace(/\.md$/, '.thinking.md')
      let target = prev ? path.join(oDir, prev.name) : null
      if (!full && prev && prev.mtimeMs >= pick.mtimeMs && fs.existsSync(thinkingOf(target))) { result.skipped++; continue }
      try {
        const session = parseSession(pick.file)
        if (!session || !session.messages.length) { result.skipped++; continue }
        if (!target) {
          const shortId = String(session.id).replace(/^session-/, '').slice(0, 8)
          const base0 = dayKey(session.createdAt) + '_' + safeName(session.title)
          let base = base0 + '.md'
          if (usedNames.has(base) || fs.existsSync(path.join(oDir, base))) base = base0 + '_' + shortId + '.md'
          let n = 1
          while (usedNames.has(base) || fs.existsSync(path.join(oDir, base))) { base = base0 + '_' + shortId + '_' + n + '.md'; n++; if (n > 50) break }
          usedNames.add(base)
          target = path.join(oDir, base)
        }
        if (!opts.dry) {
          // 原子写：先 thinking 再归档；归档最后 rename，mtime 更新即代表两份都写完整了。
          writeAtomic(thinkingOf(target), renderThinking(session))
          writeAtomic(target, renderMarkdown(session))
        }
        result.exported++; result.thinkingFiles++; result.files.push(target)
      } catch (error) {
        result.failed++
        if (result.errors.length < 5) result.errors.push(e.name + ': ' + String(error?.message || error).slice(0, 120))
      }
    }
  }
  result.removedDuplicates = removedDuplicates
  return result
}

const invokedDirectly = (() => {
  try { return fs.realpathSync(process.argv[1] || '') === fs.realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
})()
if (invokedDirectly) {
const t0 = Date.now()
try {
  const r = exportAll({ full, sinceDays, dry })
  const summary = { at: new Date().toISOString(), ms: Date.now() - t0, exported: r.exported, thinkingFiles: r.thinkingFiles, skipped: r.skipped, failed: r.failed, removedDuplicates: r.removedDuplicates, errors: r.errors }
  if (r.failed === 0) writeState({ lastAttemptAt: t0, lastArchiveAt: Date.now(), lastError: '', lastResult: summary })
  else writeState({ lastAttemptAt: t0, lastError: '归档失败 ' + r.failed + ' 个：' + (r.errors[0] || '').slice(0, 120), lastResult: summary })
  if (asJson) console.log(JSON.stringify(summary))
  else console.log('归档：导出 ' + r.exported + ' 个（思考链 ' + r.thinkingFiles + '），跳过 ' + r.skipped + '，失败 ' + r.failed + '，清重复 ' + r.removedDuplicates + '，用时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's' + (dry ? '（--dry 未写文件）' : ''))
  process.exit(r.failed > 0 && r.exported === 0 ? 1 : 0)
} catch (error) {
  writeState({ lastAttemptAt: t0, lastError: String(error?.message || error).slice(0, 200) })
  console.error('归档失败：' + String(error?.message || error))
  process.exit(1)
}
}