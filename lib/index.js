/**
 * Global log viewer for DSH — the `journalctl -f` of the harness.
 *
 * Captures every line the process writes through `console`, plus uncaught errors,
 * into a ring buffer with a monotonic sequence number, and serves it over
 * `GET /dsh-logs/tail?since=<seq>`. The panel polls that endpoint (1 s) and keeps
 * its own copy, so filtering/pausing happens on the client and the Host only ever
 * sends what the reader has not seen.
 *
 * Source detection: DSH plugins prefix their lines (`[browser] …`, `[stream] …`),
 * so the bracketed prefix becomes the `source` field and lines from different
 * plugins can be filtered apart without changing any of them.
 *
 * @module dsh-logs
 */

export const name = 'logs'

import { appendFile, stat, readdir, unlink, readFile, writeFile, mkdir } from 'node:fs/promises'
export const inject = ['webServer']

const LOG = '[logs]'
const ROUTE_TAIL = '/dsh-logs/tail'
const ROUTE_INFO = '/dsh-logs/info'
/** 磁盘日志：环形缓冲满了会丢最旧的，文件里按天留着完整历史。 */
const LOG_DIR = process.env.DSH_LOGS_DIR ?? `${process.env.HOME ?? '.'}/.dsh/logs`
const CONFIG_FILE = `${process.env.HOME ?? '.'}/.dsh/dsh-logs.json`
/** 保留策略：day=1天 week=7天 month=30天 never=不删 manual=不自动删（只手动清）。 */
const RETENTIONS = new Set(['day', 'week', 'month', 'never', 'manual'])
const RETENTION_DAYS = { day: 1, week: 7, month: 30 }
let retention = 'week'
let fileBytes = 0

/** 今天的日志文件（按本地日期切分，方便按天清理）。 */
function fileForToday() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${LOG_DIR}/dsh-logs-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.log`
}

/** 追加一行到当天文件。 */
function appendToFile(line) {
  try {
    const text = `${line}\n`
    appendFile(fileForToday(), text, 'utf8')
      .then(() => { fileBytes += Buffer.byteLength(text, 'utf8') })
      .catch(() => {})
  } catch (error) { /* 磁盘写失败不能影响采集 */ }
}

/** 现有日志文件（新的在前）。 */
async function listLogFiles() {
  try {
    const names = await readdir(LOG_DIR)
    const files = []
    for (const name of names) {
      if (!/^dsh-logs-\d{4}-\d{2}-\d{2}\.log$/.test(name)) continue
      const path = `${LOG_DIR}/${name}`
      const info = await stat(path).catch(() => null)
      if (info === null) continue
      files.push({ name, path, size: info.size, mtime: info.mtimeMs })
    }
    return files.sort((a, b) => (a.name < b.name ? 1 : -1))
  } catch (error) {
    return []
  }
}

/**
 * Delete files older than the retention window.
 * @returns how many files were removed.
 */
async function pruneLogs() {
  const days = RETENTION_DAYS[retention]
  if (days === undefined) return 0
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000
  let removed = 0
  for (const file of await listLogFiles()) {
    // 用文件名里的日期判断，避免拷贝/触碰过 mtime 的文件被误留。
    const [, month, day] = /dsh-logs-(\d{4})-(\d{2})-(\d{2})\.log/.exec(file.name) ?? []
    const stamp = Number(file.mtime)
    if (month !== undefined && day !== undefined) {
      if (stamp >= cutoff) continue
    } else if (stamp >= cutoff) continue
    await unlink(file.path).catch(() => {})
    removed += 1
  }
  return removed
}

const RING_MAX = 5000
/** 原始模式：不摘要、不隐藏 debug，缓冲也扩到 20000。 */
let rawMode = false
const RING_MAX_RAW = 20000

/** One captured line. `seq` is what a reader sends back as `since`. */
const ring = []
let seq = 0
let dropped = 0
let startedAt = Date.now()
/** 原始模式下连 debug 也保留（良性 CDP 错误在浏览器插件里已降级为 debug）。 */
let keepDebug = false

/**
 * Every Cordis event that is safe to observe.
 *
 * `emit` and `parallel` listeners are observers: they may be registered without
 * affecting the caller. `waterfall`, `serial`, and `bail` events are decision
 * chains — a listener that does not call `next()` (or return the decision) would
 * break the harness, so the log viewer deliberately stays out of them.
 */
const EVENT_NAMES = ['agent-preset/selected', 'agent/assistant-stream', 'agent/disposed', 'agent/error', 'agent/inbox/claimed', 'agent/inbox/discarded', 'agent/inbox/inserted', 'agent/status', 'api-session/activity', 'api-session/added', 'api-session/error', 'api-session/removed', 'api-session/status', 'app-boot/config-reload', 'authorization/settled', 'commands/change', 'credentials/record-updated', 'credentials/reference-updated', 'cua/operation-submit', 'deepseek-account/model-sign-in-required', 'deepseek-account/session-expired', 'deepseek-account/signed-out', 'domain/changed', 'exec-hosts/change', 'forge/providers-changed', 'forge/review-changed', 'fs/observed', 'goal/activation-changed', 'goal/changed', 'hmr/change', 'hmr/reload', 'im/activity', 'im/button', 'im/check', 'im/reaction', 'im/select', 'im/session/created', 'im/session/reset', 'im/stored', 'llm/adapters-updated', 'llm/models-updated', 'mcp-manager/status', 'plugin-manager/changed', 'plugin-manager/install-log', 'plugin-manager/install-state', 'plugin-manager/operation', 'plugin-manager/update-state', 'plugin-market/changed', 'ptc-runtime/state-lost', 'schedule/changed', 'session/created', 'session/disposed', 'session/event', 'session/flush', 'settings/document-updated', 'skills/change', 'subagent/end', 'subagent/provider-added', 'subagent/provider-removed', 'subagent/start', 'system-prompt/change', 'timeline/installation', 'timeline/priority', 'tools/change', 'tools/result', 'web/providers-changed', 'webserver/entry-url', 'webserver/index-inject', 'workflow/agent-end', 'workflow/agent-start', 'workflow/end', 'workflow/log', 'workflow/phase', 'workflow/start', 'worktree/cleanup', 'workspace/session-archived', 'workspace/session-stop', 'workspace/session-unarchiving']

const LEVELS = new Set(['debug', 'info', 'warn', 'error'])

/** Turn any console argument list into one line, the way the terminal showed it. */
function format(args) {
  const parts = []
  for (const item of args) {
    if (typeof item === 'string') parts.push(item)
    else if (item instanceof Error) parts.push(item.stack ?? `${item.name}: ${item.message}`)
    else {
      try { parts.push(JSON.stringify(item)) } catch { parts.push(String(item)) }
    }
  }
  return parts.join(' ')
}

/** `[browser] x` → { source: 'browser', text: 'x' }; no prefix leaves source empty. */
function splitSource(line) {
  const match = /^\[([^\]]{1,40})\]\s?([\s\S]*)$/.exec(line)
  if (match === null) return { source: '', text: line }
  return { source: match[1], text: match[2] }
}

/**
 * Render one event payload for the log line: JSON, capped in depth and length so a
 * large session object cannot blow up the ring or the reader.
 */
function summarize(value, depth = 0) {
  if (value === null || value === undefined) return String(value)
  if (typeof value === 'string') return value.length > 120 ? `${value.slice(0, 120)}…` : value
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  if (typeof value === 'function') return `[fn ${value.name || 'anonymous'}]`
  if (value instanceof Error) return `${value.name}: ${value.message}`
  if (Array.isArray(value)) {
    // A long array is a session log, not information: say how long it is.
    if (value.length > 3 || depth >= 2) return `[${value.length} 项]`
    return `[${value.map((item) => summarize(item, depth + 1)).join(', ')}]`
  }
  if (depth >= 2) return '{…}'
  try {
    const keys = Object.keys(value)
    // Identity fields say what happened; payloads say how much.
    const preferred = keys.filter((key) => ['type', 'kind', 'name', 'id', 'status', 'phase', 'sessionId', 'messageId', 'phase', 'title', 'reason', 'ok', 'changed', 'count', 'state'].includes(key))
    const rest = keys.filter((key) => !preferred.includes(key))
    const picked = [...preferred, ...rest].slice(0, 5)
    const parts = []
    for (const key of picked) {
      const rendered = summarize(value[key], depth + 1)
      if (rendered.length === 0) continue
      parts.push(`${key}: ${rendered.length > 70 ? `${rendered.slice(0, 70)}…` : rendered}`)
    }
    if (keys.length > picked.length) parts.push(`…+${keys.length - picked.length}`)
    const text = `{${parts.join(', ')}}`
    return text.length > 220 ? `${text.slice(0, 220)}…` : text
  } catch (error) {
    return '[unserializable]'
  }
}

/**
 * Per-event rendering for the events whose payload is huge and whose meaning is
 * one field. Everything not listed here falls back to {@link summarize}.
 */
function describeEvent(eventName, args) {
  const first = args[0]
  try {
    if (eventName === 'session/event') {
      // 签名是 (session, event)：第二个参数才是那条事件。
      const event = args[1] ?? first
      return `seq=${event?.seq ?? '?'} type=${event?.type ?? '?'}`
    }
    if (eventName === 'session/flush') {
      const session = first?.session ?? first
      return `session=${session?.id ?? '?'}`
    }
    if (eventName === 'session/created' || eventName === 'session/disposed') {
      const session = args[1] ?? first
      return `session=${session?.id ?? '?'}`
    }
    if (eventName === 'agent/assistant-stream') {
      const frame = first?.frame ?? first
      return `frame=${frame?.type ?? '?'}`
    }
    if (eventName === 'agent/status') {
      return `status=${first?.status ?? '?'}`
    }
    if (eventName === 'tools/result') {
      // 签名是 (exec, result)。
      const exec = first
      const result = args[1]
      return `tool=${exec?.name ?? exec?.tool?.name ?? '?'} ok=${result?.ok ?? (result?.error === undefined ? '?' : false)}`
    }
    if (eventName === 'domain/changed') {
      return `table=${first?.table ?? '?'} key=${first?.key ?? '?'} op=${first?.operation ?? '?'}`
    }
    if (eventName === 'settings/document-updated') {
      return `ns=${first ?? '?'} rev=${args[1] ?? '?'}`
    }
    if (eventName === 'api-session/status') {
      return `session=${first ?? '?'} running=${args[1] === true}`
    }
    if (eventName === 'plugin-manager/install-state' || eventName === 'plugin-manager/update-state') {
      const progress = first
      return `phase=${progress?.phase ?? progress?.state ?? '?'} name=${progress?.name ?? progress?.spec ?? '?'}`
    }
    if (eventName === 'plugin-manager/install-log') {
      const chunk = first
      return `${chunk?.stream ?? ''} ${String(chunk?.text ?? chunk?.line ?? '').trim().slice(0, 160)}`
    }
    if (eventName === 'plugin-manager/changed') {
      return `kind=${first?.kind ?? '?'} target=${first?.target ?? first?.name ?? '?'}`
    }
    if (eventName === 'tools/change' || eventName === 'commands/change' || eventName === 'skills/change') {
      return ''
    }
  } catch (error) {
    return summarize(first)
  }
  return args.length === 0 ? '' : args.map((item) => summarize(item)).join(' ')
}

function push(level, args, rawOverride) {
  if (!LEVELS.has(level)) return
  if (level === 'debug' && keepDebug !== true) return
  // 显示用的 text 永远是被摘要过的简短版；raw 才是原文（原始模式用）。
  const summarized = format(args)
  if (summarized.length === 0) return
  const { source, text } = splitSource(summarized)
  const original = rawOverride ?? summarized
  seq += 1
  // `raw` 是没被摘要过的原文（最多 4000 字），原始模式拿它显示。
  ring.push({
    seq,
    at: Date.now(),
    level,
    source,
    text,
    raw: original.length > 4000 ? `${original.slice(0, 4000)}…` : original,
  })
  const limit = rawMode ? RING_MAX_RAW : RING_MAX
  if (ring.length > limit) { ring.shift(); dropped += 1 }
  appendToFile(`${new Date(Date.now()).toISOString()} ${level} [${source}] ${text}`)
}

/**
 * Capture the process's own output streams.
 *
 * DSH evaluates a plugin's host half in a `vm` sandbox whose `console` is a
 * per-package write-through wrapper, so wrapping `console` here would only ever
 * see this module's own lines. The sandbox does hand over the real `process`
 * object, and every plugin — plus DSH itself — ends up in `process.stdout` /
 * `process.stderr` through that wrapper. Wrapping those two `write` methods is
 * therefore the one place that sees the whole harness.
 *
 * stderr is recorded as `error`; everything on stdout is `info` (DSH does not
 * emit levels, and guessing them from text would be worse than saying nothing).
 */
function captureStreams() {
  const streams = []
  for (const [stream, level] of [[process.stdout, 'info'], [process.stderr, 'error']]) {
    if (stream === undefined || stream === null || typeof stream.write !== 'function') continue
    streams.push({ stream, level, original: stream.write.bind(stream) })
  }
  if (streams.length === 0) return () => {}
  let depth = 0
  for (const item of streams) {
    item.stream.write = (chunk, encoding, callback) => {
      // `depth` guards against re-entering while the original write flushes.
      if (depth === 0) {
        try {
          const text = typeof chunk === 'string'
            ? chunk
            : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
          const lines = text.split('\n')
          // 每一行都送进日志面板；但凡是"插件的 info"（带 [xxx] 前缀），
          // 就不让它再转回终端，免得把 DSH 的 token / listening 刷没。
          let allPluginInfo = true
          for (const line of lines) {
            const trimmed = line.trim()
            if (trimmed.length === 0) continue
            push(item.level, [line])
            if (item.level !== 'info' || !/^\[[^\]]+\]/.test(trimmed)) allPluginInfo = false
          }
          if (item.level === 'info' && allPluginInfo) return true
        } catch (error) { /* capturing must never break the write */ }
      }
      depth += 1
      try { return item.original(chunk, encoding, callback) } finally { depth -= 1 }
    }
  }
  return () => {
    for (const item of streams) { try { item.stream.write = item.original } catch (error) { /* gone */ } }
  }
}

/** 读回保存的保留策略（默认每周）。 */
async function loadRetention() {
  try {
    const raw = await readFile(CONFIG_FILE, 'utf8')
    const parsed = JSON.parse(raw)
    if (RETENTIONS.has(parsed?.retention)) retention = parsed.retention
  } catch (error) { /* 没有配置文件就用默认 */ }
}

async function saveRetention() {
  try {
    await mkdir(`${process.env.HOME ?? '.'}/.dsh`, { recursive: true })
    await writeFile(CONFIG_FILE, `${JSON.stringify({ retention }, null, 2)}\n`, 'utf8')
  } catch (error) { /* 存不下去也不影响本次运行 */ }
}

function requestRejection(ctx, req) {
  const connection = ctx.get('connection')
  if (connection !== undefined && typeof connection.requestRejection === 'function') {
    const rejection = connection.requestRejection(req)
    if (rejection !== undefined) return rejection
  }
  const site = req.headers['sec-fetch-site']
  if (typeof site === 'string' && site.toLowerCase() === 'cross-site') return 403
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin.length === 0) return undefined
  const host = req.headers.host
  if (typeof host !== 'string' || host.length === 0) return undefined
  try { if (new URL(origin).host === host) return undefined } catch { return 403 }
  return 403
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

/**
 * Backfill from a log file.
 *
 * A plugin loads only after the profile composes, so DSH's own bootstrap output
 * (roughly the first 20–30 seconds) is gone by the time this module runs. The one
 * way to get it is a file the process wrote itself: when DSH is started with its
 * output redirected (`dsh web >> ~/.dsh/logs/dsh-web.log 2>&1`), this tails that
 * file from the beginning and keeps following it, so the panel really does show
 * "from startup" instead of "from the moment the plugin loaded".
 */
async function tailLogFile(file, ingest) {
  const { readFile, stat } = await import('node:fs/promises')
  let offset = 0
  let reading = false
  const readFrom = async (from) => {
    if (reading) return
    reading = true
    try {
      const info = await stat(file)
      if (info.size < from) from = 0            // 文件被轮转/截断
      if (info.size === from) return
      const buffer = await readFile(file)
      const chunk = buffer.subarray(from, info.size).toString('utf8')
      offset = info.size
      const lines = chunk.split('\n')
      // 末尾半行留到下次，避免把一行拆成两条。
      if (!chunk.endsWith('\n')) {
        const tail = lines.pop() ?? ''
        offset -= Buffer.byteLength(tail, 'utf8')
      }
      for (const line of lines) if (line.trim().length > 0) ingest(line)
    } catch (error) {
      // 文件不在（没重定向启动）就安静地什么都不做。
    } finally {
      reading = false
    }
  }
  // 首次只回填最后 400KB，够覆盖启动过程又不至于把环形缓冲塞满。
  try {
    const info = await stat(file)
    const from = Math.max(0, info.size - 400 * 1024)
    offset = from
    await readFrom(from)
  } catch (error) {
    return () => {}
  }
  const timer = setInterval(() => { void readFrom(offset) }, 1000)
  timer.unref?.()
  return () => clearInterval(timer)
}

export function apply(ctx) {
  // Capture from this point on; the ring is filled before the first router call,
  // so a reader that opens late still gets the backlog.
  ctx.effect(() => {
    const file = process.env.DSH_LOGS_FILE ?? `${process.env.HOME ?? '.'}/.dsh/logs/dsh-web.log`
    let disposeFile = () => {}
    // 文件里的行原样计入，来源标成 file，和实时输出区分开。
    void tailLogFile(file, (line) => push('info', [`[file] ${line}`]))
      .then((dispose) => { disposeFile = dispose })
      .catch(() => {})
    const restore = [captureStreams()]
    // Unhandled rejections and crashes are the lines people actually look for.
    const onRejection = (reason) => push('error', ['[uncaught]', reason instanceof Error ? reason : String(reason)])
    process.on('unhandledRejection', onRejection)
    return () => {
      try { disposeFile() } catch { /* gone */ }
      for (const undo of restore) { try { undo() } catch { /* already restored */ } }
      process.off('unhandledRejection', onRejection)
    }
  }, 'logs: console capture')

  ctx.effect(() => {
    let dispose = () => {}
    void (async () => {
      await mkdir(LOG_DIR, { recursive: true }).catch(() => {})
      await loadRetention()
      const removed = await pruneLogs()
      push('info', [LOG, `日志采集已启动（保留最近 ${RING_MAX} 条；抓取进程输出 + ${EVENT_NAMES.length} 类事件）`])
      push('info', [LOG, `留存策略 ${retention}${removed > 0 ? `，已清理 ${removed} 个过期文件` : ''}`])
    })()
    // 每小时检查一次，跨天自然会开新文件、过期文件会被清掉。
    const timer = setInterval(() => { void pruneLogs() }, 60 * 60 * 1000)
    timer.unref?.()
    dispose = () => clearInterval(timer)
    return () => dispose()
  }, 'logs: retention')

  // 订阅所有「只观察」的 Cordis 事件，作为 source=event 写进同一个环形缓冲。
  ctx.effect(() => {
    // 每 token 一帧的事件单独限速，否则几千行会把别的日志瞬间挤掉。
    const RATE_LIMITED = new Map([['agent/assistant-stream', 5]])
    const windows = new Map()
    const disposers = []
    for (const eventName of EVENT_NAMES) {
      try {
        const dispose = ctx.on(eventName, (...args) => {
          try {
            const cap = RATE_LIMITED.get(eventName)
            if (cap !== undefined) {
              const now = Date.now()
              const slot = windows.get(eventName) ?? 0
              if (now - slot < 1000 / cap) return
              windows.set(eventName, now)
            }
            const detail = describeEvent(eventName, args)
            const head = `[event] ${eventName}`
            push('info', [`${head}${detail.length > 0 ? ` ${detail}` : ''}`], `${head} ${format(args)}`)
          } catch (error) { /* 观察者不能影响事件本身 */ }
        })
        if (typeof dispose === 'function') disposers.push(dispose)
      } catch (error) {
        // 当前版本没有这个事件：跳过即可，不影响其它订阅。
      }
    }
    return () => {
      for (const dispose of disposers) { try { dispose() } catch (error) { /* gone */ } }
    }
  }, 'logs: event capture')

  ctx.inject(['webServer'], (host) => {
    host.effect(() => host.webServer.register({
      kind: 'exact',
      path: ROUTE_TAIL,
      handler: (req, res) => {
        if (req.method !== 'GET') { sendJson(res, 405, { ok: false, error: 'method' }); return }
        const rejection = requestRejection(ctx, req)
        if (rejection !== undefined) { sendJson(res, rejection === 401 ? 401 : 403, { ok: false, error: 'forbidden' }); return }
        const url = new URL(req.url ?? ROUTE_TAIL, 'http://host')
        const from = Number(url.searchParams.get('since') ?? '0')
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? '500') || 500, 1), 2000)
        const source = (url.searchParams.get('source') ?? '').trim()
        const minLevel = (url.searchParams.get('level') ?? '').trim()
        const rank = { debug: 0, info: 1, warn: 2, error: 3 }
        let fresh = Number.isFinite(from) && from > 0 ? ring.filter((entry) => entry.seq > from) : ring.slice()
        if (source.length > 0) fresh = fresh.filter((entry) => entry.source === source)
        if (rank[minLevel] !== undefined) fresh = fresh.filter((entry) => rank[entry.level] >= rank[minLevel])
        const tail = fresh.slice(-limit)
        sendJson(res, 200, {
          ok: true,
          lines: tail,
          seq,
          epoch: startedAt,
          dropped,
          trimmed: fresh.length - tail.length,
        })
      },
    }), 'logs: tail route')

    host.effect(() => host.webServer.register({
      kind: 'exact',
      path: ROUTE_INFO,
      handler: async (req, res) => {
        const rejection = requestRejection(ctx, req)
        if (rejection !== undefined) { sendJson(res, rejection === 401 ? 401 : 403, { ok: false, error: 'forbidden' }); return }
        // Sources seen so far, so the panel can build its filter without a second pass.
        const diskFiles = await listLogFiles()
        const sources = new Map()
        for (const entry of ring) {
          if (entry.source.length === 0) continue
          sources.set(entry.source, (sources.get(entry.source) ?? 0) + 1)
        }
        sendJson(res, 200, {
          ok: true,
          startedAt,
          seq,
          kept: ring.length,
          dropped,
          keepDebug,
          rawMode,
          retention,
          retentionOptions: [...RETENTIONS],
          file: fileForToday(),
          files: diskFiles.map((item) => ({ name: item.name, size: item.size })),
          totalBytes: diskFiles.reduce((sum, item) => sum + item.size, 0),
          sources: [...sources].map(([source, count]) => ({ source, count })).sort((a, b) => b.count - a.count),
        })
      },
    }), 'logs: info route')

    // 沙箱/宿主环境的探测端点：诊断"为什么抓不到别的插件的日志"。
    host.effect(() => host.webServer.register({
      kind: 'exact',
      path: '/dsh-logs/debug',
      handler: (req, res) => {
        const probe = {}
        for (const key of ['btoa', 'atob', 'harness', 'TextEncoder', 'process', 'require', 'globalThis']) {
          probe[key] = typeof globalThis[key]
        }
        let hostFound = 'no'
        let hostError = ''
        try {
          const helper = globalThis.btoa ?? globalThis.TextEncoder ?? globalThis.harness?.defineTool
          probe.helper = typeof helper
          probe.helperCtor = typeof helper?.constructor
          const fn = helper?.constructor
          const got = fn === undefined ? undefined : fn('return typeof console === "object" ? console : undefined')()
          hostFound = got === undefined ? 'undefined' : (got === globalThis.console ? 'same' : 'different')
        } catch (error) {
          hostError = String(error?.message ?? error)
        }
        sendJson(res, 200, { ok: true, probe, hostFound, hostError, captured: seq, samples: ring.slice(-3) })
      },
    }), 'logs: debug route')

    // 浏览器端（各个插件的 client 半边）的 console 报错也收进来：它们只出现在
    // 浏览器的开发者工具里，宿主永远看不到，而报错往往正是要看的那条。
    host.effect(() => host.webServer.register({
      kind: 'exact',
      path: '/dsh-logs/append',
      handler: async (req, res) => {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method' }); return }
        const rejection = requestRejection(ctx, req)
        if (rejection !== undefined) { sendJson(res, rejection === 401 ? 401 : 403, { ok: false, error: 'forbidden' }); return }
        let raw = ''
        await new Promise((resolve) => {
          req.on('data', (chunk) => {
            raw += chunk
            if (raw.length > 200_000) { raw = ''; resolve() }
          })
          req.on('end', resolve)
          req.on('error', resolve)
        })
        let body = null
        try { body = raw.length === 0 ? null : JSON.parse(raw) } catch { body = null }
        const lines = Array.isArray(body?.lines) ? body.lines : []
        for (const line of lines.slice(0, 200)) {
          const level = ['debug', 'info', 'warn', 'error'].includes(line?.level) ? line.level : 'info'
          const text = String(line?.text ?? '').slice(0, 4000)
          if (text.length > 0) push(level, [`[client] ${text}`])
        }
        sendJson(res, 200, { ok: true })
      },
    }), 'logs: client append route')

    // 留存策略：day / week / month / never / manual，默认 week。
    host.effect(() => host.webServer.register({
      kind: 'exact',
      path: '/dsh-logs/retention',
      handler: async (req, res) => {
        const rejection = requestRejection(ctx, req)
        if (rejection !== undefined) { sendJson(res, rejection === 401 ? 401 : 403, { ok: false, error: 'forbidden' }); return }
        if (req.method === 'GET') {
          sendJson(res, 200, { ok: true, retention, options: [...RETENTIONS] })
          return
        }
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method' }); return }
        let raw = ''
        await new Promise((resolve) => {
          req.on('data', (chunk) => { raw += chunk; if (raw.length > 4096) resolve() })
          req.on('end', resolve)
          req.on('error', resolve)
        })
        let body = null
        try { body = raw.length === 0 ? null : JSON.parse(raw) } catch { body = null }
        const want = String(body?.retention ?? '')
        if (!RETENTIONS.has(want)) { sendJson(res, 400, { ok: false, error: 'retention 只能是 day/week/month/never/manual' }); return }
        retention = want
        await saveRetention()
        const removed = await pruneLogs()
        push('info', [LOG, `留存策略改为 ${retention}${removed > 0 ? `，已清理 ${removed} 个过期文件` : ''}`])
        sendJson(res, 200, { ok: true, retention, removed })
      },
    }), 'logs: retention route')

    // 手动清理：立刻删掉当前策略下过期的文件。
    host.effect(() => host.webServer.register({
      kind: 'exact',
      path: '/dsh-logs/prune',
      handler: async (req, res) => {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method' }); return }
        const rejection = requestRejection(ctx, req)
        if (rejection !== undefined) { sendJson(res, rejection === 401 ? 401 : 403, { ok: false, error: 'forbidden' }); return }
        const removed = await pruneLogs()
        sendJson(res, 200, { ok: true, removed, retention })
      },
    }), 'logs: prune route')

    // 原始模式：不摘要、不隐藏 debug（良性 CDP 噪音也能看到），缓冲扩到 20000。
    host.effect(() => host.webServer.register({
      kind: 'exact',
      path: '/dsh-logs/raw',
      handler: async (req, res) => {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method' }); return }
        const rejection = requestRejection(ctx, req)
        if (rejection !== undefined) { sendJson(res, rejection === 401 ? 401 : 403, { ok: false, error: 'forbidden' }); return }
        let raw = ''
        await new Promise((resolve) => {
          req.on('data', (chunk) => { raw += chunk; if (raw.length > 4096) resolve() })
          req.on('end', resolve)
          req.on('error', resolve)
        })
        let body = null
        try { body = raw.length === 0 ? null : JSON.parse(raw) } catch { body = null }
        rawMode = body?.on === true
        keepDebug = rawMode
        // 关掉原始模式时把超出普通容量的行裁掉，避免一直占内存。
        if (!rawMode && ring.length > RING_MAX) {
          dropped += ring.length - RING_MAX
          ring.splice(0, ring.length - RING_MAX)
        }
        sendJson(res, 200, { ok: true, rawMode, keepDebug })
      },
    }), 'logs: raw mode route')

    host.effect(() => host.webServer.register({
      kind: 'exact',
      path: '/dsh-logs/clear',
      handler: (req, res) => {
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method' }); return }
        const rejection = requestRejection(ctx, req)
        if (rejection !== undefined) { sendJson(res, rejection === 401 ? 401 : 403, { ok: false, error: 'forbidden' }); return }
        ring.length = 0
        dropped = 0
        startedAt = Date.now()
        push('info', [LOG, '日志已清空（采集继续）'])
        sendJson(res, 200, { ok: true, seq })
      },
    }), 'logs: clear route')
  })
}
