// dsh-go 固定端口桥
//
// dsh-go 的「只连接」模式需要的是 DSH Web API：GET /?token= 换 cookie，
// 然后走 /api/remote.mux WebSocket。桌面 App 的 Web 服务本身是这套协议，
// 但它的端口和 token 每次启动都会变。这里起一个固定端口的小代理：
//
//   dsh-go --ssh-tunnel--> 127.0.0.1:<固定端口> --bridge--> 桌面 Web
//
// 对 dsh-go 只暴露一个稳定 token；bridge 自己换成当前桌面 token/cookie，
// 并重写 Host，让桌面 Host fence 接受。

import http from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const COOKIE_NAME = 'dsh-auth-go-bridge'
const MAX_REPLAY_BYTES = 1024 * 1024
const DEFAULT_HTTP_TIMEOUT_MS = 30000
const DEFAULT_WS_HANDSHAKE_TIMEOUT_MS = 15000
const DEFAULT_READINESS_TIMEOUT_MS = 3000

function ensureToken(file) {
  try {
    if (existsSync(file)) {
      const value = readFileSync(file, 'utf8').trim()
      if (value.length >= 32) return value
    }
  } catch {
    // regenerate below
  }
  const value = randomBytes(32).toString('base64url')
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${value}\n`, { encoding: 'utf8', mode: 0o600 })
  } catch {
    // 运行期仍可用，只是重启后 token 会变
  }
  return value
}

function cookieValueFor(token) {
  return createHash('sha256').update(`dsh-go-bridge:${token}`).digest('base64url')
}

function parseCookies(header) {
  const out = new Map()
  for (const part of String(header ?? '').split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    out.set(part.slice(0, index).trim(), part.slice(index + 1).trim())
  }
  return out
}

function setCookieHeader(value) {
  return [
    `${COOKIE_NAME}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    'Max-Age=31536000',
  ].join('; ')
}

function writeSimple(res, status, body, headers = {}) {
  const bytes = Buffer.from(body)
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': String(bytes.length),
    'cache-control': 'no-store',
    ...headers,
  })
  res.end(bytes)
}

export async function startGoBridge({
  ctx, web, log, port = 8790, tokenFile, infoFile,
  httpTimeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  wsHandshakeTimeoutMs = DEFAULT_WS_HANDSHAKE_TIMEOUT_MS,
  readinessTimeoutMs = DEFAULT_READINESS_TIMEOUT_MS,
}) {
  for (const [name, value] of Object.entries({ httpTimeoutMs, wsHandshakeTimeoutMs, readinessTimeoutMs })) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 2147483647) {
      throw new Error(`go-bridge: ${name} 必须是有效的正整数毫秒数`)
    }
  }
  if (!web || typeof web.getOrigin !== 'function') {
    throw new Error('go-bridge: webServer 不可用')
  }
  const origin = web.getOrigin()
  if (!origin) throw new Error('go-bridge: 桌面 Web origin 为空')
  const upstream = new URL(origin)
  const upstreamHost = upstream.hostname
  const upstreamPort = Number(upstream.port || 80)
  const upstreamAuthority = upstream.host
  const upstreamOrigin = upstream.origin

  // The WebView loads http://127.0.0.1:<forward port>; DSH's HTTP fence checks
  // Origin/Referer against the *desktop* origin, so they must travel upstream
  // as http://127.0.0.1:<desktop port>, not the tunnel's local port.
  function rewriteBrowserHeaders(headers) {
    if (headers.origin) headers.origin = upstreamOrigin
    if (headers.referer) {
      try {
        const ref = new URL(headers.referer)
        headers.referer = upstreamOrigin + ref.pathname + ref.search
      } catch {
        headers.referer = upstreamOrigin + '/'
      }
    }
    return headers
  }

  const bridgeToken = ensureToken(tokenFile)
  const bridgeCookie = cookieValueFor(bridgeToken)

  let upstreamCookie = ''
  let upstreamCookieAt = 0
  let refreshing = null

  const connection = ctx.connection ?? ctx.get?.('connection')

  async function fetchUpstreamCookie(signal) {
    if (!connection || typeof connection.authenticatedUrl !== 'function') {
      throw new Error('go-bridge: connection.authenticatedUrl 不可用')
    }
    const loginUrl = connection.authenticatedUrl(origin)
    const target = new URL(loginUrl)
    return await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: upstreamHost,
          port: upstreamPort,
          path: `${target.pathname}${target.search}`,
          method: 'GET',
          signal,
          headers: {
            host: upstreamAuthority,
            accept: 'text/html,application/xhtml+xml',
          },
        },
        (res) => {
          const raw = res.headers['set-cookie'] ?? []
          const list = Array.isArray(raw) ? raw : [raw]
          const auth = list.find((item) => /^dsh-auth-[^=]+=/i.test(String(item)))
          res.on('error', reject)
          res.resume()
          if (res.statusCode !== 303 && res.statusCode !== 302) {
            const error = new Error(`go-bridge: 上游登录返回 HTTP ${res.statusCode}`)
            error.authRejected = res.statusCode === 401 || res.statusCode === 403
            reject(error)
            return
          }
          if (!auth) {
            const error = new Error('go-bridge: 上游登录没有返回 dsh-auth cookie')
            error.authRejected = true
            reject(error)
            return
          }
          resolve(String(auth).split(';')[0])
        },
      )
      req.on('error', reject)
      req.setTimeout(10000, () => req.destroy(new Error('go-bridge: 上游登录超时')))
      req.end()
    })
  }

  async function ensureUpstreamCookie() {
    if (refreshing) return await refreshing
    if (upstreamCookie && Date.now() - upstreamCookieAt < 10 * 60 * 1000) {
      return upstreamCookie
    }
    refreshing = fetchUpstreamCookie()
      .then((value) => {
        upstreamCookie = value
        upstreamCookieAt = Date.now()
        return value
      })
      .finally(() => {
        refreshing = null
      })
    return await refreshing
  }

  // 只作废本次被拒绝的 Cookie，避免并发请求清除其他请求刚刷新的凭据。
  function invalidateUpstreamCookie(rejectedCookie) {
    if (upstreamCookie === rejectedCookie) {
      upstreamCookie = ''
      upstreamCookieAt = 0
    }
  }

  // 就绪探测使用独立凭据，不刷新或作废现有客户端的缓存 Cookie。
  // 多个并发探测共享一次请求，总超时覆盖登录和认证后 HTTP 请求。
  let readinessProbe = null
  let readinessController = null

  function checkReadiness() {
    if (readinessProbe) return readinessProbe
    const controller = new AbortController()
    readinessController = controller
    const timer = setTimeout(() => controller.abort(), readinessTimeoutMs)
    timer.unref()
    const result = (upstream, auth) => ({
      ok: upstream === 'healthy' && auth === 'healthy',
      bridge: 'healthy', upstream, auth,
    })
    readinessProbe = (async () => {
      let cookie
      try {
        cookie = await fetchUpstreamCookie(controller.signal)
      } catch (error) {
        return error?.authRejected
          ? result('healthy', 'unhealthy')
          : result('unavailable', 'unknown')
      }
      try {
        const status = await new Promise((resolve, reject) => {
          const request = http.request({
            host: upstreamHost, port: upstreamPort, path: '/', method: 'GET',
            signal: controller.signal,
            headers: { host: upstreamAuthority, cookie, accept: 'text/html' },
          }, response => {
            response.on('error', reject)
            response.on('end', () => resolve(response.statusCode))
            // 仅验证响应完整结束，不缓存页面内容，也不跟随重定向。
            response.resume()
          })
          request.on('error', reject)
          request.end()
        })
        if (status >= 200 && status < 300) return result('healthy', 'healthy')
        if (status === 401 || status === 403 || (status >= 300 && status < 400)) {
          return result('healthy', 'unhealthy')
        }
        return result('unavailable', 'healthy')
      } catch {
        return result('unavailable', 'healthy')
      }
    })().finally(() => {
      clearTimeout(timer)
      // 也释放已取得响应头、但仍未结束的登录响应。
      controller.abort()
      readinessController = null
      readinessProbe = null
    })
    return readinessProbe
  }

  function authorized(req) {
    return parseCookies(req.headers.cookie).get(COOKIE_NAME) === bridgeCookie
  }

  function login(req, res) {
    let target
    try {
      target = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      writeSimple(res, 400, 'bad request\n')
      return
    }
    if (target.pathname !== '/') {
      writeSimple(res, 401, 'unauthorized\n')
      return
    }
    if (target.searchParams.get('token') !== bridgeToken) {
      writeSimple(res, 401, 'bad token\n')
      return
    }
    res.writeHead(303, {
      location: './',
      'set-cookie': setCookieHeader(bridgeCookie),
      'cache-control': 'no-store',
    })
    res.end()
  }

  function proxyHttp(req, res) {
    const method = req.method ?? 'GET'
    const safeMethod = method === 'GET' || method === 'HEAD'
    // 仅安全方法保留有限请求体；写操作始终流式传输且不自动重放。
    let chunks = safeMethod ? [] : null
    let size = 0
    let activeRequest = null
    let cancelled = false
    let timer
    const cancel = () => {
      cancelled = true
      clearTimeout(timer)
      activeRequest?.destroy()
    }
    const fail = (error) => {
      if (cancelled || res.destroyed || res.writableEnded) return
      cancel()
      if (!res.headersSent) writeSimple(res, 502, `bridge upstream error: ${error.message}\n`)
      else res.destroy(error)
    }
    const resetTimeout = () => {
      clearTimeout(timer)
      if (cancelled || res.writableEnded) return
      timer = setTimeout(() => {
        cancel()
        if (res.destroyed || res.writableEnded) return
        if (!res.headersSent) writeSimple(res, 504, 'bridge upstream timeout\n')
        else res.destroy()
      }, httpTimeoutMs)
      timer.unref()
    }
    req.on('aborted', cancel)
    res.on('finish', () => clearTimeout(timer))
    res.on('close', () => { if (!res.writableFinished) cancel() })
    resetTimeout()

    const attempt = (authCookie, retried, replayBody) => {
      if (cancelled || res.destroyed) return
      const headers = rewriteBrowserHeaders({ ...req.headers })
      delete headers.host
      delete headers.cookie
      headers.host = upstreamAuthority
      headers.cookie = authCookie
      const upstreamReq = http.request(
        {
          host: upstreamHost,
          port: upstreamPort,
          path: req.url ?? '/',
          method,
          headers,
        },
        (upstreamRes) => {
          if (cancelled || res.destroyed) { upstreamRes.destroy(); return }
          resetTimeout()
          const authFailed = upstreamRes.statusCode === 401 || upstreamRes.statusCode === 403
          if (authFailed) {
            invalidateUpstreamCookie(authCookie)
          }
          // 非安全方法即使收到 401，也无法证明业务未执行；只返回错误，
          // 下一次由客户端显式发起请求时重新认证，避免重复发送消息。
          if (!retried && safeMethod && authFailed && req.readableEnded && chunks !== null) {
            const body = Buffer.concat(chunks, size)
            chunks = null
            upstreamRes.on('error', () => {})
            activeRequest = null
            upstreamRes.resume()
            upstreamReq.destroy()
            ensureUpstreamCookie()
              .then((next) => attempt(next, true, body))
              .catch(fail)
            return
          }
          chunks = null
          const outHeaders = { ...upstreamRes.headers }
          delete outHeaders['set-cookie']
          delete outHeaders['transfer-encoding']
          upstreamRes.on('error', fail)
          // 有数据流动即刷新空闲超时，不限制正常流式响应的总时长。
          upstreamRes.on('data', resetTimeout)
          res.writeHead(upstreamRes.statusCode ?? 502, outHeaders)
          upstreamRes.pipe(res)
        },
      )
      activeRequest = upstreamReq
      upstreamReq.on('error', (error) => {
        if (activeRequest === upstreamReq) fail(error)
      })
      if (retried) {
        upstreamReq.end(replayBody)
      } else {
        req.on('data', (chunk) => {
          resetTimeout()
          if (chunks === null) return
          size += chunk.length
          if (size > MAX_REPLAY_BYTES) chunks = null
          else chunks.push(chunk)
        })
        req.pipe(upstreamReq)
      }
    }

    ensureUpstreamCookie()
      .then((cookie) => attempt(cookie, false))
      .catch(fail)
  }

  function proxyUpgrade(req, socket, head) {
    let upstreamReq = null
    let upstreamSocket = null
    let settled = false
    let timer
    // 握手期间使用绝对截止时间，包括认证和一次认证重试。
    const close = () => {
      settled = true
      clearTimeout(timer)
      upstreamReq?.destroy()
      upstreamSocket?.destroy()
      socket.destroy()
    }
    socket.on('error', close)
    socket.on('close', close)
    const rejectUpgrade = (status) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      upstreamReq?.destroy()
      if (!socket.destroyed) socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    }
    if (!authorized(req)) {
      rejectUpgrade('401 Unauthorized')
      return
    }
    timer = setTimeout(() => rejectUpgrade('504 Gateway Timeout'), wsHandshakeTimeoutMs)
    timer.unref()

    const attempt = (cookie, retried = false) => {
      if (settled || socket.destroyed) return
      const headers = rewriteBrowserHeaders({ ...req.headers })
      delete headers.host
      delete headers.cookie
      headers.host = upstreamAuthority
      headers.cookie = cookie
      const request = http.request({
        host: upstreamHost,
        port: upstreamPort,
        path: req.url ?? '/',
        method: req.method ?? 'GET',
        headers,
      })
      upstreamReq = request
      request.on('upgrade', (upstreamRes, upgradedSocket, upstreamHead) => {
        if (settled || socket.destroyed) { upgradedSocket.destroy(); return }
        settled = true
        clearTimeout(timer)
        // 成功升级后不再应用握手超时，保留正常的长时间 Agent 会话。
        upstreamSocket = upgradedSocket
        upstreamSocket.on('error', close)
        upstreamSocket.on('close', close)
        const lines = ['HTTP/1.1 101 Switching Protocols']
        for (let i = 0; i < upstreamRes.rawHeaders.length; i += 2) {
          lines.push(`${upstreamRes.rawHeaders[i]}: ${upstreamRes.rawHeaders[i + 1]}`)
        }
        socket.write(`${lines.join('\r\n')}\r\n\r\n`)
        if (upstreamHead?.length) socket.write(upstreamHead)
        if (head?.length) upstreamSocket.write(head)
        upstreamSocket.pipe(socket)
        socket.pipe(upstreamSocket)
      })
      request.on('response', (upstreamRes) => {
        if (settled || socket.destroyed) { upstreamRes.destroy(); return }
        const status = upstreamRes.statusCode ?? 502
        upstreamRes.on('error', () => {})
        upstreamRes.resume()
        if (status === 401 || status === 403) {
          invalidateUpstreamCookie(cookie)
          if (!retried) {
            upstreamReq = null
            // 仅在尚未建立 WebSocket 时重试，不重放任何已发送的会话消息。
            request.destroy()
            ensureUpstreamCookie()
              .then((next) => attempt(next, true))
              .catch(() => rejectUpgrade('502 Bad Gateway'))
            return
          }
        }
        // 握手失败只返回合法的 HTTP 状态，避免转发已解码的分块响应体。
        rejectUpgrade(`${status} ${http.STATUS_CODES[status] ?? 'Upstream Error'}`)
      })
      request.on('error', () => {
        if (upstreamReq === request) rejectUpgrade('502 Bad Gateway')
      })
      request.end()
    }
    ensureUpstreamCookie()
      .then((cookie) => attempt(cookie))
      .catch(() => rejectUpgrade('502 Bad Gateway'))
  }

  const server = http.createServer((req, res) => {
    const pathname = (() => {
      try {
        return new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      } catch {
        return '/'
      }
    })()

    if (pathname === '/healthz') {
      writeSimple(res, 200, '{"ok":true,"app":"dsh-go-bridge"}\n', {
        'content-type': 'application/json; charset=utf-8',
      })
      return
    }

    if (pathname === '/readyz') {
      if (req.method !== 'GET') {
        writeSimple(res, 405, 'GET only\n', { allow: 'GET' })
        return
      }
      void checkReadiness().then(result => {
        if (res.destroyed || res.writableEnded) return
        writeSimple(res, result.ok ? 200 : 503, `${JSON.stringify(result)}\n`, {
          'content-type': 'application/json; charset=utf-8',
        })
      })
      return
    }

    if (pathname === '/' && (req.url ?? '').includes('token=')) {
      login(req, res)
      return
    }

    if (!authorized(req)) {
      writeSimple(res, 401, 'unauthorized\n')
      return
    }

    proxyHttp(req, res)
  })
  // Node 的 server.close() 不会关闭已升级连接，需要主动跟踪并销毁。
  const sockets = new Set()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('upgrade', (req, socket, head) => proxyUpgrade(req, socket, head))

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, '127.0.0.1')
  })

  const info = {
    ok: true,
    port,
    url: `http://127.0.0.1:${port}/`,
    token: bridgeToken,
    upstream: origin,
    at: new Date().toISOString(),
  }
  if (infoFile) {
    try {
      mkdirSync(dirname(infoFile), { recursive: true })
      writeFileSync(infoFile, `${JSON.stringify(info, null, 2)}\n`, 'utf8')
    } catch {
      // ignore
    }
  }

  return {
    ...info,
    close() {
      readinessController?.abort()
      try {
        server.close()
      } catch {
        // ignore
      }
      for (const socket of sockets) socket.destroy()
      sockets.clear()
    },
  }
}
