// Host half unit tests for the sessionMove feature (session-move-host.js).
//
// Every case builds a throw-away DSH home (`<tmp>/dsh-home/sessions`), real
// workspace directories and a real zstd-framed session log on disk, then drives
// the core with a counting `io` wrapper and fake services (registry /
// persistence / sessions / agents / workingDirectory / waterfall).
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Readable } from 'node:stream'
import { zstdCompressSync, constants as zlibConstants } from 'node:zlib'

const {
  createSessionMoveCore,
  mountSessionMoveHost,
  canonicalPath,
  samePath,
  projectKey,
  encodeSegment,
  scanZstdFrames,
  inspectHeader,
  rewriteHeaderCwd,
  checkGitBoundary,
  statusFor,
  SESSION_MOVE_WORKSPACES_PATH,
  SESSION_MOVE_MOVE_PATH,
  SESSION_MOVE_DIAGNOSTICS_PATH,
  SESSION_MOVE_HEADER,
  STAGING_DIRNAME,
} = await import('../session-move-host.js')

const { checkSessionMoveRequest, isAllowedHostName } = await import('../guard.js')

const CHECKSUM_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }
/* ------------------------------------------------------------------ */
/* Harness                                                             */
/* ------------------------------------------------------------------ */

function makeTempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'smove-host-'))
  const home = join(dir, 'dsh-home')
  const sessions = join(home, 'sessions')
  mkdirSync(sessions, { recursive: true })
  const workspacesDir = join(dir, 'workspaces')
  mkdirSync(workspacesDir, { recursive: true })
  return {
    dir,
    home,
    sessions,
    workspacesDir,
    cleanup() {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch (error) {
        // Windows may hold a handle briefly; the OS temp cleaner will finish it.
      }
    },
  }
}

function zstdFrame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), CHECKSUM_OPTIONS)
}

/** Write a real multi-frame zstd session log at the header-derived location. */
function writeSessionLog(home, cwd, sessionId, { header, eventFrames } = {}) {
  const dir = join(home, 'sessions', projectKey(cwd), encodeSegment(sessionId))
  mkdirSync(dir, { recursive: true })
  const resolvedHeader = header || { type: 'session', version: 4, id: sessionId, cwd, createdAt: 1700000000000 }
  const frames = [zstdFrame(`${JSON.stringify(resolvedHeader)}\n`)]
  for (const frame of eventFrames || []) {
    frames.push(Buffer.isBuffer(frame) ? frame : zstdFrame(frame))
  }
  const file = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(file, Buffer.concat(frames))
  return { dir, file, header: resolvedHeader }
}

function locateLogOnDisk(home, sessionId) {
  const root = join(home, 'sessions')
  let entries = []
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    return null
  }
  const encoded = encodeSegment(sessionId)
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(root, entry.name, encoded)
    const file = join(dir, 'session.v4.jsonl.zstd')
    if (existsSync(file)) return { dir, file }
  }
  return null
}

function snapshotFromDisk(home, sessionId) {
  const found = locateLogOnDisk(home, sessionId)
  if (!found) return undefined
  const buffer = readFileSync(found.file)
  const { header } = inspectHeader(buffer, true)
  return { header, sizeBytes: buffer.length, formatStatus: 'current' }
}

function makeIo(overrides = {}) {
  const counts = { mkdir: 0, rename: 0, writeFile: 0, readFile: 0, readdir: 0, stat: 0 }
  const calls = { mkdir: [], rename: [], writeFile: [] }
  const io = {
    counts,
    calls,
    async readFile(...args) {
      counts.readFile += 1
      return (overrides.readFile || realReadFile)(...args)
    },
    async writeFile(...args) {
      counts.writeFile += 1
      calls.writeFile.push(args[0])
      if (overrides.writeFile) await overrides.writeFile(...args)
      return realWriteFile(...args)
    },
    async mkdir(...args) {
      counts.mkdir += 1
      calls.mkdir.push(args[0])
      if (overrides.mkdir) await overrides.mkdir(...args)
      return realMkdir(...args)
    },
    async rename(from, to) {
      counts.rename += 1
      calls.rename.push([from, to])
      if (overrides.rename) await overrides.rename(from, to)
      return realRename(from, to)
    },
    async readdir(...args) {
      counts.readdir += 1
      return realReaddir(...args)
    },
    async realpath(...args) {
      return realRealpath(...args)
    },
    async stat(...args) {
      counts.stat += 1
      return realStat(...args)
    },
  }
  return io
}

const realImports = await import('node:fs/promises')
const realReadFile = realImports.readFile
const realWriteFile = realImports.writeFile
const realMkdir = realImports.mkdir
const realRename = realImports.rename
const realReaddir = realImports.readdir
const realRealpath = realImports.realpath
const realStat = realImports.stat

function makeWorkspace(id, path, opts = {}) {
  const ws = {
    id,
    title: opts.title || id,
    path,
    sessionIds: [...(opts.sessionIds || [])],
    statusCalls: 0,
    attachCalls: [],
    detachCalls: [],
    mutateCalls: [],
    attachImpl: opts.attachImpl,
    detachImpl: opts.detachImpl,
    async status() {
      ws.statusCalls += 1
      if (opts.statusImpl) return opts.statusImpl()
      return opts.status === undefined ? 'ok' : opts.status
    },
    async attachSession(sessionId) {
      ws.attachCalls.push(sessionId)
      if (ws.attachImpl) return ws.attachImpl(sessionId)
      if (!ws.sessionIds.includes(sessionId)) ws.sessionIds.push(sessionId)
    },
    async detachSession(sessionId) {
      ws.detachCalls.push(sessionId)
      if (ws.detachImpl) return ws.detachImpl(sessionId)
      const index = ws.sessionIds.indexOf(sessionId)
      if (index >= 0) ws.sessionIds.splice(index, 1)
    },
    async mutate(callback) {
      ws.mutateCalls.push(callback)
      const snapshot = { sessionIds: [...ws.sessionIds] }
      callback(snapshot)
      ws.sessionIds = snapshot.sessionIds
    },
  }
  if (opts.noStatus === true) delete ws.status
  return ws
}

function makeRegistry(workspaces) {
  const byId = new Map(workspaces.map((ws) => [ws.id, ws]))
  const registry = {
    getCalls: 0,
    listCalls: 0,
    headers: new Map(),
    sessionPaths: new Map(),
    missingSessionPaths: new Set(),
    invalidSessionPaths: new Map(),
    table: new Map(workspaces.map((ws) => [ws.id, ws])),
    get(id) {
      registry.getCalls += 1
      return byId.get(id)
    },
    list() {
      registry.listCalls += 1
      return workspaces.slice()
    },
  }
  return registry
}

function makePersistence(home, opts = {}) {
  const state = { statCalls: 0, openCalls: [], writeAppends: [], reads: 0, writes: 0 }
  const persistence = {
    state,
    tracker: opts.tracker,
    async stat(sessionId) {
      state.statCalls += 1
      if (opts.statImpl) return opts.statImpl(sessionId)
      return snapshotFromDisk(home, sessionId)
    },
    async open(sessionId, mode) {
      state.openCalls.push([sessionId, mode])
      if (opts.openImpl) return opts.openImpl(sessionId, mode)
      if (mode === 'read') {
        state.reads += 1
        return {
          async read() {
            return { events: typeof opts.events === 'function' ? opts.events() : (opts.events || []) }
          },
          async close() {},
        }
      }
      state.writes += 1
      return {
        async append(events) {
          state.writeAppends.push(...events)
        },
        async flush() {},
        async close() {},
      }
    },
  }
  return persistence
}

function makeSessions(opts = {}) {
  const map = new Map(opts.live || [])
  const svc = {
    map,
    flushCalls: [],
    get(id) {
      return map.get(id)
    },
    async flush(session) {
      svc.flushCalls.push(session)
    },
  }
  if (opts.noFlush === true) delete svc.flush
  return svc
}

function makeAgents(opts = {}) {
  const map = new Map(opts.live || [])
  return {
    map,
    get(id) {
      return map.get(id)
    },
  }
}

function makeWorkingDirectory(opts = {}) {
  const svc = {
    getCalls: [],
    setCalls: [],
    async get(obj) {
      svc.getCalls.push(obj)
      if (opts.getImpl) return opts.getImpl(obj)
      return undefined
    },
    async set(obj, path) {
      svc.setCalls.push([obj, path])
      if (opts.setImpl) return opts.setImpl(obj, path)
    },
  }
  return svc
}

function makeCtx(services, opts = {}) {
  const ctx = {
    logger: {
      warns: [],
      infos: [],
      warn(message) { ctx.logger.warns.push(String(message)) },
      info(message) { ctx.logger.infos.push(String(message)) },
    },
    waterfallCalls: [],
    get(name) {
      return services[name]
    },
  }
  if (opts.noWaterfall !== true) {
    ctx.waterfall = async function (name, payload, next) {
      ctx.waterfallCalls.push([name, payload])
      if (opts.waterfallThrows) throw new Error('waterfall exploded')
      if (opts.waterfallImpl) return opts.waterfallImpl(name, payload, next)
      return []
    }
  }
  return ctx
}

function makeWorld(config = {}) {
  const sessionId = config.sessionId || 's1'
  const tmp = makeTempHome()
  const dirA = config.dirA || join(tmp.workspacesDir, 'wsA')
  const dirB = config.dirB || join(tmp.workspacesDir, 'wsB')
  if (config.makeDirs !== false) {
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
  }
  const header = config.header || { type: 'session', version: 4, id: sessionId, cwd: dirA, createdAt: 1700000000000 }
  const eventFrames = config.eventFrames || [
    `${JSON.stringify({ type: 'turn/start', seq: 0, data: { turn: 1, note: '中文事件' } })}\n${JSON.stringify({ type: 'turn/end', seq: 1, data: { turn: 1 } })}\n`,
    `${JSON.stringify({ type: 'user/message', seq: 2, data: { text: '多行\n第二行' } })}\n`,
  ]
  const log = writeSessionLog(tmp.home, header.cwd, header.id, { header, eventFrames })
  const wsA = makeWorkspace('wsA', dirA, {
    title: '项目A',
    sessionIds: config.ledgerA !== undefined ? config.ledgerA : [sessionId],
    ...(config.wsAOpts || {}),
  })
  const wsB = makeWorkspace('wsB', dirB, {
    title: '项目B',
    sessionIds: config.ledgerB !== undefined ? config.ledgerB : [],
    ...(config.wsBOpts || {}),
  })
  const workspaces = config.workspaces || [wsA, wsB]
  const registry = makeRegistry(workspaces)
  registry.headers.set(header.id, header)
  registry.sessionPaths.set(header.id, header.cwd)
  const io = config.io || makeIo()
  const persistence = config.persistence || makePersistence(tmp.home, config.persistenceOpts || {})
  const sessions = config.sessions || makeSessions()
  const agents = config.agents || makeAgents()
  const workingDirectory = config.workingDirectory || makeWorkingDirectory()
  const services = {
    workspaceRegistry: registry,
    sessionPersistence: persistence,
    sessions,
    agents,
    workingDirectory,
    ...(config.extraServices || {}),
  }
  for (const name of config.removeServices || []) delete services[name]
  const ctx = makeCtx(services, config.ctxOpts || {})
  const core = createSessionMoveCore(ctx, { io, dshHome: tmp.home, gitDeps: config.gitDeps })
  return {
    tmp, dirA, dirB, header, log, wsA, wsB, workspaces, registry, io, persistence,
    sessions, agents, workingDirectory, services, ctx, core, sessionId,
  }
}

function readLogHeader(file) {
  const buffer = readFileSync(file)
  return inspectHeader(buffer, true)
}

function makeReq({ method = 'GET', url = '/', headers = {}, body, chunks } = {}) {
  const list = chunks || (body === undefined ? [] : [Buffer.from(body, 'utf8')])
  const stream = Readable.from(list)
  stream.method = method
  stream.url = url
  stream.headers = headers
  return stream
}

function makeRes() {
  let settle
  const done = new Promise((resolve) => { settle = resolve })
  return {
    statusCode: 0,
    headers: null,
    body: '',
    done,
    writeHead(status, headers) { this.statusCode = status; this.headers = headers },
    end(body) { this.body = body || ''; settle(this) },
  }
}

async function callRoute(routes, path, request = {}) {
  const route = routes.find((entry) => entry.path === path)
  assert.ok(route, 'route registered: ' + path)
  const res = makeRes()
  route.handler(makeReq(request), res)
  await res.done
  return { status: res.statusCode, headers: res.headers, json: res.body ? JSON.parse(res.body) : null }
}

function mountTestHost(ctx, extra = {}) {
  const routes = []
  const disposers = []
  ctx.webServer = {
    register(route) {
      routes.push(route)
      const dispose = () => { const index = routes.indexOf(route); if (index >= 0) routes.splice(index, 1) }
      disposers.push(dispose)
      return dispose
    },
  }
  mountSessionMoveHost(ctx, {
    checkRequest: checkSessionMoveRequest,
    dshHome: extra.dshHome,
    io: extra.io,
    autoRecover: extra.autoRecover === true,
    ...(extra.options || {}),
  })
  return { routes, disposers }
}

const GOOD_HOST = { host: '127.0.0.1:3456' }
const GOOD_POST_HEADERS = {
  ...GOOD_HOST,
  'content-type': 'application/json',
  [SESSION_MOVE_HEADER]: '1',
}

/* ------------------------------------------------------------------ */
/* 1. zstd multi-frame round trip                                      */
/* ------------------------------------------------------------------ */

test('zstd 多帧 round-trip：移动后 header cwd 正确、id 不变、第 2/3 帧字节逐字节相等、帧数一致', async () => {
  const w = makeWorld()
  try {
    const before = readFileSync(w.log.file)
    const framesBefore = scanZstdFrames(before).frames
    assert.equal(framesBefore.length, 3, 'synthetic log must hold 3 frames')
    const tailBefore = before.subarray(framesBefore[0].end)
    const frame2Before = before.subarray(framesBefore[1].start, framesBefore[1].end)
    const frame3Before = before.subarray(framesBefore[2].start, framesBefore[2].end)

    const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.moved, true)

    const newFile = join(w.tmp.home, 'sessions', projectKey(w.dirB), encodeSegment(w.sessionId), 'session.v4.jsonl.zstd')
    assert.ok(existsSync(newFile), 'log moved under target projectKey')
    assert.equal(existsSync(w.log.file), false, 'old session dir is gone')
    const after = readFileSync(newFile)
    const framesAfter = scanZstdFrames(after).frames
    assert.equal(framesAfter.length, 3, 'frame count preserved')
    const inspected = inspectHeader(after, true)
    assert.equal(inspected.header.cwd, w.dirB)
    assert.equal(inspected.header.id, w.sessionId)
    assert.equal(inspected.header.type, 'session')
    assert.deepEqual(after.subarray(framesAfter[0].end), tailBefore, 'bytes after the header frame are identical')
    // Byte equality of each following frame: first frame end + frame1/2 slices.
    const frame2After = after.subarray(framesAfter[1].start, framesAfter[1].end)
    const frame3After = after.subarray(framesAfter[2].start, framesAfter[2].end)
    assert.ok(frame2After.equals(frame2Before), 'frame 2 bytes identical')
    assert.ok(frame3After.equals(frame3Before), 'frame 3 bytes identical')
    // Chinese text still decodes out of frame 2/3.
    const zstdDecompressSync = (await import('node:zlib')).zstdDecompressSync
    assert.match(zstdDecompressSync(frame2After).toString('utf8'), /中文事件/)
    assert.match(zstdDecompressSync(frame3After).toString('utf8'), /多行/)
  } finally {
    w.tmp.cleanup()
  }
})

/* ------------------------------------------------------------------ */
/* 2. header rewrite on a fixture copy                                 */
/* ------------------------------------------------------------------ */

test('首帧 cwd 重写：只读复制的合成日志改 header 后其余字节完全一致且可解压出 header', async () => {
  const work = mkdtempSync(join(tmpdir(), 'smove-fixture-'))
  try {
    const fixtureDir = join(work, 'fixture')
    mkdirSync(fixtureDir, { recursive: true })
    const fixture = join(fixtureDir, 'session.v4.jsonl.zstd')
    const header = { type: 'session', version: 4, id: 'fixture-session', cwd: 'D:\\Work\\ProjectA', createdAt: 1700000000000 }
    const fixtureFrames = [
      zstdFrame(`${JSON.stringify(header)}\n`),
      zstdFrame('{"type":"event","text":"中文事件"}\n'),
      zstdFrame('{"type":"event","text":"多行\\n第二行"}\n'),
    ]
    const fixtureBytes = Buffer.concat(fixtureFrames)
    writeFileSync(fixture, fixtureBytes)
    const copy = join(work, 'fixture-copy.zstd')
    const originalSize = fixtureBytes.length
    writeFileSync(copy, fixtureBytes) // read-only copy
    const before = readFileSync(copy)
    const framesBefore = scanZstdFrames(before).frames
    assert.ok(framesBefore.length >= 2, 'fixture has a header frame and event frames')
    const headBefore = inspectHeader(before, true)
    assert.equal(headBefore.header.type, 'session')
    assert.equal(typeof headBefore.header.cwd, 'string')
    assert.equal(typeof headBefore.header.id, 'string')

    const targetCwd = 'D:\\Work\\Target B'
    await rewriteHeaderCwd(copy, true, targetCwd)

    const after = readFileSync(copy)
    const framesAfter = scanZstdFrames(after).frames
    assert.equal(framesAfter.length, framesBefore.length, 'frame count unchanged')
    const headAfter = inspectHeader(after, true)
    assert.equal(headAfter.header.cwd, targetCwd)
    const expected = { ...headBefore.header, cwd: targetCwd }
    assert.deepEqual(headAfter.header, expected, 'only cwd changed in the header')
    const tailBefore = before.subarray(framesBefore[0].end)
    const tailAfter = after.subarray(framesAfter[0].end)
    assert.ok(tailAfter.equals(tailBefore), 'every byte after the header frame is identical')
    // The rewritten header frame decompresses cleanly and ends with one newline.
    const { zstdDecompressSync } = await import('node:zlib')
    const plain = zstdDecompressSync(after.subarray(framesAfter[0].start, framesAfter[0].end))
    assert.equal(plain[plain.length - 1], 10)
    assert.equal(JSON.parse(plain.subarray(0, plain.length - 1).toString('utf8')).cwd, targetCwd)
    assert.equal(readFileSync(fixture).length, originalSize, 'read-only fixture unchanged')
  } finally {
    try { rmSync(work, { recursive: true, force: true }) } catch (error) {}
  }
})

/* ------------------------------------------------------------------ */
/* 3. projectKey / encodeSegment                                       */
/* ------------------------------------------------------------------ */

test('projectKey / encodeSegment：中文、空格、~、反斜杠、盘符路径编码正确', () => {
  assert.equal(projectKey('D:\\Work Dir\\proj~1'), '--D-Work~0020Dir-proj~007E1--')
  assert.equal(projectKey('/home/a/'), '--home-a---')
  assert.equal(projectKey('D:\\项目\\a b'), '--D-~9879~76EE-a~0020b--')
  assert.equal(projectKey('C:\\'), '--C---')
  assert.equal(encodeSegment('中文 ~'), '~4E2D~6587~0020~007E')
  assert.equal(encodeSegment('.'), '~002E')
  assert.equal(encodeSegment('..'), '~002E~002E')
  assert.equal(encodeSegment('abc-1_2.Z'), 'abc-1_2.Z')
  assert.equal(encodeSegment('a\\b/c:d'), 'a~005Cb~002Fc~003Ad')
  assert.throws(() => encodeSegment(''), /empty path segment/)
  assert.throws(() => projectKey(''), /empty project path/)
})

/* ------------------------------------------------------------------ */
/* 4. B4 canonicalPath + idempotent same-workspace no-op               */
/* ------------------------------------------------------------------ */

test('B4 canonicalPath/samePath：大小写、尾斜杠、realpath 失败回退 resolve 均判同一路径', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'smove-canon-'))
  try {
    const sub = join(dir, 'MixedCase')
    mkdirSync(sub)
    const canonical = await canonicalPath(sub)
    assert.equal(canonical, canonical.toLowerCase())
    assert.equal(await samePath(sub, sub.toUpperCase()), true, 'case-insensitive on win32')
    assert.equal(await samePath(sub + '\\', sub), true, 'trailing separator ignored')
    assert.equal(await samePath(sub + '/', sub), true, 'forward slash trailing ignored')
    // realpath fails for missing paths -> falls back to resolve+normalize.
    assert.equal(await samePath('C:\\NoSuchDir\\\\X\\', 'c:/nosuchdir/x'), true)
    assert.equal(await samePath('C:\\NoSuchDir\\X', 'C:\\NoSuchDir\\Y'), false)
    assert.equal(await samePath('', sub), false)
    assert.equal(await samePath(null, sub), false)
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch (error) {}
  }
})

test('B4 幂等：target 属于 sourceWorkspaceIds 时直接 moved:false 且 io 写调用为 0', async () => {
  const w = makeWorld()
  try {
    const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsA' })
    assert.equal(result.ok, true)
    assert.equal(result.moved, false)
    assert.equal(result.code, 'session/same-workspace')
    assert.equal(w.io.counts.mkdir, 0)
    assert.equal(w.io.counts.rename, 0)
    assert.equal(w.io.counts.writeFile, 0)
    assert.equal(w.wsA.attachCalls.length, 0)
    assert.deepEqual(w.wsA.sessionIds, [w.sessionId])
    assert.ok(existsSync(w.log.file), 'source log untouched')
  } finally {
    w.tmp.cleanup()
  }
})

test('B4 幂等：header.cwd 大小写/尾斜杠不同但 canonical 相同也判 same-workspace（零写盘）', async () => {
  const tmp = makeTempHome()
  try {
    const dirA = join(tmp.workspacesDir, 'WsA')
    const dirB = join(tmp.workspacesDir, 'wsB')
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
    const headerCwd = `${dirA.toUpperCase()}\\`
    const header = { type: 'session', version: 4, id: 's-case', cwd: headerCwd, createdAt: 1 }
    const log = writeSessionLog(tmp.home, headerCwd, 's-case', { header })
    const wsA = makeWorkspace('wsA', dirA, { sessionIds: ['s-case'] })
    const wsB = makeWorkspace('wsB', dirB, {})
    const registry = makeRegistry([wsA, wsB])
    registry.headers.set('s-case', header)
    registry.sessionPaths.set('s-case', headerCwd)
    const io = makeIo()
    const ctx = makeCtx({
      workspaceRegistry: registry,
      sessionPersistence: makePersistence(tmp.home),
      sessions: makeSessions(),
      agents: makeAgents(),
      workingDirectory: makeWorkingDirectory(),
    })
    const core = createSessionMoveCore(ctx, { io, dshHome: tmp.home })
    const result = await core.moveSession({ sessionId: 's-case', workspaceId: 'wsA' })
    assert.equal(result.ok, true)
    assert.equal(result.moved, false)
    assert.equal(result.code, 'session/same-workspace')
    assert.equal(io.counts.mkdir + io.counts.rename + io.counts.writeFile, 0)
    assert.ok(existsSync(log.file))
  } finally {
    tmp.cleanup()
  }
})

/* ------------------------------------------------------------------ */
/* 5. B2 preflight zero-write + B9 service presence                    */
/* ------------------------------------------------------------------ */

test('B9 服务存在性前置：分别缺 workspaceRegistry/sessionPersistence/sessions/agents/waterfall → 503 且零调用零写盘', async () => {
  const cases = ['workspaceRegistry', 'sessionPersistence', 'sessions', 'agents', 'waterfall']
  for (const missingService of cases) {
    const w = makeWorld(missingService === 'waterfall' ? { ctxOpts: { noWaterfall: true } } : { removeServices: [missingService] })
    try {
      const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
      assert.equal(result.ok, false, missingService)
      assert.equal(result.code, 'session-move/unavailable', missingService + ': ' + JSON.stringify(result))
      assert.ok(Array.isArray(result.missing) && result.missing.includes(missingService), missingService + ' missing list: ' + JSON.stringify(result.missing))
      assert.equal(statusFor(result), 503)
      assert.equal(w.persistence.state.statCalls, 0, missingService + ': persistence.stat must not be called')
      assert.equal(w.registry.getCalls, 0, missingService + ': registry.get must not be called')
      assert.equal(w.registry.listCalls, 0, missingService + ': registry.list must not be called')
      assert.equal(w.io.counts.mkdir, 0)
      assert.equal(w.io.counts.rename, 0)
      assert.equal(w.io.counts.writeFile, 0)
    } finally {
      w.tmp.cleanup()
    }
  }
})

test('B9 sessions.get/agents.get 不是函数也按缺失论：503 session-move/unavailable', async () => {
  for (const broken of ['sessions', 'agents']) {
    const w = makeWorld()
    try {
      if (broken === 'sessions') w.services.sessions = { flush: async () => {}, get: 'not-a-function' }
      else w.services.agents = { get: 'not-a-function' }
      const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
      assert.equal(result.ok, false)
      assert.equal(result.code, 'session-move/unavailable')
      assert.ok(result.missing.includes(broken))
      assert.equal(w.persistence.state.statCalls, 0)
      assert.equal(w.io.counts.mkdir + w.io.counts.rename + w.io.counts.writeFile, 0)
    } finally {
      w.tmp.cleanup()
    }
  }
})

test('B9 缺服务时 mountSessionMoveHost 本身不抛错，三条路由仍能返回 503 而不是崩溃', async () => {
  const tmp = makeTempHome()
  try {
    const ctx = makeCtx({})
    const { routes } = mountTestHost(ctx, { dshHome: tmp.home, io: makeIo() })
    assert.deepEqual(routes.map((r) => r.path), [
      SESSION_MOVE_WORKSPACES_PATH,
      SESSION_MOVE_MOVE_PATH,
      SESSION_MOVE_DIAGNOSTICS_PATH,
    ])
    const listed = await callRoute(routes, SESSION_MOVE_WORKSPACES_PATH, {
      url: SESSION_MOVE_WORKSPACES_PATH + '?sessionId=s1',
      headers: GOOD_HOST,
    })
    assert.equal(listed.status, 503)
    assert.equal(listed.json.ok, false)
    assert.equal(listed.json.code, 'session-move/unavailable')
    const moved = await callRoute(routes, SESSION_MOVE_MOVE_PATH, {
      method: 'POST',
      headers: GOOD_POST_HEADERS,
      body: JSON.stringify({ sessionId: 's1', workspaceId: 'wsA' }),
    })
    assert.equal(moved.status, 503)
    assert.equal(moved.json.code, 'session-move/unavailable')
  } finally {
    tmp.cleanup()
  }
})

test('B2/B9 live 能力缺失：sessions.flush 非函数 / workingDirectory.set 缺失 → 409 runtime/incompatible 零写盘；writer 缺失 → 409 session/writer-unavailable', async () => {
  // 1) sessions.flush 不是函数
  {
    const sessions = makeSessions({ live: [], noFlush: true })
    const w = makeWorld({ sessions })
    try {
      const liveSession = { id: w.sessionId, header: w.header }
      sessions.map.set(w.sessionId, liveSession)
      w.persistence.tracker = { writers: new Map([[w.sessionId, { access: 'write', header: w.header }]]) }
      const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
      assert.equal(result.ok, false)
      assert.equal(result.code, 'runtime/incompatible', JSON.stringify(result))
      assert.ok(result.missing.includes('sessions.flush'))
      assert.equal(statusFor(result), 409)
      assert.equal(w.io.counts.mkdir + w.io.counts.rename + w.io.counts.writeFile, 0)
    } finally {
      w.tmp.cleanup()
    }
  }
  // 2) workingDirectory 服务缺失 / 无 set
  for (const variant of ['missing', 'no-set']) {
    const sessions = makeSessions()
    const agents = makeAgents()
    const w = makeWorld({ sessions, agents, removeServices: variant === 'missing' ? ['workingDirectory'] : [] })
    try {
      const liveSession = { id: w.sessionId, header: w.header }
      sessions.map.set(w.sessionId, liveSession)
      w.persistence.tracker = { writers: new Map([[w.sessionId, { access: 'write', header: w.header }]]) }
      if (variant === 'no-set') w.services.workingDirectory = { async get() { return 'x' } }
      const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
      assert.equal(result.ok, false)
      assert.equal(result.code, 'runtime/incompatible', JSON.stringify(result))
      assert.ok(result.missing.includes('workingDirectory.set'))
      assert.equal(statusFor(result), 409)
      assert.equal(w.io.counts.mkdir + w.io.counts.rename + w.io.counts.writeFile, 0)
      assert.equal(liveSession.header, w.header, 'live header untouched')
    } finally {
      w.tmp.cleanup()
    }
  }
  // 3) writer handle 缺失
  {
    const sessions = makeSessions()
    const w = makeWorld({ sessions })
    try {
      const liveSession = { id: w.sessionId, header: w.header }
      sessions.map.set(w.sessionId, liveSession)
      w.persistence.tracker = { writers: new Map() }
      const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
      assert.equal(result.ok, false)
      assert.equal(result.code, 'session/writer-unavailable', JSON.stringify(result))
      assert.equal(statusFor(result), 409)
      assert.equal(w.io.counts.mkdir + w.io.counts.rename + w.io.counts.writeFile, 0)
      assert.equal(liveSession.header, w.header)
    } finally {
      w.tmp.cleanup()
    }
  }
})

test('B2 preflight 零写盘：会话运行中 / 活动信息拿不到 / target 目录缺失 / 同名目录已存在 均不碰盘', async () => {
  // running / activity-unknown
  {
    const w = makeWorld({ ctxOpts: { waterfallImpl: async () => [{ kind: 'turn' }] } })
    try {
      const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
      assert.equal(result.ok, false)
      assert.equal(result.code, 'session/active')
      assert.equal(statusFor(result), 409)
      assert.equal(w.io.counts.mkdir + w.io.counts.rename + w.io.counts.writeFile, 0)
    } finally {
      w.tmp.cleanup()
    }
  }
  {
    const w = makeWorld({ ctxOpts: { waterfallThrows: true } })
    try {
      const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
      assert.equal(result.ok, false)
      assert.equal(result.code, 'session/activity-unknown')
      assert.equal(statusFor(result), 409)
      assert.equal(w.io.counts.mkdir + w.io.counts.rename + w.io.counts.writeFile, 0)
    } finally {
      w.tmp.cleanup()
    }
  }
  // workspace/missing-dir
  {
    const w = makeWorld({ wsBOpts: { status: 'missing' } })
    try {
      const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
      assert.equal(result.ok, false)
      assert.equal(result.code, 'workspace/missing-dir')
      assert.equal(statusFor(result), 409)
      assert.equal(w.io.counts.mkdir + w.io.counts.rename + w.io.counts.writeFile, 0)
    } finally {
      w.tmp.cleanup()
    }
  }
  // session/target-exists
  {
    const w = makeWorld()
    try {
      const finalDir = join(w.tmp.home, 'sessions', projectKey(w.dirB), encodeSegment(w.sessionId))
      mkdirSync(finalDir, { recursive: true })
      writeFileSync(join(finalDir, 'existing.txt'), 'x')
      const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
      assert.equal(result.ok, false)
      assert.equal(result.code, 'session/target-exists')
      assert.equal(statusFor(result), 409)
      assert.equal(w.io.counts.mkdir + w.io.counts.rename + w.io.counts.writeFile, 0)
      assert.ok(existsSync(join(finalDir, 'existing.txt')), 'existing target dir untouched')
      assert.ok(existsSync(w.log.file), 'source untouched')
    } finally {
      w.tmp.cleanup()
    }
  }
})

test('dryRun 返回 200 { moved:false, dryRun:true, live, ...paths } 且不写盘', async () => {
  const w = makeWorld()
  try {
    const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB', dryRun: true })
    assert.equal(result.ok, true)
    assert.equal(result.moved, false)
    assert.equal(result.dryRun, true)
    assert.equal(result.live, false)
    assert.equal(result.writerFound, false)
    assert.equal(result.fromWorkspaceId, 'wsA')
    assert.deepEqual(result.fromWorkspaceIds, ['wsA'])
    assert.equal(result.fromPath, w.dirA)
    assert.equal(result.toWorkspaceId, 'wsB')
    assert.equal(result.toPath, w.dirB)
    assert.equal(result.sourceDir, w.log.dir)
    assert.equal(result.finalDir, join(w.tmp.home, 'sessions', projectKey(w.dirB), encodeSegment(w.sessionId)))
    assert.equal(w.io.counts.mkdir + w.io.counts.rename + w.io.counts.writeFile, 0)
  } finally {
    w.tmp.cleanup()
  }
})

/* ------------------------------------------------------------------ */
/* 6. B3 live rollback matrix                                          */
/* ------------------------------------------------------------------ */

function liveWorld(extra = {}) {
  const sessions = makeSessions()
  const agents = makeAgents()
  const w = makeWorld({ sessions, agents, ...extra })
  const liveSession = { id: w.sessionId, header: w.header }
  const writer = { access: 'write', header: w.header }
  sessions.map.set(w.sessionId, liveSession)
  agents.map.set(w.sessionId, { id: w.sessionId })
  w.persistence.tracker = { writers: new Map([[w.sessionId, writer]]) }
  w.liveSession = liveSession
  w.writer = writer
  w.workingDirectory = w.services.workingDirectory
  return w
}

test('B3 live 回滚：io.mkdir(staging) 抛错 → 失败且 live header 根本没被改（rename 0 次）', async () => {
  let failMkdir = true
  const io = makeIo({ mkdir: async () => { if (failMkdir) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }) } })
  const w = liveWorld({ io })
  try {
    const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'move/file-failed')
    assert.equal(result.rolledBack, false)
    assert.equal(w.liveSession.header, w.header, 'live session header untouched')
    assert.equal(w.writer.header, w.header, 'writer header untouched')
    assert.equal(w.io.counts.rename, 0, 'nothing renamed')
    assert.equal(w.io.counts.writeFile, 0)
    assert.deepEqual(w.wsA.sessionIds, [w.sessionId])
    assert.ok(existsSync(w.log.file))
  } finally {
    failMkdir = false
    w.tmp.cleanup()
  }
})

test('B3 live 回滚：io.rename(sourceDir→staged) 抛 EPERM → move/file-failed 且 live/writer header 已恢复旧值', async () => {
  let sourceDir = ''
  const io = makeIo({
    rename: async (from) => {
      if (sourceDir && from === sourceDir) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
    },
  })
  const w = liveWorld({ io })
  sourceDir = w.log.dir
  try {
    const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'move/file-failed')
    assert.equal(result.rolledBack, true)
    assert.match(result.message, /EPERM/)
    assert.equal(w.liveSession.header, w.header, 'live session header restored to the original object')
    assert.equal(w.writer.header, w.header, 'writer header restored to the original object')
    assert.equal(w.liveSession.header.cwd, w.dirA)
    assert.ok(existsSync(w.log.file), 'source directory still in place')
    assert.deepEqual(w.wsA.sessionIds, [w.sessionId])
    assert.deepEqual(w.wsB.sessionIds, [])
    assert.equal(w.registry.headers.get(w.sessionId), w.header)
    assert.equal(w.registry.sessionPaths.get(w.sessionId), w.dirA)
  } finally {
    w.tmp.cleanup()
  }
})

test('B3 live 回滚：target.attachSession 抛错 → 目录回 sourceDir、索引恢复、live header 恢复、源账本完整', async () => {
  const w = liveWorld({ wsBOpts: { attachImpl: async () => { throw new Error('attach exploded') } } })
  try {
    const finalDir = join(w.tmp.home, 'sessions', projectKey(w.dirB), encodeSegment(w.sessionId))
    const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'move/workspace-failed')
    assert.equal(result.rolledBack, true)
    assert.equal(w.liveSession.header, w.header)
    assert.equal(w.writer.header, w.header)
    assert.ok(existsSync(w.log.file), 'source dir restored')
    assert.equal(existsSync(finalDir), false, 'target dir removed by rollback')
    assert.equal(readLogHeader(w.log.file).header.cwd, w.dirA, 'header cwd rewritten back')
    assert.equal(w.registry.headers.get(w.sessionId), w.header)
    assert.equal(w.registry.sessionPaths.get(w.sessionId), w.dirA)
    assert.deepEqual(w.wsA.sessionIds, [w.sessionId], 'source workspace ledger still accounts the session')
    assert.deepEqual(w.wsB.sessionIds, [], 'target workspace ledger does not hold the session')
    assert.deepEqual(w.wsB.attachCalls, [w.sessionId])
    assert.deepEqual(w.wsB.detachCalls, [], 'attach failed before anything was attached, so nothing to detach')
    assert.equal(w.workingDirectory.setCalls.length, 0, 'workingDirectory never touched')
  } finally {
    w.tmp.cleanup()
  }
})

test('B3 live 回滚：源 detachSession 中途抛错（先删账本再抛）→ 回滚后源 sessionIds 仍包含该会话且目标已摘除', async () => {
  const wsAImpl = {
    detachImpl: async (sessionId) => {
      const index = wsAImpl.owner.sessionIds.indexOf(sessionId)
      if (index >= 0) wsAImpl.owner.sessionIds.splice(index, 1)
      throw new Error('detach exploded after mutating ledger')
    },
  }
  const w = liveWorld({ wsAOpts: wsAImpl })
  wsAImpl.owner = w.wsA
  try {
    const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'move/workspace-failed')
    assert.equal(result.rolledBack, true)
    assert.equal(w.liveSession.header, w.header)
    assert.equal(w.writer.header, w.header)
    assert.ok(w.wsA.sessionIds.includes(w.sessionId), 'source ledger restored by attachSession')
    assert.ok(w.wsA.attachCalls.includes(w.sessionId), 'source attachSession was called during rollback')
    assert.equal(w.wsB.sessionIds.includes(w.sessionId), false, 'target detached')
    assert.ok(existsSync(w.log.file), 'source dir restored')
    assert.equal(readLogHeader(w.log.file).header.cwd, w.dirA)
    assert.equal(w.registry.headers.get(w.sessionId), w.header)
    assert.equal(w.registry.sessionPaths.get(w.sessionId), w.dirA)
  } finally {
    w.tmp.cleanup()
  }
})

test('B3 真实 Windows 句柄占用：文件句柄不关闭时 rename 遇 EPERM → move/file-failed 且内存 header 未变', async () => {
  const sessions = makeSessions()
  const w = liveWorld({ sessions })
  let handle = null
  try {
    handle = openSync(w.log.file, 'r') // keep the handle open on purpose
    const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
    assert.equal(result.ok, false, 'open handle blocks the directory rename on Windows')
    assert.equal(result.code, 'move/file-failed')
    assert.equal(result.rolledBack, true)
    assert.match(result.message, /EPERM/)
    assert.equal(w.liveSession.header, w.header, 'live header still the original object')
    assert.equal(w.writer.header, w.header, 'writer header restored')
    assert.ok(existsSync(w.log.file), 'source log stays in place')
    assert.equal(readLogHeader(w.log.file).header.cwd, w.dirA)
    assert.deepEqual(w.wsA.sessionIds, [w.sessionId])
    assert.deepEqual(w.wsB.sessionIds, [])
  } finally {
    try { if (handle !== null) closeSync(handle) } catch (error) {}
    w.tmp.cleanup()
  }
})

/* ------------------------------------------------------------------ */
/* Fix round 1: N1 / N3 / N4 regression tests                          */
/* ------------------------------------------------------------------ */

test('N1 账本错配：目标 workspace 的 sessionIds 幽灵包含该会话但 header.cwd 不在目标 → 不误判 same-workspace，照常移入并清掉旧源账本', async () => {
  // Case 1: the target wsB carries a stale ghost ledger entry while the log
  // really lives in wsA (header.cwd = dirA). Before the fix the move returned
  // same-workspace no-op and did nothing.
  {
    const w = makeWorld({ ledgerA: ['s1'], ledgerB: ['s1'] })
    try {
      const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(result.moved, true, 'ledger-only match must not short-circuit to same-workspace')
      assert.equal(result.code, undefined)
      assert.equal(result.fromWorkspaceId, 'wsA')
      assert.equal(result.fromPath, w.dirA)
      assert.equal(result.toWorkspaceId, 'wsB')
      assert.equal(result.toPath, w.dirB)
      const newFile = join(w.tmp.home, 'sessions', projectKey(w.dirB), encodeSegment(w.sessionId), 'session.v4.jsonl.zstd')
      assert.ok(existsSync(newFile), 'log physically moved under the target projectKey')
      assert.equal(readLogHeader(newFile).header.cwd, w.dirB)
      assert.equal(existsSync(w.log.file), false, 'old session dir gone')
      assert.deepEqual(w.wsA.sessionIds, [], 'source workspace ledger detached')
      assert.deepEqual(w.wsB.sessionIds, [w.sessionId], 'target ledger holds the session exactly once')
      assert.deepEqual(w.wsA.detachCalls, [w.sessionId])
      assert.deepEqual(w.wsB.attachCalls, [w.sessionId])
      assert.equal(w.registry.headers.get(w.sessionId).cwd, w.dirB)
      assert.equal(w.registry.sessionPaths.get(w.sessionId), w.dirB)
    } finally {
      w.tmp.cleanup()
    }
  }
  // Case 2: only the target ledger claims the session (pure ghost), no source ledger at all.
  {
    const w = makeWorld({ ledgerA: [], ledgerB: ['s1'] })
    try {
      const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(result.moved, true)
      assert.equal(result.fromWorkspaceId, 'wsA', 'source workspace resolved from the canonical path, not the ledger')
      assert.deepEqual(w.wsB.sessionIds, [w.sessionId])
      assert.deepEqual(w.wsA.sessionIds, [])
    } finally {
      w.tmp.cleanup()
    }
  }
})

test('N3 rolledBack 诚实：无 warning 时 rolledBack:true 无 warning；回滚步骤有失败（warning 非空）时 rolledBack:false 并带 warning', async () => {
  // 1) clean rollback -> rolledBack:true and no warning
  {
    const w = liveWorld({ wsBOpts: { attachImpl: async () => { throw new Error('attach exploded') } } })
    try {
      const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
      assert.equal(result.ok, false)
      assert.equal(result.code, 'move/workspace-failed')
      assert.equal(result.rolledBack, true, 'all rollback steps succeeded -> rolledBack:true')
      assert.equal(result.warning, undefined)
    } finally {
      w.tmp.cleanup()
    }
  }
  // 2) source detach throws after mutating its ledger, and the rollback re-attach also throws
  //    -> warning is collected and rolledBack becomes false.
  {
    const wsAImpl = {
      detachImpl: async (sessionId) => {
        const index = wsAImpl.owner.sessionIds.indexOf(sessionId)
        if (index >= 0) wsAImpl.owner.sessionIds.splice(index, 1)
        throw new Error('detach exploded after mutating ledger')
      },
      attachImpl: async () => { throw new Error('re-attach exploded') },
    }
    const w = liveWorld({ wsAOpts: wsAImpl })
    wsAImpl.owner = w.wsA
    try {
      const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
      assert.equal(result.ok, false)
      assert.equal(result.code, 'move/workspace-failed')
      assert.equal(result.rolledBack, false, 'a rollback step failed -> rolledBack must be false')
      assert.equal(typeof result.warning, 'string')
      assert.match(result.warning, /回滚恢复源项目归属失败/)
      // the ledger fallback still put the session id back so no session is lost
      assert.equal(w.wsA.sessionIds.includes(w.sessionId), true, 'fallback restored the source ledger')
      assert.ok(existsSync(w.log.file), 'directory rolled back')
      assert.equal(readLogHeader(w.log.file).header.cwd, w.dirA)
      assert.equal(w.liveSession.header, w.header)
      assert.equal(w.writer.header, w.header)
    } finally {
      w.tmp.cleanup()
    }
  }
})

test('N4 attachSession 半途写入账本后抛错：回滚按 target.sessionIds 兜底 detach，目标账本不残留该会话', async () => {
  const wsBImpl = {
    attachImpl: async (sessionId) => {
      wsBImpl.owner.sessionIds.push(sessionId)
      throw new Error('attach wrote the ledger then exploded')
    },
  }
  const w = liveWorld({ wsBOpts: wsBImpl })
  wsBImpl.owner = w.wsB
  try {
    const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'move/workspace-failed')
    assert.equal(result.rolledBack, true)
    assert.equal(w.wsB.sessionIds.includes(w.sessionId), false, 'half-written target ledger entry removed by the rollback detach')
    assert.deepEqual(w.wsB.detachCalls, [w.sessionId], 'rollback detach ran even though attachedTarget was never set')
    assert.equal(w.liveSession.header, w.header)
    assert.equal(w.writer.header, w.header)
    assert.ok(existsSync(w.log.file), 'source directory restored')
    assert.equal(readLogHeader(w.log.file).header.cwd, w.dirA)
    assert.equal(w.registry.headers.get(w.sessionId), w.header)
    assert.equal(w.registry.sessionPaths.get(w.sessionId), w.dirA)
    assert.deepEqual(w.wsA.sessionIds, [w.sessionId])
  } finally {
    w.tmp.cleanup()
  }
})

/* ------------------------------------------------------------------ */
/* 7. B5 workingDirectory                                              */
/* ------------------------------------------------------------------ */

test('B5 workingDirectory：get(session) 成功 → set 仍须用 liveAgent（DSH set(agent, path) 语义）', async () => {
  const wd = makeWorkingDirectory({ getImpl: async (obj) => (obj && obj.header ? 'C:\\old' : undefined) })
  const w = liveWorld({ workingDirectory: wd })
  try {
    const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.moved, true)
    assert.equal(wd.getCalls[0], w.liveSession, 'get probe still uses the live Session')
    assert.equal(wd.setCalls.length, 1)
    assert.equal(wd.setCalls[0][0], w.agents.map.get(w.sessionId), 'set uses the live Agent even when get(session) answered')
    assert.equal(wd.setCalls[0][1], w.dirB)
    assert.equal(w.workingDirectory.setCalls.length, 1)
    assert.equal(w.liveSession.header.cwd, w.dirB)
    assert.equal(w.writer.header.cwd, w.dirB)
    assert.deepEqual(w.wsB.sessionIds, [w.sessionId])
    assert.deepEqual(w.wsA.sessionIds, [])
    assert.equal(readLogHeader(join(w.tmp.home, 'sessions', projectKey(w.dirB), encodeSegment(w.sessionId), 'session.v4.jsonl.zstd')).header.cwd, w.dirB)
  } finally {
    w.tmp.cleanup()
  }
})

test('B5 workingDirectory 真实 DSH 形态：get 只认 Session、set 只认 Agent（传 Session 会抛 WeakMap key 错）→ 移动成功', async () => {
  let world
  const wd = {
    getCalls: [],
    setCalls: [],
    async get(obj) {
      wd.getCalls.push(obj)
      return obj === world.liveSession ? world.dirA : undefined
    },
    async set(obj, path) {
      wd.setCalls.push([obj, path])
      if (!obj || obj.session !== world.liveSession) throw new TypeError('Invalid value used as weak map key')
    },
  }
  const w = liveWorld({ workingDirectory: wd })
  world = w
  const liveAgent = w.agents.map.get(w.sessionId)
  liveAgent.session = w.liveSession
  try {
    const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.moved, true)
    assert.equal(wd.getCalls[0], w.liveSession)
    assert.equal(wd.setCalls.length, 1)
    assert.equal(wd.setCalls[0][0], liveAgent, 'DSH set(agent, path) receives the Agent, not the Session')
    assert.equal(wd.setCalls[0][1], w.dirB)
    assert.equal(w.liveSession.header.cwd, w.dirB)
  } finally {
    w.tmp.cleanup()
  }
})

test('B5 workingDirectory：get(session) undefined、get(agent) 有值 → 用 liveAgent 调 set', async () => {
  const wd = makeWorkingDirectory({
    getImpl: async (obj) => (obj && obj.kind === 'agent' ? 'C:\\agent-cwd' : undefined),
  })
  const w = liveWorld({ workingDirectory: wd })
  w.agents.map.set(w.sessionId, { id: w.sessionId, kind: 'agent' })
  try {
    const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(wd.setCalls.length, 1)
    assert.equal(wd.setCalls[0][0], w.agents.map.get(w.sessionId), 'set called with the live agent object')
    assert.equal(wd.setCalls[0][1], w.dirB)
  } finally {
    w.tmp.cleanup()
  }
})

test('B5 workingDirectory：set 抛错 → 整次回滚（源目录恢复、header cwd 恢复、ok:false）', async () => {
  const wd = makeWorkingDirectory({
    getImpl: async (obj) => (obj && obj.header ? 'C:\\old' : undefined),
    setImpl: async () => { throw new Error('set exploded') },
  })
  const w = liveWorld({ workingDirectory: wd })
  try {
    const finalDir = join(w.tmp.home, 'sessions', projectKey(w.dirB), encodeSegment(w.sessionId))
    const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'runtime/incompatible', JSON.stringify(result))
    assert.equal(result.rolledBack, true)
    assert.equal(w.liveSession.header, w.header)
    assert.equal(w.writer.header, w.header)
    assert.ok(existsSync(w.log.file), 'source dir restored')
    assert.equal(existsSync(finalDir), false)
    assert.equal(readLogHeader(w.log.file).header.cwd, w.dirA)
    assert.equal(w.registry.headers.get(w.sessionId), w.header)
    assert.equal(w.registry.sessionPaths.get(w.sessionId), w.dirA)
    assert.deepEqual(w.wsA.sessionIds, [w.sessionId])
    assert.deepEqual(w.wsB.sessionIds, [])
  } finally {
    w.tmp.cleanup()
  }
})

test('B5 workingDirectory：get 形态探测均失败（无 get 且无 agent 则用 session；有 get 均无值则回滚）', async () => {
  // get exists but returns nothing for either shape -> rollback
  const wd = makeWorkingDirectory({ getImpl: async () => undefined })
  const w = liveWorld({ workingDirectory: wd })
  try {
    const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'runtime/incompatible')
    assert.equal(result.rolledBack, true)
    assert.equal(wd.setCalls.length, 0)
    assert.ok(existsSync(w.log.file))
    assert.equal(w.liveSession.header, w.header)
  } finally {
    w.tmp.cleanup()
  }
  // no get at all -> defaults to liveAgent (when present)
  const wd2 = makeWorkingDirectory()
  delete wd2.get
  const w2 = liveWorld({ workingDirectory: wd2 })
  try {
    const result = await w2.core.moveSession({ sessionId: w2.sessionId, workspaceId: 'wsB' })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(wd2.setCalls.length, 1)
    assert.equal(wd2.setCalls[0][0], w2.agents.map.get(w2.sessionId))
    assert.equal(wd2.setCalls[0][1], w2.dirB)
  } finally {
    w2.tmp.cleanup()
  }
})

/* ------------------------------------------------------------------ */
/* 8. B6 worktree / submodule matrix                                   */
/* ------------------------------------------------------------------ */

test('B6 checkGitBoundary：worktree 根/子目录、submodule、普通仓库、非 git、不可读/未知 .git 文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'smove-git-'))
  try {
    const normal = join(dir, 'normal-repo')
    mkdirSync(join(normal, '.git'), { recursive: true })
    assert.equal(checkGitBoundary(normal).kind, 'none', 'a .git directory is an ordinary repo')

    const wt = join(dir, 'wt-root')
    mkdirSync(wt, { recursive: true })
    writeFileSync(join(wt, '.git'), 'gitdir: C:/repo/.git/worktrees/wt1\n', 'utf8')
    assert.equal(checkGitBoundary(wt).kind, 'worktree')
    const wtDeep = join(wt, 'src', 'deep')
    mkdirSync(wtDeep, { recursive: true })
    assert.equal(checkGitBoundary(wtDeep).kind, 'worktree', 'subdirectory inherits the worktree boundary')
    // Windows-style separators in the pointer are normalized too.
    const wtWin = join(dir, 'wt-win')
    mkdirSync(wtWin, { recursive: true })
    writeFileSync(join(wtWin, '.git'), 'gitdir: C:\\repo\\.git\\worktrees\\wt2\n', 'utf8')
    assert.equal(checkGitBoundary(wtWin).kind, 'worktree')

    const sub = join(dir, 'submodule')
    mkdirSync(sub, { recursive: true })
    writeFileSync(join(sub, '.git'), 'gitdir: ../.git/modules/sub\n', 'utf8')
    assert.equal(checkGitBoundary(sub).kind, 'submodule')
    const subAlt = join(dir, 'submodule-alt')
    mkdirSync(subAlt, { recursive: true })
    writeFileSync(join(subAlt, '.git'), 'gitdir: C:/main/.git/modules/libs/sub\n', 'utf8')
    assert.equal(checkGitBoundary(subAlt).kind, 'submodule')

    const nogit = join(dir, 'plain-dir')
    mkdirSync(join(nogit, 'nested'), { recursive: true })
    assert.equal(checkGitBoundary(join(nogit, 'nested')).kind, 'none', 'no .git anywhere up -> none')

    const unknown = join(dir, 'unknown-pointer')
    mkdirSync(unknown, { recursive: true })
    writeFileSync(join(unknown, '.git'), 'gitdir: ../somewhere/else\n', 'utf8')
    const unknownResult = checkGitBoundary(unknown)
    assert.equal(unknownResult.kind, 'worktree')
    assert.equal(unknownResult.reason, 'unknown-git-file')

    // Unreadable .git file -> fail-closed worktree (injected fs error).
    const unreadable = join(dir, 'unreadable')
    mkdirSync(unreadable, { recursive: true })
    writeFileSync(join(unreadable, '.git'), 'gitdir: whatever\n', 'utf8')
    const result = checkGitBoundary(unreadable, {
      readFileSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }) },
    })
    assert.equal(result.kind, 'worktree')
    assert.equal(result.reason, 'unreadable-git-file')

    // statSync fails with a non-ENOENT error -> fail-closed.
    const statDenied = checkGitBoundary(unreadable, {
      statSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }) },
    })
    assert.equal(statDenied.kind, 'worktree')
    assert.equal(statDenied.reason, 'unreadable-git-entry')

    // A non-file, non-directory .git entry (e.g. broken socket-like object) -> fail-closed.
    const weird = checkGitBoundary(unreadable, {
      statSync: () => ({ isDirectory: () => false, isFile: () => false }),
    })
    assert.equal(weird.kind, 'worktree')
    assert.equal(weird.reason, 'unsupported-git-entry')
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch (error) {}
  }
})

test('B6 源为 worktree / submodule → 409 session/worktree / session/submodule 且零写盘', async () => {
  for (const kind of ['worktree', 'submodule']) {
    const tmp = makeTempHome()
    try {
      const dirA = join(tmp.workspacesDir, 'wsA')
      const dirB = join(tmp.workspacesDir, 'wsB')
      mkdirSync(dirA, { recursive: true })
      mkdirSync(dirB, { recursive: true })
      const cwd = join(tmp.workspacesDir, kind === 'worktree' ? 'session-wt' : 'session-sub')
      mkdirSync(cwd, { recursive: true })
      writeFileSync(join(cwd, '.git'), kind === 'worktree' ? 'gitdir: C:/repo/.git/worktrees/a\n' : 'gitdir: ../.git/modules/a\n')
      const header = { type: 'session', version: 4, id: 's1', cwd, createdAt: 1 }
      const log = writeSessionLog(tmp.home, cwd, 's1', { header })
      const wsA = makeWorkspace('wsA', dirA, { sessionIds: ['s1'] })
      const wsB = makeWorkspace('wsB', dirB, {})
      const registry = makeRegistry([wsA, wsB])
      const io = makeIo()
      const ctx = makeCtx({
        workspaceRegistry: registry,
        sessionPersistence: makePersistence(tmp.home),
        sessions: makeSessions(),
        agents: makeAgents(),
        workingDirectory: makeWorkingDirectory(),
      })
      const core = createSessionMoveCore(ctx, { io, dshHome: tmp.home })
      const result = await core.moveSession({ sessionId: 's1', workspaceId: 'wsB' })
      assert.equal(result.ok, false)
      assert.equal(result.code, kind === 'worktree' ? 'session/worktree' : 'session/submodule', JSON.stringify(result))
      assert.equal(statusFor(result), 409)
      assert.equal(io.counts.mkdir + io.counts.rename + io.counts.writeFile, 0)
      assert.ok(existsSync(log.file))
    } finally {
      tmp.cleanup()
    }
  }
})

test('B6 目标项目为 worktree → 拒绝移动，且 GET /workspaces 把该项标为 disabled:true / disabledReason:worktree', async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'smove-wt-')), 'target-wt')
  const w = makeWorld({ dirB: dir, makeDirs: false })
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '.git'), 'gitdir: C:/repo/.git/worktrees/t\n')
    const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'session/worktree')
    assert.equal(statusFor(result), 409)
    assert.equal(w.io.counts.mkdir + w.io.counts.rename + w.io.counts.writeFile, 0)

    const listed = await w.core.listWorkspaces({ sessionId: w.sessionId })
    assert.equal(listed.ok, true)
    const item = listed.items.find((entry) => entry.workspaceId === 'wsB')
    assert.equal(item.disabled, true)
    assert.equal(item.disabledReason, 'worktree')
    const current = listed.items.find((entry) => entry.workspaceId === 'wsA')
    assert.equal(current.isCurrent, true)
    assert.equal(current.disabled, true)
    assert.equal(current.disabledReason, 'current')
  } finally {
    w.tmp.cleanup()
    try { rmSync(join(dir, '..'), { recursive: true, force: true }) } catch (error) {}
  }
})

/* ------------------------------------------------------------------ */
/* 9. Q5 alignWorkingDirectory seq                                     */
/* ------------------------------------------------------------------ */

test('Q5 alignWorkingDirectory：连续 seq 0..n-1 → 追加 seq=n；跳号 0,1,5 → 追加 seq=6', async () => {
  // contiguous 0..3 with a working-directory/change pointing elsewhere
  {
    const events = [
      { type: 'turn/start', seq: 0 },
      { type: 'working-directory/change', seq: 1, data: { cwd: 'C:\\elsewhere' } },
      { type: 'turn/end', seq: 2 },
      { type: 'turn/start', seq: 3 },
    ]
    const w = makeWorld({ persistenceOpts: { events } })
    try {
      const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(w.persistence.state.writeAppends.length, 1)
      const appended = w.persistence.state.writeAppends[0]
      assert.equal(appended.type, 'working-directory/change')
      assert.equal(appended.seq, 4, 'contiguous seq -> events.length')
      assert.equal(appended.data.cwd, w.dirB)
      assert.equal(result.warning, undefined)
    } finally {
      w.tmp.cleanup()
    }
  }
  // gaps: 0, 1, 5 -> max + 1 = 6
  {
    const events = [
      { type: 'turn/start', seq: 0 },
      { type: 'working-directory/change', seq: 1, data: { cwd: 'C:\\elsewhere' } },
      { type: 'turn/end', seq: 5 },
    ]
    const w = makeWorld({ persistenceOpts: { events } })
    try {
      const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(w.persistence.state.writeAppends.length, 1)
      assert.equal(w.persistence.state.writeAppends[0].seq, 6, 'gapped seq -> max + 1')
      assert.equal(w.persistence.state.writeAppends[0].data.cwd, w.dirB)
    } finally {
      w.tmp.cleanup()
    }
  }
})

test('Q5 alignWorkingDirectory：无 working-directory/change 或末值已等于新 cwd 时不追加；空 events 不追加', async () => {
  const noChange = [
    { type: 'turn/start', seq: 0 },
    { type: 'turn/end', seq: 1 },
  ]
  {
    const w = makeWorld({ persistenceOpts: { events: noChange } })
    try {
      const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
      assert.equal(result.ok, true)
      assert.equal(w.persistence.state.writeAppends.length, 0, 'no explicit change event -> no append')
      assert.equal(w.persistence.state.writes, 0)
    } finally {
      w.tmp.cleanup()
    }
  }
  {
    const sameAfterMove = [
      { type: 'working-directory/change', seq: 0, data: { cwd: 'placeholder' } },
    ]
    const tmp = makeTempHome()
    try {
      const dirA = join(tmp.workspacesDir, 'wsA')
      const dirB = join(tmp.workspacesDir, 'wsB')
      mkdirSync(dirA, { recursive: true })
      mkdirSync(dirB, { recursive: true })
      sameAfterMove[0].data.cwd = dirB // last explicit change already equals the new cwd
      const header = { type: 'session', version: 4, id: 's1', cwd: dirA, createdAt: 1 }
      writeSessionLog(tmp.home, dirA, 's1', { header })
      const wsA = makeWorkspace('wsA', dirA, { sessionIds: ['s1'] })
      const wsB = makeWorkspace('wsB', dirB, {})
      const registry = makeRegistry([wsA, wsB])
      const persistence = makePersistence(tmp.home, { events: sameAfterMove })
      const io = makeIo()
      const ctx = makeCtx({
        workspaceRegistry: registry,
        sessionPersistence: persistence,
        sessions: makeSessions(),
        agents: makeAgents(),
        workingDirectory: makeWorkingDirectory(),
      })
      const core = createSessionMoveCore(ctx, { io, dshHome: tmp.home })
      const result = await core.moveSession({ sessionId: 's1', workspaceId: 'wsB' })
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(persistence.state.writeAppends.length, 0, 'effective cwd already == nextCwd -> no append')
    } finally {
      tmp.cleanup()
    }
  }
  {
    const w = makeWorld({ persistenceOpts: { events: [] } })
    try {
      const result = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
      assert.equal(result.ok, true)
      assert.equal(w.persistence.state.writeAppends.length, 0)
    } finally {
      w.tmp.cleanup()
    }
  }
})

test('Q5 alignWorkingDirectory：sizeBytes > 32MB 或 formatStatus 非 current → 跳过追加并返回 warning', async () => {
  const events = [
    { type: 'working-directory/change', seq: 0, data: { cwd: 'C:\\elsewhere' } },
  ]
  {
    const tmp = makeTempHome()
    try {
      const dirA = join(tmp.workspacesDir, 'wsA')
      const dirB = join(tmp.workspacesDir, 'wsB')
      mkdirSync(dirA, { recursive: true })
      mkdirSync(dirB, { recursive: true })
      const header = { type: 'session', version: 4, id: 's1', cwd: dirA, createdAt: 1 }
      writeSessionLog(tmp.home, dirA, 's1', { header })
      const wsA = makeWorkspace('wsA', dirA, { sessionIds: ['s1'] })
      const wsB = makeWorkspace('wsB', dirB, {})
      const registry = makeRegistry([wsA, wsB])
      const persistence = makePersistence(tmp.home, {
        events,
        statImpl: async () => {
          const snap = snapshotFromDisk(tmp.home, 's1')
          return { ...snap, sizeBytes: 40 * 1024 * 1024, formatStatus: 'current' }
        },
      })
      const io = makeIo()
      const ctx = makeCtx({
        workspaceRegistry: registry,
        sessionPersistence: persistence,
        sessions: makeSessions(),
        agents: makeAgents(),
        workingDirectory: makeWorkingDirectory(),
      })
      const core = createSessionMoveCore(ctx, { io, dshHome: tmp.home })
      const result = await core.moveSession({ sessionId: 's1', workspaceId: 'wsB' })
      assert.equal(result.ok, true)
      assert.equal(persistence.state.writeAppends.length, 0, 'over 32MB skips the projection event')
      assert.match(String(result.warning || ''), /32MB/)
    } finally {
      tmp.cleanup()
    }
  }
  {
    const tmp = makeTempHome()
    try {
      const dirA = join(tmp.workspacesDir, 'wsA')
      const dirB = join(tmp.workspacesDir, 'wsB')
      mkdirSync(dirA, { recursive: true })
      mkdirSync(dirB, { recursive: true })
      const header = { type: 'session', version: 4, id: 's1', cwd: dirA, createdAt: 1 }
      writeSessionLog(tmp.home, dirA, 's1', { header })
      const wsA = makeWorkspace('wsA', dirA, { sessionIds: ['s1'] })
      const wsB = makeWorkspace('wsB', dirB, {})
      const registry = makeRegistry([wsA, wsB])
      const persistence = makePersistence(tmp.home, {
        events,
        statImpl: async () => {
          const snap = snapshotFromDisk(tmp.home, 's1')
          return { ...snap, formatStatus: 'legacy-v3' }
        },
      })
      const io = makeIo()
      const ctx = makeCtx({
        workspaceRegistry: registry,
        sessionPersistence: persistence,
        sessions: makeSessions(),
        agents: makeAgents(),
        workingDirectory: makeWorkingDirectory(),
      })
      const core = createSessionMoveCore(ctx, { io, dshHome: tmp.home })
      const result = await core.moveSession({ sessionId: 's1', workspaceId: 'wsB' })
      assert.equal(result.ok, true)
      assert.equal(persistence.state.writeAppends.length, 0, 'non-current format skips the projection event')
      assert.match(String(result.warning || ''), /legacy-v3/)
    } finally {
      tmp.cleanup()
    }
  }
})

/* ------------------------------------------------------------------ */
/* 10. N6 full move → undo round trip                                  */
/* ------------------------------------------------------------------ */

test('N6 move → undo 往返：header cwd / 目录 / registry 账本一致；fromWorkspaceId 为空时 null；撤销遇 active 返回 session/active', async () => {
  const w = makeWorld()
  try {
    // A -> B
    const moved = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
    assert.equal(moved.ok, true, JSON.stringify(moved))
    assert.equal(moved.moved, true)
    assert.equal(moved.sessionId, w.sessionId)
    assert.equal(moved.fromWorkspaceId, 'wsA')
    assert.equal(moved.toWorkspaceId, 'wsB')
    assert.equal(moved.toWorkspaceTitle, '项目B')
    assert.equal(moved.fromPath, w.dirA)
    assert.equal(moved.toPath, w.dirB)
    const fileB = join(w.tmp.home, 'sessions', projectKey(w.dirB), encodeSegment(w.sessionId), 'session.v4.jsonl.zstd')
    assert.ok(existsSync(fileB))
    assert.equal(readLogHeader(fileB).header.cwd, w.dirB)
    assert.deepEqual(w.wsB.sessionIds, [w.sessionId])
    assert.deepEqual(w.wsA.sessionIds, [])
    assert.equal(w.registry.headers.get(w.sessionId).cwd, w.dirB)
    assert.equal(w.registry.sessionPaths.get(w.sessionId), w.dirB)

    // undo: B -> A
    const back = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsA' })
    assert.equal(back.ok, true, JSON.stringify(back))
    assert.equal(back.moved, true)
    assert.equal(back.fromWorkspaceId, 'wsB')
    assert.equal(back.toWorkspaceId, 'wsA')
    assert.equal(back.toWorkspaceTitle, '项目A')
    assert.ok(existsSync(w.log.file), 'log back at the original projectKey directory')
    assert.equal(existsSync(fileB), false)
    assert.equal(readLogHeader(w.log.file).header.cwd, w.dirA)
    assert.deepEqual(w.wsA.sessionIds, [w.sessionId])
    assert.deepEqual(w.wsB.sessionIds, [])
    assert.equal(w.registry.headers.get(w.sessionId).cwd, w.dirA)
    assert.equal(w.registry.sessionPaths.get(w.sessionId), w.dirA)
    assert.deepEqual(w.wsA.attachCalls, [w.sessionId], 'undo attached back to wsA exactly once')
    assert.deepEqual(w.wsB.detachCalls, [w.sessionId], 'undo detached from wsB exactly once')

    // Undo while the conversation is active -> session/active
    w.ctx.waterfall = async () => [{ kind: 'turn' }]
    const busyUndo = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
    assert.equal(busyUndo.ok, false)
    assert.equal(busyUndo.code, 'session/active')
    assert.equal(statusFor(busyUndo), 409)
    assert.ok(existsSync(w.log.file), 'no partial move while active')
  } finally {
    w.tmp.cleanup()
  }
})

test('N6 fromWorkspaceId：header.cwd 不对应任何 workspace 且账本为空 → fromWorkspaceId === null', async () => {
  const tmp = makeTempHome()
  try {
    const dirA = join(tmp.workspacesDir, 'wsA')
    const dirB = join(tmp.workspacesDir, 'wsB')
    const orphan = join(tmp.workspacesDir, 'orphan-cwd')
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
    mkdirSync(orphan, { recursive: true })
    const header = { type: 'session', version: 4, id: 's-orphan', cwd: orphan, createdAt: 1 }
    writeSessionLog(tmp.home, orphan, 's-orphan', { header })
    const wsA = makeWorkspace('wsA', dirA, { sessionIds: [] })
    const wsB = makeWorkspace('wsB', dirB, { sessionIds: [] })
    const registry = makeRegistry([wsA, wsB])
    registry.headers.set('s-orphan', header)
    registry.sessionPaths.set('s-orphan', orphan)
    const io = makeIo()
    const ctx = makeCtx({
      workspaceRegistry: registry,
      sessionPersistence: makePersistence(tmp.home),
      sessions: makeSessions(),
      agents: makeAgents(),
      workingDirectory: makeWorkingDirectory(),
    })
    const core = createSessionMoveCore(ctx, { io, dshHome: tmp.home })
    const result = await core.moveSession({ sessionId: 's-orphan', workspaceId: 'wsB' })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.moved, true)
    assert.equal(result.fromWorkspaceId, null)
    assert.equal(result.toWorkspaceId, 'wsB')
    assert.deepEqual(wsB.sessionIds, ['s-orphan'], 'nothing to detach, target attached')
    assert.equal(wsA.detachCalls.length, 0)
  } finally {
    tmp.cleanup()
  }
})

/* ------------------------------------------------------------------ */
/* 11. Q4 GET /workspaces                                              */
/* ------------------------------------------------------------------ */

test('Q4 GET /workspaces：全量返回，missing 目录列出并置灰，当前项 ✓ 置灰，isCurrent 按 header.cwd 而非账本', async () => {
  const tmp = makeTempHome()
  try {
    const dirA = join(tmp.workspacesDir, 'wsA')
    const dirB = join(tmp.workspacesDir, 'wsB')
    const dirWt = join(tmp.workspacesDir, 'wsWorktree')
    const dirSub = join(tmp.workspacesDir, 'wsSubmodule')
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
    mkdirSync(dirWt, { recursive: true })
    mkdirSync(dirSub, { recursive: true })
    writeFileSync(join(dirWt, '.git'), 'gitdir: C:/repo/.git/worktrees/x\n')
    writeFileSync(join(dirSub, '.git'), 'gitdir: ../.git/modules/x\n')

    const header = { type: 'session', version: 4, id: 's1', cwd: dirA, createdAt: 1 }
    writeSessionLog(tmp.home, dirA, 's1', { header })

    const wsA = makeWorkspace('wsA', dirA, { title: '项目A', sessionIds: ['s1'] })
    const wsB = makeWorkspace('wsB', dirB, { title: '项目B', sessionIds: ['s1'] }) // ledger mismatch: says s1 is here too
    const wsMissing = makeWorkspace('wsMissing', join(tmp.workspacesDir, 'gone'), { title: '已删除', status: 'missing' })
    const wsWt = makeWorkspace('wsWt', dirWt, { title: 'WT' })
    const wsSub = makeWorkspace('wsSub', dirSub, { title: 'SUB' })
    const wsNoStatus = makeWorkspace('wsNoStatus', dirB, { title: '无 status 函数', noStatus: true })
    const registry = makeRegistry([wsA, wsB, wsMissing, wsWt, wsSub, wsNoStatus])
    const io = makeIo()
    const ctx = makeCtx({
      workspaceRegistry: registry,
      sessionPersistence: makePersistence(tmp.home),
      sessions: makeSessions(),
      agents: makeAgents(),
      workingDirectory: makeWorkingDirectory(),
    })
    const core = createSessionMoveCore(ctx, { io, dshHome: tmp.home })
    const result = await core.listWorkspaces({ sessionId: 's1' })
    assert.equal(result.ok, true)
    assert.deepEqual(result.items.map((item) => item.workspaceId), ['wsA', 'wsB', 'wsMissing', 'wsWt', 'wsSub', 'wsNoStatus'], 'full list in registry order')

    const itemA = result.items[0]
    assert.equal(itemA.isCurrent, true)
    assert.equal(itemA.disabled, true)
    assert.equal(itemA.disabledReason, 'current')
    assert.equal(itemA.title, '项目A')
    assert.equal(itemA.path, dirA)

    const itemB = result.items[1]
    assert.equal(itemB.isCurrent, false, 'ledger says s1 but header.cwd says wsA -> not current')
    assert.equal(itemB.disabled, false)
    assert.equal(itemB.disabledReason, null)

    const itemMissing = result.items[2]
    assert.equal(itemMissing.disabled, true)
    assert.equal(itemMissing.disabledReason, 'missing-dir')
    assert.equal(itemMissing.isCurrent, false)

    assert.equal(result.items[3].disabledReason, 'worktree')
    assert.equal(result.items[4].disabledReason, 'submodule')
    assert.equal(result.items[5].disabled, false, 'no status() falls back to the directory check')
    assert.equal(result.items[5].disabledReason, null)
    assert.equal(io.counts.mkdir + io.counts.rename + io.counts.writeFile, 0, 'listWorkspaces is read-only')
  } finally {
    tmp.cleanup()
  }
})

test('Q4 当前项目目录 missing 时仍显示且 isCurrent:true、disabled:true（current 优先于 missing-dir）', async () => {
  const tmp = makeTempHome()
  try {
    const gone = join(tmp.workspacesDir, 'gone-project')
    const dirB = join(tmp.workspacesDir, 'wsB')
    mkdirSync(dirB, { recursive: true })
    const header = { type: 'session', version: 4, id: 's1', cwd: gone, createdAt: 1 }
    const wsGone = makeWorkspace('wsGone', gone, { title: '已消失的项目', status: 'missing', sessionIds: ['s1'] })
    const wsB = makeWorkspace('wsB', dirB, { title: '项目B' })
    const registry = makeRegistry([wsGone, wsB])
    const ctx = makeCtx({
      workspaceRegistry: registry,
      sessionPersistence: makePersistence(tmp.home, {
        statImpl: async () => ({ header, sizeBytes: 1, formatStatus: 'current' }),
      }),
      sessions: makeSessions(),
      agents: makeAgents(),
      workingDirectory: makeWorkingDirectory(),
    })
    const core = createSessionMoveCore(ctx, { io: makeIo(), dshHome: tmp.home })
    const result = await core.listWorkspaces({ sessionId: 's1' })
    assert.equal(result.ok, true)
    const item = result.items.find((entry) => entry.workspaceId === 'wsGone')
    assert.equal(item.isCurrent, true)
    assert.equal(item.disabled, true)
    assert.equal(item.disabledReason, 'current')
    const other = result.items.find((entry) => entry.workspaceId === 'wsB')
    assert.equal(other.isCurrent, false)
    assert.equal(other.disabled, false)
  } finally {
    tmp.cleanup()
  }
})

/* ------------------------------------------------------------------ */
/* 12. Security headers, 64KB streaming cap, diagnostics               */
/* ------------------------------------------------------------------ */

test('isAllowedHostName: only loopback hosts (localhost / 127.0.0.0/8 / ::1) are allowed', () => {
  for (const hostname of ['localhost', 'LOCALHOST', '127.0.0.1', '127.0.0.2', '127.255.255.254', '::1']) {
    assert.equal(isAllowedHostName(hostname), true, hostname)
  }
  for (const hostname of [
    '', ' ', '192.168.1.5', '192.168.1.20', '10.0.0.1', '172.16.0.1', '0.0.0.0', '169.254.1.1',
    '8.8.8.8', '1.1.1.1', '::', '::2', 'fe80::1', '2001:4860:4860::8888', '::ffff:127.0.0.1',
    'evil.example', 'localhost.evil.example', '127.0.0.1.evil.example', '127.0.0.1 ', '127.1', null, undefined,
  ]) {
    assert.equal(isAllowedHostName(hostname), false, String(hostname))
  }
  const ok = (host) => checkSessionMoveRequest({ headers: { host } }).ok
  for (const host of ['127.0.0.1:3000', '127.0.0.2:3000', 'localhost:3000', '[::1]:3000']) assert.equal(ok(host), true, host)
  for (const host of ['192.168.1.5:3000', '0.0.0.0:3000', '8.8.8.8:3000', '[2001:4860:4860::8888]:3000', 'evil.example:3000']) {
    const result = checkSessionMoveRequest({ headers: { host } })
    assert.equal(result.ok, false, host)
    assert.equal(result.status, 403, host)
    assert.equal(result.error, 'HostNotAllowed', host)
  }
})

test('安全头：Host/sec-fetch-site/Origin/自定义头/content-type/方法 全部按表拒绝；正常请求 200', async () => {
  const w = makeWorld()
  const ctx = w.ctx
  const { routes } = mountTestHost(ctx, { dshHome: w.tmp.home, io: w.io })
  // The mounted core has its own io/services view over the same w.ctx; keep w ctx services.
  try {
    const listed = await callRoute(routes, SESSION_MOVE_WORKSPACES_PATH, {
      url: SESSION_MOVE_WORKSPACES_PATH + '?sessionId=' + w.sessionId,
      headers: GOOD_HOST,
    })
    assert.equal(listed.status, 200)
    assert.equal(listed.json.ok, true)
    // Loopback Host variants all pass the guard (localhost / 127.0.0.0/8 / ::1).
    for (const host of ['127.0.0.2:3000', 'localhost:3000', '[::1]:3000']) {
      const allowed = await callRoute(routes, SESSION_MOVE_WORKSPACES_PATH, {
        url: SESSION_MOVE_WORKSPACES_PATH + '?sessionId=' + w.sessionId,
        headers: { host },
      })
      assert.equal(allowed.status, 200, host)
    }
    const statAfterList = w.persistence.state.statCalls
    const listCallsAfterList = w.registry.listCalls

    const badHost = await callRoute(routes, SESSION_MOVE_WORKSPACES_PATH, {
      url: SESSION_MOVE_WORKSPACES_PATH + '?sessionId=' + w.sessionId,
      headers: { host: 'evil.com' },
    })
    assert.equal(badHost.status, 403)
    assert.equal(badHost.json.code, 'HostNotAllowed')

    // Non-loopback IPs are refused too: only localhost / 127.0.0.0/8 / ::1 are allowed.
    for (const host of ['192.168.1.5:3000', '0.0.0.0:3000', '8.8.8.8:3000', '[2001:4860:4860::8888]:3000']) {
      const refused = await callRoute(routes, SESSION_MOVE_WORKSPACES_PATH, {
        url: SESSION_MOVE_WORKSPACES_PATH + '?sessionId=' + w.sessionId,
        headers: { host },
      })
      assert.equal(refused.status, 403, host)
      assert.equal(refused.json.code, 'HostNotAllowed', host)
    }

    const crossSite = await callRoute(routes, SESSION_MOVE_MOVE_PATH, {
      method: 'POST',
      headers: { ...GOOD_POST_HEADERS, 'sec-fetch-site': 'cross-site' },
      body: JSON.stringify({ sessionId: w.sessionId, workspaceId: 'wsB' }),
    })
    assert.equal(crossSite.status, 403)
    assert.equal(crossSite.json.code, 'CrossSite')

    const wrongOrigin = await callRoute(routes, SESSION_MOVE_MOVE_PATH, {
      method: 'POST',
      headers: { ...GOOD_POST_HEADERS, origin: 'http://evil.example' },
      body: JSON.stringify({ sessionId: w.sessionId, workspaceId: 'wsB' }),
    })
    assert.equal(wrongOrigin.status, 403)
    assert.equal(wrongOrigin.json.code, 'OriginMismatch')

    const noCustomHeader = await callRoute(routes, SESSION_MOVE_MOVE_PATH, {
      method: 'POST',
      headers: { host: GOOD_HOST.host, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: w.sessionId, workspaceId: 'wsB' }),
    })
    assert.equal(noCustomHeader.status, 403)
    assert.equal(noCustomHeader.json.code, 'MissingSessionMoveHeader')

    // An unrelated custom header does NOT satisfy the sessionMove route.
    const wrongHeader = await callRoute(routes, SESSION_MOVE_MOVE_PATH, {
      method: 'POST',
      headers: { host: GOOD_HOST.host, 'content-type': 'application/json', 'x-dsh-something-else': '1' },
      body: JSON.stringify({ sessionId: w.sessionId, workspaceId: 'wsB' }),
    })
    assert.equal(wrongHeader.status, 403)
    assert.equal(wrongHeader.json.code, 'MissingSessionMoveHeader')

    const textPlain = await callRoute(routes, SESSION_MOVE_MOVE_PATH, {
      method: 'POST',
      headers: { host: GOOD_HOST.host, 'content-type': 'text/plain', [SESSION_MOVE_HEADER]: '1' },
      body: JSON.stringify({ sessionId: w.sessionId, workspaceId: 'wsB' }),
    })
    assert.equal(textPlain.status, 403)
    assert.equal(textPlain.json.code, 'BadContentType')

    const formType = await callRoute(routes, SESSION_MOVE_MOVE_PATH, {
      method: 'POST',
      headers: { host: GOOD_HOST.host, 'content-type': 'application/x-www-form-urlencoded', [SESSION_MOVE_HEADER]: '1' },
      body: JSON.stringify({ sessionId: w.sessionId, workspaceId: 'wsB' }),
    })
    assert.equal(formType.status, 403)
    assert.equal(formType.json.code, 'BadContentType')

    const wrongMethod = await callRoute(routes, SESSION_MOVE_MOVE_PATH, {
      method: 'GET',
      headers: GOOD_HOST,
    })
    assert.equal(wrongMethod.status, 405)
    assert.equal(wrongMethod.json.code, 'request/method')

    const listedWrongMethod = await callRoute(routes, SESSION_MOVE_WORKSPACES_PATH, {
      method: 'POST',
      headers: GOOD_HOST,
    })
    assert.equal(listedWrongMethod.status, 405)

    // None of the refused requests touched the session.
    assert.equal(w.persistence.state.statCalls, statAfterList, 'refused requests never reached persistence.stat')
    assert.equal(w.registry.listCalls, listCallsAfterList, 'refused requests never reached registry.list')
    assert.equal(w.io.counts.mkdir + w.io.counts.rename + w.io.counts.writeFile, 0)

    // A well-formed request succeeds.
    const okMove = await callRoute(routes, SESSION_MOVE_MOVE_PATH, {
      method: 'POST',
      headers: GOOD_POST_HEADERS,
      body: JSON.stringify({ sessionId: w.sessionId, workspaceId: 'wsB' }),
    })
    assert.equal(okMove.status, 200, JSON.stringify(okMove.json))
    assert.equal(okMove.json.ok, true)
    assert.equal(okMove.json.moved, true)
    assert.equal(okMove.json.fromWorkspaceId, 'wsA')
    assert.equal(okMove.json.toWorkspaceId, 'wsB')
  } finally {
    w.tmp.cleanup()
  }
})

test('POST /move 参数与错误码：非 JSON 400、缺字段 400、找不到会话/项目 404，状态码映射全表', async () => {
  const w = makeWorld()
  const { routes } = mountTestHost(w.ctx, { dshHome: w.tmp.home, io: w.io })
  try {
    const badJson = await callRoute(routes, SESSION_MOVE_MOVE_PATH, {
      method: 'POST',
      headers: GOOD_POST_HEADERS,
      body: '{not json',
    })
    assert.equal(badJson.status, 400)
    assert.equal(badJson.json.code, 'request/json')

    const arrayBody = await callRoute(routes, SESSION_MOVE_MOVE_PATH, {
      method: 'POST',
      headers: GOOD_POST_HEADERS,
      body: '[]',
    })
    assert.equal(arrayBody.status, 400)
    assert.equal(arrayBody.json.code, 'request/json')

    const noSession = await callRoute(routes, SESSION_MOVE_MOVE_PATH, {
      method: 'POST',
      headers: GOOD_POST_HEADERS,
      body: JSON.stringify({ workspaceId: 'wsB' }),
    })
    assert.equal(noSession.status, 400)
    assert.equal(noSession.json.code, 'request/missing-session')

    const noWorkspace = await callRoute(routes, SESSION_MOVE_MOVE_PATH, {
      method: 'POST',
      headers: GOOD_POST_HEADERS,
      body: JSON.stringify({ sessionId: w.sessionId }),
    })
    assert.equal(noWorkspace.status, 400)
    assert.equal(noWorkspace.json.code, 'request/missing-workspace')

    const missingSession = await callRoute(routes, SESSION_MOVE_MOVE_PATH, {
      method: 'POST',
      headers: GOOD_POST_HEADERS,
      body: JSON.stringify({ sessionId: 'no-such-session', workspaceId: 'wsB' }),
    })
    assert.equal(missingSession.status, 404)
    assert.equal(missingSession.json.code, 'session/not-found')
    assert.equal(missingSession.json.ok, false)
    assert.equal(typeof missingSession.json.message, 'string')

    const missingWorkspace = await callRoute(routes, SESSION_MOVE_MOVE_PATH, {
      method: 'POST',
      headers: GOOD_POST_HEADERS,
      body: JSON.stringify({ sessionId: w.sessionId, workspaceId: 'no-such-ws' }),
    })
    assert.equal(missingWorkspace.status, 404)
    assert.equal(missingWorkspace.json.code, 'workspace/not-found')

    // statusFor full table (N-c).
    assert.equal(statusFor({ ok: true }), 200)
    const expect = {
      'request/missing-session': 400,
      'request/json': 400,
      'request/method': 400,
      'session/not-found': 404,
      'session/log-not-found': 404,
      'workspace/not-found': 404,
      'session/active': 409,
      'session/activity-unknown': 409,
      'session/writer-unavailable': 409,
      'session/same-workspace': 409,
      'session/target-exists': 409,
      'workspace/missing-dir': 409,
      'session/worktree': 409,
      'session/submodule': 409,
      'session/move-in-progress': 409,
      'runtime/incompatible': 409,
      'request/body-too-large': 413,
      'session-move/unavailable': 503,
      'move/file-failed': 500,
      'anything/else': 500,
    }
    for (const [code, status] of Object.entries(expect)) {
      assert.equal(statusFor({ ok: false, code }), status, code)
    }
  } finally {
    w.tmp.cleanup()
  }
})

test('64KB 流式上限：分块传入 >64KB body → 413 且 moveSession 未被调用（无 stat、无写盘）', async () => {
  const w = makeWorld()
  const { routes } = mountTestHost(w.ctx, { dshHome: w.tmp.home, io: w.io })
  try {
    const big = Buffer.concat([
      Buffer.from('{"sessionId":"' + w.sessionId + '","workspaceId":"wsB","pad":"'),
      Buffer.alloc(40 * 1024, 0x61),
      Buffer.alloc(40 * 1024, 0x61),
    ])
    assert.ok(big.length > 64 * 1024)
    const response = await callRoute(routes, SESSION_MOVE_MOVE_PATH, {
      method: 'POST',
      headers: GOOD_POST_HEADERS,
      chunks: [big.subarray(0, 40 * 1024), big.subarray(40 * 1024)],
    })
    assert.equal(response.status, 413)
    assert.equal(response.json.ok, false)
    assert.equal(response.json.code, 'request/body-too-large')
    assert.equal(w.persistence.state.statCalls, 0, 'handler never reached persistence.stat')
    assert.equal(w.registry.getCalls, 0, 'handler never reached registry.get')
    assert.equal(w.io.counts.mkdir + w.io.counts.rename + w.io.counts.writeFile, 0)
    assert.ok(existsSync(w.log.file), 'session untouched')

    // Exactly at the limit is still accepted (parsed then refused for a different reason: missing workspace).
    const baseBody = JSON.stringify({ sessionId: w.sessionId, workspaceId: '', pad: '' })
    const padLength = 64 * 1024 - Buffer.byteLength(baseBody)
    const atLimit = JSON.stringify({ sessionId: w.sessionId, workspaceId: '', pad: 'a'.repeat(padLength) })
    assert.equal(Buffer.byteLength(atLimit), 64 * 1024)
    const accepted = await callRoute(routes, SESSION_MOVE_MOVE_PATH, {
      method: 'POST',
      headers: GOOD_POST_HEADERS,
      body: atLimit,
    })
    assert.equal(accepted.status, 400)
    assert.equal(accepted.json.code, 'request/missing-workspace')
  } finally {
    w.tmp.cleanup()
  }
})

test('/diagnostics 只读：capabilities/registryShape/sessionsRootReadable/preflight 齐全且零写盘', async () => {
  const w = makeWorld()
  const { routes } = mountTestHost(w.ctx, { dshHome: w.tmp.home, io: w.io })
  try {
    const before = { mkdir: w.io.counts.mkdir, rename: w.io.counts.rename, write: w.io.counts.writeFile }
    const response = await callRoute(routes, SESSION_MOVE_DIAGNOSTICS_PATH, {
      url: SESSION_MOVE_DIAGNOSTICS_PATH + '?sessionId=' + w.sessionId + '&targetWorkspaceId=wsB',
      headers: GOOD_HOST,
    })
    assert.equal(response.status, 200)
    const diag = response.json
    assert.equal(diag.ok, true)
    assert.deepEqual(diag.capabilities, {
      workspaceRegistry: true,
      sessionPersistence: true,
      sessions: true,
      agents: true,
      workingDirectory: true,
      waterfall: true,
    })
    assert.equal(diag.registryShape.hasGet, true)
    assert.equal(diag.registryShape.hasList, true)
    assert.equal(diag.registryShape.hasTable, true)
    assert.equal(diag.registryShape.headersIsMap, true)
    assert.equal(diag.registryShape.sessionPathsIsMap, true)
    assert.equal(diag.registryShape.missingIsSet, true)
    assert.equal(diag.registryShape.invalidIsMap, true)
    assert.equal(diag.sessionsRootReadable, true)
    assert.equal(diag.preflight.ok, true)
    assert.equal(diag.preflight.workspaceId, 'wsB')
    assert.equal(diag.preflight.live, false)
    assert.equal(diag.preflight.fromWorkspaceId, 'wsA')
    assert.equal(diag.preflight.sourceDir, w.log.dir)
    assert.equal(diag.preflight.finalDir, join(w.tmp.home, 'sessions', projectKey(w.dirB), encodeSegment(w.sessionId)))
    assert.equal(w.io.counts.mkdir, before.mkdir, 'diagnostics makes no mkdir call')
    assert.equal(w.io.counts.rename, before.rename, 'diagnostics makes no rename call')
    assert.equal(w.io.counts.writeFile, before.write, 'diagnostics makes no writeFile call')
    assert.ok(existsSync(w.log.file))

    // Without sessionId: capabilities only, no preflight.
    const bare = await callRoute(routes, SESSION_MOVE_DIAGNOSTICS_PATH, {
      url: SESSION_MOVE_DIAGNOSTICS_PATH,
      headers: GOOD_HOST,
    })
    assert.equal(bare.status, 200)
    assert.equal(bare.json.ok, true)
    assert.equal(bare.json.preflight, undefined)

    // Diagnostics also guards its request.
    const denied = await callRoute(routes, SESSION_MOVE_DIAGNOSTICS_PATH, {
      url: SESSION_MOVE_DIAGNOSTICS_PATH,
      headers: { host: 'evil.com' },
    })
    assert.equal(denied.status, 403)
  } finally {
    w.tmp.cleanup()
  }
})

test('同会话并发闸：正在移动的 session 第二次请求立即 409 session/move-in-progress；完成后可再移', async () => {
  let releaseGate
  const gate = new Promise((resolve) => { releaseGate = resolve })
  let signalStarted
  const started = new Promise((resolve) => { signalStarted = resolve })
  let firstRename = true
  const io = makeIo({
    rename: async () => {
      if (firstRename) {
        firstRename = false
        signalStarted()
        await gate
      }
    },
  })
  const w = makeWorld({ io })
  try {
    const first = w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
    await started
    const second = await w.core.moveSession({ sessionId: w.sessionId, workspaceId: 'wsB' })
    assert.equal(second.ok, false)
    assert.equal(second.code, 'session/move-in-progress')
    assert.equal(statusFor(second), 409)
    releaseGate()
    const firstResult = await first
    assert.equal(firstResult.ok, true, JSON.stringify(firstResult))
    assert.equal(firstResult.moved, true)
  } finally {
    try { releaseGate() } catch (error) {}
    w.tmp.cleanup()
  }
})

/* ------------------------------------------------------------------ */
/* 13. N8 recoverStagedMoves                                           */
/* ------------------------------------------------------------------ */

test('N8 recoverStagedMoves：暂存目录 header 指向合法目标且目标不存在 → rename 完成恢复；碰撞 → 留在暂存并 warn', async () => {
  const tmp = makeTempHome()
  try {
    const dirB = join(tmp.workspacesDir, 'wsB')
    mkdirSync(dirB, { recursive: true })
    const staging = join(tmp.home, STAGING_DIRNAME)
    mkdirSync(staging, { recursive: true })

    // 1) recoverable staged dir
    const recoverId = 'recover-1'
    const recoverDir = join(staging, encodeSegment(recoverId) + '-1700')
    mkdirSync(recoverDir, { recursive: true })
    const recoverHeader = { type: 'session', version: 4, id: recoverId, cwd: dirB, createdAt: 1 }
    const recoverFile = join(recoverDir, 'session.v4.jsonl.zstd')
    writeFileSync(recoverFile, Buffer.concat([zstdFrame(JSON.stringify(recoverHeader) + '\n'), zstdFrame('{"type":"turn/start","seq":0}\n')]))
    const recoverDestination = join(tmp.home, 'sessions', projectKey(dirB), encodeSegment(recoverId))

    // 2) colliding staged dir (destination already exists)
    const collisionId = 'recover-2'
    const collisionDir = join(staging, encodeSegment(collisionId) + '-1701')
    mkdirSync(collisionDir, { recursive: true })
    const collisionHeader = { type: 'session', version: 4, id: collisionId, cwd: dirB, createdAt: 1 }
    writeFileSync(join(collisionDir, 'session.v4.jsonl.zstd'), zstdFrame(JSON.stringify(collisionHeader) + '\n'))
    const collisionDestination = join(tmp.home, 'sessions', projectKey(dirB), encodeSegment(collisionId))
    mkdirSync(collisionDestination, { recursive: true })
    writeFileSync(join(collisionDestination, 'keep.txt'), 'existing destination must not be overwritten')

    const io = makeIo()
    const ctx = makeCtx({
      workspaceRegistry: makeRegistry([]),
      sessionPersistence: makePersistence(tmp.home),
      sessions: makeSessions(),
      agents: makeAgents(),
      workingDirectory: makeWorkingDirectory(),
    })
    const core = createSessionMoveCore(ctx, { io, dshHome: tmp.home })
    const result = await core.recoverStagedMoves()

    assert.equal(result.recovered.length, 1)
    assert.equal(result.recovered[0].destination, recoverDestination)
    assert.equal(existsSync(recoverDestination), true, 'staged directory moved to its destination')
    assert.equal(existsSync(recoverDir), false, 'staged dir gone after recovery')
    assert.equal(inspectHeader(readFileSync(join(recoverDestination, 'session.v4.jsonl.zstd')), true).header.cwd, dirB)

    assert.equal(result.collisions.length, 1, JSON.stringify(result))
    assert.equal(result.collisions[0].staged, collisionDir)
    assert.equal(result.collisions[0].destination, collisionDestination)
    assert.equal(existsSync(collisionDir), true, 'colliding staged dir left in place')
    assert.equal(readFileSync(join(collisionDestination, 'keep.txt'), 'utf8'), 'existing destination must not be overwritten')
    assert.ok(ctx.logger.warns.some((line) => line.includes('collides')), 'collision logged a warning: ' + JSON.stringify(ctx.logger.warns))
  } finally {
    tmp.cleanup()
  }
})

/* ------------------------------------------------------------------ */
/* C1: staging directory uses the bundle-owned name                    */
/* ------------------------------------------------------------------ */

test('C1 暂存目录独立命名：STAGING_DIRNAME 为 .dsh-session-move-staging，core.paths.stagingRoot 指向 $DSH_HOME/<STAGING_DIRNAME>', async () => {
  assert.equal(STAGING_DIRNAME, '.dsh-session-move-staging', 'constant is the bundle-owned staging dir name')
  const tmp = makeTempHome()
  try {
    const ctx = makeCtx({
      workspaceRegistry: makeRegistry([]),
      sessionPersistence: makePersistence(tmp.home),
      sessions: makeSessions(),
      agents: makeAgents(),
      workingDirectory: makeWorkingDirectory(),
    })
    const core = createSessionMoveCore(ctx, { io: makeIo(), dshHome: tmp.home })
    assert.equal(typeof core.paths, 'object', 'core exposes its resolved paths')
    assert.equal(core.paths.stagingRoot, join(tmp.home, '.dsh-session-move-staging'))
    assert.equal(basename(core.paths.stagingRoot), STAGING_DIRNAME)
    assert.equal(core.paths.sessionsRoot, join(tmp.home, 'sessions'))
    // The staging root is deliberately NOT the reference plugin's shared dir.
    assert.notEqual(basename(core.paths.stagingRoot), '.session-move-staging')

    // Behaviour: a real move stages under <home>/<STAGING_DIRNAME>, never under the shared name.
    const dirA = join(tmp.workspacesDir, 'wsA')
    const dirB = join(tmp.workspacesDir, 'wsB')
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
    const header = { type: 'session', version: 4, id: 's-stage', cwd: dirA, createdAt: 1 }
    writeSessionLog(tmp.home, dirA, 's-stage', { header })
    const wsA = makeWorkspace('wsA', dirA, { sessionIds: ['s-stage'] })
    const wsB = makeWorkspace('wsB', dirB, {})
    const io = makeIo()
    const ctx2 = makeCtx({
      workspaceRegistry: makeRegistry([wsA, wsB]),
      sessionPersistence: makePersistence(tmp.home),
      sessions: makeSessions(),
      agents: makeAgents(),
      workingDirectory: makeWorkingDirectory(),
    })
    const core2 = createSessionMoveCore(ctx2, { io, dshHome: tmp.home })
    const moved = await core2.moveSession({ sessionId: 's-stage', workspaceId: 'wsB' })
    assert.equal(moved.ok, true, JSON.stringify(moved))
    assert.equal(moved.moved, true)
    const stagedRenames = io.calls.rename.filter(([from, to]) => String(from).includes('staging') || String(to).includes('staging'))
    assert.equal(stagedRenames.length >= 1, true, 'a rename went through the staging dir')
    assert.ok(stagedRenames.some(([, to]) => String(to).startsWith(join(tmp.home, '.dsh-session-move-staging'))), 'staged path lives under the bundle-owned staging root')
    assert.equal(stagedRenames.some(([, to]) => String(to).includes('.session-move-staging') && !String(to).includes('.dsh-session-move-staging')), false, 'never touches the shared reference-plugin staging dir')
    assert.equal(existsSync(join(tmp.home, '.session-move-staging')), false, 'shared staging dir is never created')
  } finally {
    tmp.cleanup()
  }
})