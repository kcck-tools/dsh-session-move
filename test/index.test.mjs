// Host entry test: apply() mounts exactly the three session-move routes with
// the request guard wired in by index.js.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  apply,
  SESSION_MOVE_WORKSPACES_PATH,
  SESSION_MOVE_MOVE_PATH,
  SESSION_MOVE_DIAGNOSTICS_PATH,
} from '../index.js'

test('index.js apply(): mounts only the three session-move routes and injects the guard', async () => {
  const home = mkdtempSync(join(tmpdir(), 'smove-entry-'))
  mkdirSync(join(home, 'sessions'), { recursive: true })
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const routeCalls = []
    let injectCall = null
    const root = {
      inject(names, fn) {
        injectCall = { names, fn }
      },
      logger: { warn() {} },
    }
    apply(root)
    assert.deepEqual(injectCall.names, ['webServer'])
    assert.equal(typeof injectCall.fn, 'function')

    const routes = []
    const ctx = {
      webServer: {
        register(route) {
          routes.push(route)
          return () => {}
        },
      },
      effect() {},
      logger: { warn() {}, info() {} },
    }
    injectCall.fn(ctx)
    assert.deepEqual(
      routes.map((route) => route.path),
      [SESSION_MOVE_WORKSPACES_PATH, SESSION_MOVE_MOVE_PATH, SESSION_MOVE_DIAGNOSTICS_PATH],
    )
    assert.equal(routes.length, 3)
    assert.equal(routes.every((route) => route.kind === 'exact' && typeof route.handler === 'function'), true)

    // The injected guard rejects a non-loopback Host before any Host service is touched.
    const workspaceRoute = routes.find((route) => route.path === SESSION_MOVE_WORKSPACES_PATH)
    let status = null
    let body = ''
    const res = {
      writeHead(code) { status = code },
      end(text) { body = text },
    }
    workspaceRoute.handler(
      { method: 'GET', url: SESSION_MOVE_WORKSPACES_PATH + '?sessionId=s1', headers: { host: 'evil.example' } },
      res,
    )
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(status, 403)
    assert.equal(JSON.parse(body).code, 'HostNotAllowed')
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 20))
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  }
})
