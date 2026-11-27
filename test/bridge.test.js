import assert from 'node:assert/strict'
import { once } from 'node:events'
import http from 'node:http'
import net from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { startGoBridge } from '../lib/bridge.js'

// 每个用例独立启动模拟 Desktop 和真实 Bridge，不依赖本机 DSH。
async function fixture(t, { handle, upgrade, loginStatus = 303, loginHandle, bridgeOptions = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-bridge-test-'))
  const sockets = new Set()
  let logins = 0
  let bridge
  const upstream = http.createServer((req, res) => {
    if (req.url === '/login') {
      logins++
      if (loginHandle) return loginHandle(req, res, logins)
      res.writeHead(loginStatus, { 'set-cookie': `dsh-auth-test=auth-${logins}; Path=/` })
      res.end()
      return
    }
    handle?.(req, res)
  })
  upstream.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
  })
  if (upgrade) upstream.on('upgrade', upgrade)
  t.after(async () => {
    bridge?.close()
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => upstream.close(resolve))
    await rm(dir, { recursive: true, force: true })
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const origin = `http://127.0.0.1:${upstream.address().port}`
  // 原版不支持返回随机监听端口，因此先申请空闲端口。
  const probe = net.createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  bridge = await startGoBridge({
    ctx: { connection: { authenticatedUrl: () => `${origin}/login` } },
    web: { getOrigin: () => origin }, port, tokenFile: join(dir, 'token.txt'),
    ...bridgeOptions,
  })
  const login = await fetch(`${bridge.url}?token=${encodeURIComponent(bridge.token)}`, { redirect: 'manual', signal: AbortSignal.timeout(2000) })
  assert.equal(login.status, 303)
  const cookie = login.headers.get('set-cookie').split(';')[0]
  await login.arrayBuffer()
  return { bridge, cookie, port, upstream, get logins() { return logins } }
}

// 使用真实 HTTP 请求验证升级响应，不依赖额外的 WebSocket 库。
async function connectUpgrade(t, f) {
  const socket = net.connect(f.port, '127.0.0.1')
  socket.on('error', () => {})
  t.after(() => socket.destroy())
  await once(socket, 'connect')
  const response = new Promise((resolve, reject) => {
    let data = ''
    const timer = setTimeout(() => reject(new Error('升级响应超时')), 2000)
    socket.on('data', (chunk) => {
      data += chunk.toString()
      if (data.includes('\r\n\r\n')) { clearTimeout(timer); resolve(data) }
    })
    socket.once('close', () => { clearTimeout(timer); reject(new Error('升级响应未完成即断开')) })
  })
  socket.write(`GET /api/remote.mux HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nCookie: ${f.cookie}\r\n\r\n`)
  return { socket, response: await response }
}

function closedWithin(socket, ms = 1000) {
  if (socket.destroyed) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Socket 未在限定时间内关闭')), ms)
    socket.once('close', () => { clearTimeout(timer); resolve() })
  })
}

// 上一轮曾要求 POST 自动重放；本轮改为至多转发一次，避免重复执行业务。
test('P1: POST 401 不自动重放，下一次显式请求使用新 Cookie', async t => {
  const bodies = []
  const cookies = []
  const f = await fixture(t, { handle(req, res) {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      bodies.push(Buffer.concat(chunks))
      cookies.push(req.headers.cookie)
      res.writeHead(bodies.length === 1 ? 401 : 200)
      res.end('response')
    })
  } })
  const body = Buffer.from('手机发送消息：回归测试\n')
  const send = () => fetch(`${f.bridge.url}rpc`, { method: 'POST', headers: { cookie: f.cookie }, body, signal: AbortSignal.timeout(2000) })
  const first = await send()
  assert.equal(first.status, 401)
  assert.equal(await first.text(), 'response')
  assert.deepEqual(bodies, [body])
  const next = await send()
  assert.equal(next.status, 200)
  assert.equal(await next.text(), 'response')
  assert.equal(f.logins, 2)
  assert.deepEqual(bodies, [body, body])
  assert.deepEqual(cookies, ['dsh-auth-test=auth-1', 'dsh-auth-test=auth-2'])
})

test('P1: close() 必须断开已经升级的客户端和上游 Socket', async t => {
  let upstreamSocket
  const f = await fixture(t, { upgrade(req, socket) {
    upstreamSocket = socket
    // 模拟上游持续读取 WebSocket，才能收到对端 FIN。
    socket.on('end', () => socket.destroy())
    socket.resume()
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n')
  } })
  const { socket, response } = await connectUpgrade(t, f)
  assert.match(response, /^HTTP\/1\.1 101 /)
  const closed = Promise.all([closedWithin(socket), closedWithin(upstreamSocket)])
  f.bridge.close()
  await closed
})

test('P1: WebSocket 上游认证 503 应返回 502 且无未捕获异常', async t => {
  const f = await fixture(t, { loginStatus: 503 })
  const { socket, response } = await connectUpgrade(t, f)
  assert.match(response, /^HTTP\/1\.1 502 /)
  await closedWithin(socket)
  // node:test 会将未捕获异常判为失败；同时确认服务还能正常响应。
  const health = await fetch(`${f.bridge.url}healthz`, { signal: AbortSignal.timeout(1000) })
  assert.equal(health.status, 200)
  await health.arrayBuffer()
})

test('POST 403 不应自动重复提交非幂等操作', async t => {
  let calls = 0
  const f = await fixture(t, { handle(req, res) {
    req.resume()
    req.on('end', () => { calls++; res.writeHead(403); res.end('forbidden') })
  } })
  const response = await fetch(`${f.bridge.url}rpc`, { method: 'POST', headers: { cookie: f.cookie }, body: 'payload', signal: AbortSignal.timeout(2000) })
  assert.equal(response.status, 403)
  assert.equal(await response.text(), 'forbidden')
  assert.equal(calls, 1)
})

test('大请求 POST 仍完整流式转发，但不自动重放', async t => {
  const lengths = []
  const f = await fixture(t, { handle(req, res) {
    let length = 0
    req.on('data', chunk => { length += chunk.length })
    req.on('end', () => { lengths.push(length); res.writeHead(401); res.end('expired') })
  } })
  const body = Buffer.alloc(1024 * 1024 + 1, 97)
  const response = await fetch(`${f.bridge.url}rpc`, { method: 'POST', headers: { cookie: f.cookie }, body, signal: AbortSignal.timeout(2000) })
  assert.equal(response.status, 401)
  assert.equal(await response.text(), 'expired')
  assert.deepEqual(lengths, [body.length])
})

test('GET 403 仍可刷新 Cookie 并重试一次', async t => {
  const cookies = []
  const f = await fixture(t, { handle(req, res) {
    req.resume()
    req.on('end', () => {
      cookies.push(req.headers.cookie)
      res.writeHead(cookies.length === 1 ? 403 : 200)
      res.end('ok')
    })
  } })
  const response = await fetch(`${f.bridge.url}rpc`, { headers: { cookie: f.cookie }, signal: AbortSignal.timeout(2000) })
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'ok')
  assert.deepEqual(cookies, ['dsh-auth-test=auth-1', 'dsh-auth-test=auth-2'])
})

// 模拟真正的升级成功响应；连接保持打开，直到客户端退出。
function acceptUpgrade(socket) {
  socket.on('end', () => socket.destroy())
  socket.resume()
  socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n')
}

for (const status of [401, 403]) {
  test(`P1: WebSocket ${status} 刷新 Cookie 后重新握手`, async t => {
    const cookies = []
    const f = await fixture(t, { upgrade(req, socket) {
      cookies.push(req.headers.cookie)
      if (cookies.length === 1) socket.end(`HTTP/1.1 ${status} Rejected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)
      else acceptUpgrade(socket)
    } })
    const { response } = await connectUpgrade(t, f)
    assert.match(response, /^HTTP\/1\.1 101 /)
    assert.equal(f.logins, 2)
    assert.deepEqual(cookies, ['dsh-auth-test=auth-1', 'dsh-auth-test=auth-2'])
  })
}

test('WebSocket 持续 401 时最多重试一次', async t => {
  let attempts = 0
  const f = await fixture(t, { upgrade(req, socket) {
    attempts++
    socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
  } })
  const { socket, response } = await connectUpgrade(t, f)
  assert.match(response, /^HTTP\/1\.1 401 /)
  await closedWithin(socket)
  assert.equal(attempts, 2)
  assert.equal(f.logins, 2)
})

test('P1: HTTP 上游未返回响应头时返回 504 并关闭上游请求', async t => {
  let closed = false
  const f = await fixture(t, { bridgeOptions: { httpTimeoutMs: 150 }, handle(req, res) {
    res.on('close', () => { closed = true })
    req.resume()
  } })
  const response = await fetch(`${f.bridge.url}rpc`, { headers: { cookie: f.cookie }, signal: AbortSignal.timeout(2000) })
  assert.equal(response.status, 504)
  await response.arrayBuffer()
  for (let i = 0; i < 20 && !closed; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(closed, true)
})

test('HTTP 已返回响应头但响应体停滞时主动断开', async t => {
  let closed = false
  const f = await fixture(t, { bridgeOptions: { httpTimeoutMs: 150 }, handle(req, res) {
    res.on('close', () => { closed = true })
    res.writeHead(200)
    res.write('partial')
  } })
  const signal = AbortSignal.timeout(2000)
  const response = await fetch(`${f.bridge.url}rpc`, { headers: { cookie: f.cookie }, signal })
  assert.equal(response.status, 200)
  await assert.rejects(response.text())
  assert.equal(signal.aborted, false, '必须由 Bridge 先断开，而非测试客户端超时')
  for (let i = 0; i < 20 && !closed; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(closed, true)
})

test('HTTP 持续有数据时不受总时长限制', async t => {
  const f = await fixture(t, { bridgeOptions: { httpTimeoutMs: 200 }, handle(req, res) {
    res.writeHead(200)
    res.write('a')
    let count = 0
    const timer = setInterval(() => {
      if (++count === 6) { clearInterval(timer); res.end('z') }
      else res.write('b')
    }, 70)
    res.on('close', () => clearInterval(timer))
  } })
  const response = await fetch(`${f.bridge.url}rpc`, { headers: { cookie: f.cookie }, signal: AbortSignal.timeout(2000) })
  assert.equal(await response.text(), 'abbbbbz')
})

test('P1: WebSocket 上游未完成握手时返回 504 并释放连接', async t => {
  let closed = false
  const f = await fixture(t, { bridgeOptions: { wsHandshakeTimeoutMs: 150 }, upgrade(req, socket) {
    socket.on('end', () => socket.destroy())
    socket.on('close', () => { closed = true })
    socket.resume()
  } })
  const { socket, response } = await connectUpgrade(t, f)
  assert.match(response, /^HTTP\/1\.1 504 /)
  await closedWithin(socket)
  for (let i = 0; i < 20 && !closed; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(closed, true)
})

test('WebSocket 握手成功后不因握手计时器而断线', async t => {
  const f = await fixture(t, { bridgeOptions: { wsHandshakeTimeoutMs: 150 }, upgrade(req, socket) { acceptUpgrade(socket) } })
  const { socket, response } = await connectUpgrade(t, f)
  assert.match(response, /^HTTP\/1\.1 101 /)
  await new Promise(r => setTimeout(r, 350))
  assert.equal(socket.destroyed, false)
})

// 就绪检查不依赖手机登录，也不暴露上游凭据。
async function readiness(f) {
  const res = await fetch(`${f.bridge.url}readyz`, { signal: AbortSignal.timeout(2000) })
  return { status: res.status, body: await res.json(), cache: res.headers.get('cache-control') }
}

test('readyz: 登录并验证认证后的上游 HTTP 服务', async t => {
  let probes = 0
  const f = await fixture(t, { handle(req, res) {
    probes++
    assert.equal(req.url, '/')
    assert.equal(req.headers.cookie, 'dsh-auth-test=auth-1')
    res.end('desktop')
  } })
  assert.deepEqual(await readiness(f), { status: 200, body: { ok: true, bridge: 'healthy', upstream: 'healthy', auth: 'healthy' }, cache: 'no-store' })
  assert.equal(probes, 1)
  assert.equal(f.logins, 1)
})

for (const [name, options, expected] of [
  ['认证拒绝', { loginStatus: 401 }, { upstream: 'healthy', auth: 'unhealthy' }],
  ['登录未返回 Cookie', { loginHandle(req, res) { res.writeHead(303); res.end() } }, { upstream: 'healthy', auth: 'unhealthy' }],
  ['登录服务 503', { loginStatus: 503 }, { upstream: 'unavailable', auth: 'unknown' }],
  ['已认证请求仍被拒绝', { handle(req, res) { res.writeHead(403); res.end() } }, { upstream: 'healthy', auth: 'unhealthy' }],
  ['认证后上游 500', { handle(req, res) { res.writeHead(500); res.end() } }, { upstream: 'unavailable', auth: 'healthy' }],
  ['上游根路径重定向', { handle(req, res) { res.writeHead(303, { location: '/login' }); res.end() } }, { upstream: 'healthy', auth: 'unhealthy' }],
]) {
  test(`readyz: ${name} 返回 503，healthz 仍为 200`, async t => {
    const f = await fixture(t, options)
    assert.deepEqual(await readiness(f), { status: 503, body: { ok: false, bridge: 'healthy', ...expected }, cache: 'no-store' })
    const live = await fetch(`${f.bridge.url}healthz`)
    assert.equal(live.status, 200)
    assert.deepEqual(await live.json(), { ok: true, app: 'dsh-go-bridge' })
  })
}

for (const phase of ['login', 'root']) {
  test(`readyz: ${phase} 无响应时限时返回并释放上游连接`, async t => {
    let closed = false
    const stall = (req, res) => { res.on('close', () => { closed = true }) }
    const f = await fixture(t, { bridgeOptions: { readinessTimeoutMs: 150 }, ...(phase === 'login' ? { loginHandle: stall } : { handle: stall }) })
    const result = await readiness(f)
    assert.equal(result.status, 503)
    assert.equal(result.body.upstream, 'unavailable')
    assert.equal(result.body.auth, phase === 'login' ? 'unknown' : 'healthy')
    for (let i = 0; i < 20 && !closed; i++) await new Promise(r => setTimeout(r, 20))
    assert.equal(closed, true)
  })
}

test('readyz: 上游恢复后无需重启 Bridge 即可重新就绪', async t => {
  let healthy = false
  const f = await fixture(t, { handle(req, res) { res.writeHead(healthy ? 200 : 503); res.end() } })
  assert.equal((await readiness(f)).status, 503)
  healthy = true
  assert.equal((await readiness(f)).status, 200)
})

test('readyz: 并发探测共用一次上游检查', async t => {
  const f = await fixture(t, { handle(req, res) { setTimeout(() => res.end('ok'), 100) } })
  const results = await Promise.all(Array.from({ length: 5 }, () => readiness(f)))
  assert.ok(results.every(r => r.status === 200))
  assert.equal(f.logins, 1)
})

test('readyz: 上游停止监听时返回 503', async t => {
  const f = await fixture(t)
  await new Promise(resolve => f.upstream.close(resolve))
  assert.deepEqual((await readiness(f)).body, { ok: false, bridge: 'healthy', upstream: 'unavailable', auth: 'unknown' })
})

test('readyz: 上游仅返回响应头和部分正文时不能误报健康', async t => {
  const f = await fixture(t, { bridgeOptions: { readinessTimeoutMs: 150 }, handle(req, res) { res.writeHead(200); res.write('partial') } })
  assert.equal((await readiness(f)).status, 503)
})

test('readyz: 不替换正常代理正在使用的认证 Cookie', async t => {
  const cookies = []
  const f = await fixture(t, { handle(req, res) { cookies.push(req.headers.cookie); res.end('ok') } })
  const proxy = async () => {
    const r = await fetch(`${f.bridge.url}rpc`, { headers: { cookie: f.cookie } })
    assert.equal(r.status, 200)
    await r.text()
  }
  await proxy()
  assert.equal((await readiness(f)).status, 200)
  await proxy()
  assert.deepEqual(cookies, ['dsh-auth-test=auth-1', 'dsh-auth-test=auth-2', 'dsh-auth-test=auth-1'])
})

test('readyz: 插件关闭时立即取消尚未完成的探测', async t => {
  let started, closed
  const start = new Promise(resolve => { started = resolve })
  const end = new Promise(resolve => { closed = resolve })
  const f = await fixture(t, { loginHandle(req, res) { res.on('close', closed); started() } })
  const pending = readiness(f).catch(error => error)
  await start
  f.bridge.close()
  const timer = AbortSignal.timeout(1000)
  await Promise.race([end, new Promise((_, reject) => timer.addEventListener('abort', () => reject(new Error('探测未取消')), { once: true }))])
  assert.ok(await pending instanceof Error)
})

test('readyz: 非 GET 请求返回 405 且不启动上游认证', async t => {
  const f = await fixture(t)
  const response = await fetch(`${f.bridge.url}readyz`, { method: 'POST' })
  assert.equal(response.status, 405)
  assert.equal(response.headers.get('allow'), 'GET')
  await response.text()
  assert.equal(f.logins, 0)
})
