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
async function fixture(t, { handle, upgrade, loginStatus = 303 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-bridge-test-'))
  const sockets = new Set()
  let logins = 0
  let bridge
  const upstream = http.createServer((req, res) => {
    if (req.url === '/login') {
      logins++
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
  })
  const login = await fetch(`${bridge.url}?token=${encodeURIComponent(bridge.token)}`, { redirect: 'manual', signal: AbortSignal.timeout(2000) })
  assert.equal(login.status, 303)
  const cookie = login.headers.get('set-cookie').split(';')[0]
  await login.arrayBuffer()
  return { bridge, cookie, port, get logins() { return logins } }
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

test('P1: POST 遇到上游 401 后重试必须完整重放请求体', async t => {
  const bodies = []
  const f = await fixture(t, { handle(req, res) {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      bodies.push(Buffer.concat(chunks))
      res.writeHead(bodies.length === 1 ? 401 : 200)
      res.end('response')
    })
  } })
  const body = Buffer.from('手机发送消息：回归测试\n')
  const response = await fetch(`${f.bridge.url}rpc`, { method: 'POST', headers: { cookie: f.cookie }, body, signal: AbortSignal.timeout(2000) })
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'response')
  assert.equal(f.logins, 2)
  assert.deepEqual(bodies, [body, body])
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

test('超过重试缓存上限的 POST 仍正常转发，但不自动重放', async t => {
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
