/**
 * Loopback-only request guard for the dsh-session-move Host routes.
 *
 * Extracted from the shared request-guard implementation in ui-tweaks for this
 * standalone plugin. The desktop WebView reaches the Host through a
 * custom scheme proxy that strips `Origin` / `Sec-Fetch-Site` and forwards to
 * `127.0.0.1:<port>`, so a missing Origin is normal. A DNS-rebinding page,
 * however, sends a Host naming the attacker's domain, so only loopback hosts
 * (`localhost`, `127.0.0.0/8`, `::1`) are accepted. An Origin, when present, must equal the Host
 * authority; `cross-site` fetch metadata is refused; POST adds JSON content type
 * and our custom header (a cross-site non-simple request needs a preflight this
 * server never grants).
 */
import { isIP } from 'node:net'

/** Custom header required on POST routes unless `options.headerName` overrides it. */
export const SESSION_MOVE_HEADER = 'x-dsh-session-move'

/** First string value of a Node header (arrays only when duplicated). */
function firstHeader(value) {
  return typeof value === 'string' ? value : ''
}

/**
 * Parse a raw `Host` header into its hostname/port. Rejects anything carrying
 * userinfo, a path, a query, or whitespace so `new URL` cannot reinterpret it.
 * @param rawHost - raw Host header string.
 * @returns parsed parts or null.
 */
export function parseRequestHost(rawHost) {
  if (typeof rawHost !== 'string') return null
  const host = rawHost.trim()
  if (!host || /[\s@/\\?#]/.test(host)) return null
  let url
  try {
    url = new URL('http://' + host)
  } catch (error) {
    return null
  }
  if (url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') return null
  let hostname = url.hostname.toLowerCase()
  if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1)
  if (!hostname) return null
  return { host, hostname, port: url.port, authority: url.host.toLowerCase() }
}

/** Loopback hosts only (`localhost`, IPv4 `127.0.0.0/8`, IPv6 `::1`): any other IP or a DNS-rebinding Host is refused. */
export function isAllowedHostName(hostname) {
  if (typeof hostname !== 'string' || hostname === '') return false
  const name = hostname.toLowerCase()
  if (name === 'localhost') return true
  if (isIP(name) === 4) return name.split('.')[0] === '127'
  return name === '::1'
}

/** Whether an Origin header names the same authority as the Host header. */
function originMatchesHost(originHeader, parsedHost) {
  let origin
  try {
    origin = new URL(originHeader)
  } catch (error) {
    return false
  }
  if (origin.protocol !== 'http:' && origin.protocol !== 'https:') return false
  if (origin.username !== '' || origin.password !== '') return false
  if (origin.pathname !== '/' || origin.search !== '' || origin.hash !== '') return false
  let originHostname = origin.hostname.toLowerCase()
  if (originHostname.startsWith('[') && originHostname.endsWith(']')) originHostname = originHostname.slice(1, -1)
  if (originHostname !== parsedHost.hostname) return false
  const defaultPort = origin.protocol === 'https:' ? '443' : '80'
  return (origin.port || defaultPort) === (parsedHost.port || defaultPort)
}

/**
 * Request guard for the three session-move routes.
 * @param req - incoming request.
 * @param options - `{ post: true, headerName?: string }` for POST routes. The
 *   default header name is `x-dsh-session-move`.
 * @returns `{ ok: true, host }` or `{ ok: false, status, error, message }`.
 */
export function checkSessionMoveRequest(req, options = {}) {
  const headers = (req && req.headers) || {}
  const parsedHost = parseRequestHost(firstHeader(headers.host))
  if (!parsedHost || !isAllowedHostName(parsedHost.hostname)) {
    return { ok: false, status: 403, error: 'HostNotAllowed', message: '拒绝访问：Host 必须是本机回环地址（localhost、127.0.0.0/8 或 ::1）' }
  }
  const site = firstHeader(headers['sec-fetch-site']).toLowerCase()
  if (site === 'cross-site') {
    return { ok: false, status: 403, error: 'CrossSite', message: '拒绝跨站请求' }
  }
  const origin = firstHeader(headers.origin)
  if (origin !== '' && !originMatchesHost(origin, parsedHost)) {
    return { ok: false, status: 403, error: 'OriginMismatch', message: '拒绝访问：Origin 与 Host 不一致' }
  }
  if (options.post) {
    const contentType = firstHeader(headers['content-type'])
    const mime = contentType.split(';')[0].trim().toLowerCase()
    if (mime !== 'application/json') {
      return { ok: false, status: 403, error: 'BadContentType', message: '请求体必须是 application/json' }
    }
    const headerName = typeof options.headerName === 'string' && options.headerName.length > 0
      ? options.headerName.toLowerCase()
      : SESSION_MOVE_HEADER
    if (firstHeader(headers[headerName]) !== '1') {
      return { ok: false, status: 403, error: 'MissingSessionMoveHeader', message: '缺少必要的请求头' }
    }
  }
  return { ok: true, host: parsedHost }
}

/** Alias used by callers that prefer a generic name. */
export const checkRequest = checkSessionMoveRequest
