/**
 * Host entry for @kcck/dsh-session-move.
 *
 * Mounts only the three session-move HTTP routes and injects the request guard.
 */
import { checkSessionMoveRequest } from './guard.js'
import { mountSessionMoveHost } from './session-move-host.js'

export { parseRequestHost, isAllowedHostName, checkSessionMoveRequest } from './guard.js'
export {
  SESSION_MOVE_WORKSPACES_PATH,
  SESSION_MOVE_MOVE_PATH,
  SESSION_MOVE_DIAGNOSTICS_PATH,
  SESSION_MOVE_HEADER,
  STAGING_DIRNAME,
  createSessionMoveCore,
  mountSessionMoveHost,
} from './session-move-host.js'

/**
 * Register the session-move routes once the web server service is available.
 * A mount failure is logged and never thrown out of apply().
 * @param root - Host context.
 */
export function apply(root) {
  const startSessionMove = (ctx) => {
    if (!ctx || !ctx.webServer || typeof ctx.webServer.register !== 'function') return
    try {
      mountSessionMoveHost(ctx, { checkRequest: checkSessionMoveRequest })
    } catch (error) {
      const message = `[dsh-session-move] session move routes registration failed: ${String((error && error.message) || error)}`
      try {
        ctx.logger?.warn?.(message)
      } catch (ignored) {}
      try {
        root?.logger?.warn?.(message)
      } catch (ignored) {}
    }
  }

  if (root && typeof root.inject === 'function') {
    root.inject(['webServer'], startSessionMove)
  } else {
    startSessionMove(root)
  }
}
