#!/usr/bin/env node
// 一次性回填 history.db 的 span_ref.ts（加 ts 列后旧行是 0；幂等，只补 ts=0 的行）。
// 用法：node scripts/backfill-history-ts.mjs [--home H] [--sessions-dir D] [--json] [--dry]
// 独立脚本：不 import 宿主/插件模块（只 node 内置 + node:sqlite）。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { decompressZstdAllFrames } from './zstd-frames.mjs'

const argv = process.argv.slice(2)
const flag = (f) => argv.includes(f)
const opt = (f) => { const i = argv.indexOf(f); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined }
const dry = flag('--dry')
const asJson = flag('--json')
const dshHome = String(process.env.DSH_HOME || '').trim() || path.join(os.homedir(), '.dsh')
const sessionsDir = opt('--sessions-dir') || path.join(dshHome, 'sessions')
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
const dbPath = path.join(meowHome(), 'history.db')
if (!fs.existsSync(dbPath)) { if (asJson) console.log(JSON.stringify({ ok: false, error: '找不到 history.db：' + dbPath })); else console.log('找不到 history.db：' + dbPath); process.exit(0) }
const db = new DatabaseSync(dbPath)
db.exec('PRAGMA busy_timeout = 5000;')
const cols = db.prepare('PRAGMA table_info(span_ref)').all()
if (!cols.some((c) => c.name === 'ts')) {
  if (dry) { if (asJson) console.log(JSON.stringify({ ok: true, dry: true, note: 'span_ref 还没有 ts 列，--dry 跳过' })); else console.log('span_ref 还没有 ts 列，--dry 跳过'); db.close(); process.exit(0) }
  db.exec('ALTER TABLE span_ref ADD COLUMN ts INTEGER NOT NULL DEFAULT 0')
}

function pickGeneration(dir) {
  let best = null
  for (const name of fs.readdirSync(dir)) {
    const m = /^session(?:\.v([1-9][0-9]*))?\.jsonl(?:\.zstd)?$/.exec(name)
    if (!m) continue
    const fp = path.join(dir, name); const st = fs.statSync(fp); const ver = m[1] ? Number(m[1]) : 0
    if (!best || ver > best.ver || (ver === best.ver && st.mtimeMs > best.mtimeMs)) best = { file: fp, ver, mtimeMs: st.mtimeMs }
  }
  return best
}
function findSessionDir(session) {
  let roots = []
  try { roots = fs.readdirSync(sessionsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(sessionsDir, e.name)) } catch { return null }
  for (const root of roots) { const cand = path.join(root, session); try { if (fs.statSync(cand).isDirectory()) return cand } catch { /* continue */ } }
  return null
}
const rows = db.prepare("SELECT DISTINCT scope, session FROM span_ref WHERE ts = 0").all()
let updated = 0, missingSession = 0, missingSeq = 0, manualLeft = 0
const missList = []
const updStmt = db.prepare('UPDATE span_ref SET ts = ? WHERE id = ?')
const selStmt = db.prepare('SELECT id, seq FROM span_ref WHERE scope = ? AND session = ? AND ts = 0')
for (const r of rows) {
  const session = String(r.session)
  if (session === 'manual') { manualLeft++; continue }
  const dir = findSessionDir(session)
  if (!dir) { missingSession++; if (missList.length < 10) missList.push(session); continue }
  const pick = pickGeneration(dir)
  if (!pick) { missingSession++; if (missList.length < 10) missList.push(session); continue }
  let txt
  try { const buf = fs.readFileSync(pick.file); txt = pick.file.endsWith('.zstd') ? decompressZstdAllFrames(buf).toString('utf8') : buf.toString('utf8') } catch (e) { missingSession++; if (missList.length < 10) missList.push(session + ' (读失败)'); continue }
  const times = new Map()
  for (const line of txt.split('\n')) { if (!line) continue; let ev; try { ev = JSON.parse(line) } catch { continue } if (typeof ev.seq === 'number' && typeof ev.time === 'number') times.set(ev.seq, Math.trunc(ev.time)) }
  const pending = selStmt.all(r.scope, r.session)
  if (pending.length > 0 && !dry) db.exec('BEGIN')
  for (const p of pending) {
    const t = times.get(Number(p.seq))
    if (typeof t === 'number' && t > 0) { if (!dry) updStmt.run(t, p.id); updated++ } else missingSeq++
  }
  if (pending.length > 0 && !dry) db.exec('COMMIT')
}
const left = db.prepare('SELECT COUNT(*) AS c FROM span_ref WHERE ts = 0').get().c
const out = { ok: true, updated, missingSession, missingSeq, manualLeft, leftTsZero: left, dry, missList }
if (asJson) console.log(JSON.stringify(out))
else console.log('回填 ts：更新 ' + updated + ' 行；找不到会话 ' + missingSession + ' 个；找不到 seq ' + missingSeq + ' 条；manual 未处理 ' + manualLeft + ' 行；仍为 ts=0 的 ' + left + ' 行' + (dry ? '（--dry 未写）' : '') + (missList.length ? '；样例：' + missList.join(', ') : ''))
db.close()