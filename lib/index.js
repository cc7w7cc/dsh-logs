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
export const inject = ['webServer']

const LOG = '[logs]'
const ROUTE_TAIL = '/dsh-logs/tail'
const ROUTE_INFO = '/dsh-logs/info'
const RING_MAX = 5000

/** One captured line. `seq` is what a reader sends back as `since`. */
const ring = []
let seq = 0
let dropped = 0
let startedAt = Date.now()
/** `--verbose` style switch: when false, only info/warn/error are kept. */
let keepDebug = false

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

function push(level, args) {
  if (!LEVELS.has(level)) return
  if (level === 'debug' && keepDebug !== true) return
  const raw = format(args)
  if (raw.length === 0) return
  const { source, text } = splitSource(raw)
  seq += 1
  ring.push({ seq, at: Date.now(), level, source, text })
  if (ring.length > RING_MAX) { ring.shift(); dropped += 1 }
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
          for (const line of text.split('\n')) {
            if (line.trim().length > 0) push(item.level, [line])
          }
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

export function apply(ctx) {
  // Capture from this point on; the ring is filled before the first router call,
  // so a reader that opens late still gets the backlog.
  ctx.effect(() => {
    const restore = [captureStreams()]
    // Unhandled rejections and crashes are the lines people actually look for.
    const onRejection = (reason) => push('error', ['[uncaught]', reason instanceof Error ? reason : String(reason)])
    process.on('unhandledRejection', onRejection)
    return () => {
      for (const undo of restore) { try { undo() } catch { /* already restored */ } }
      process.off('unhandledRejection', onRejection)
    }
  }, 'logs: console capture')

  ctx.effect(() => {
    push('info', [LOG, `日志采集已启动（保留最近 ${RING_MAX} 条，抓取进程 stdout/stderr）`])
  }, 'logs: banner')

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
          dropped,
          trimmed: fresh.length - tail.length,
        })
      },
    }), 'logs: tail route')

    host.effect(() => host.webServer.register({
      kind: 'exact',
      path: ROUTE_INFO,
      handler: (req, res) => {
        const rejection = requestRejection(ctx, req)
        if (rejection !== undefined) { sendJson(res, rejection === 401 ? 401 : 403, { ok: false, error: 'forbidden' }); return }
        // Sources seen so far, so the panel can build its filter without a second pass.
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
