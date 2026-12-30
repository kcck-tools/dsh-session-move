/**
 * Host half of `sessionMove`: move one stored conversation (Session) from its
 * current Workspace (project) to another one.
 *
 * This file is the standalone extraction from ui-tweaks.
 *
 * Why moving a conversation is more than a sidebar edit
 * ------------------------------------------------------
 * A Workspace owns a canonical directory, and a Session belongs to a Workspace
 * because its **log header** records that directory as `cwd`. The registry
 * indexes every stored header at startup and keeps a `sessionId -> cwd` map; a
 * Session whose header cwd does not match a Workspace path is filtered out of
 * that Workspace's membership.
 *
 * The JSONL persistence backend additionally derives the on-disk location from
 * the header: `<root>/--<projectKey(cwd)>--/<encodeSegment(id)>/session.vN.jsonl.zstd`,
 * and validates on open that the stored path matches the path the header
 * identifies. Moving a conversation therefore has to move four pieces of durable
 * state together:
 *
 *   1. the session directory, into the target Workspace's project directory;
 *   2. the first (header) record of the current log generation, whose `cwd` is
 *      rewritten to the target Workspace path (every later frame stays byte for
 *      byte identical);
 *   3. the workspace registry accounting (detach the old Workspaces, attach the
 *      target one), so the sidebar regroups immediately and stays correct across
 *      restarts;
 *   4. the working-directory state, so a live conversation continues in the new
 *      directory and a cold conversation with an explicit `working-directory/change`
 *      projection keeps pointing at the new directory after it is reopened.
 *
 * Any failure after the first mutation rolls every applied step back in the
 * only order the registry tolerates: detach target -> restore the live headers
 * (attachSession reads the live header to validate cwd) -> restore the header
 * index -> move the log back -> re-attach the source Workspaces -> restore the
 * working directory.
 *
 * This module holds no cordis top-level dependency: `createSessionMoveCore` is
 * pure enough to drive with a mock `io` / fake services in unit tests, and
 * `mountSessionMoveHost` wires the three guarded HTTP routes onto `ctx.webServer`.
 * The request guard is injected (`options.checkRequest`) from index.js so this
 * module has no dependency on the guard implementation.
 */
import { zstdCompressSync, zstdDecompressSync, constants as zlibConstants } from 'node:zlib'
import { readFileSync as fsReadFileSync, realpathSync as fsRealpathSync, statSync as fsStatSync } from 'node:fs'
import { mkdir, readFile, readdir, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, normalize, resolve } from 'node:path'

/* ------------------------------------------------------------------ */
/* Public constants                                                    */
/* ------------------------------------------------------------------ */

export const SESSION_MOVE_WORKSPACES_PATH = '/dsh-session-move/workspaces'
export const SESSION_MOVE_MOVE_PATH = '/dsh-session-move/move'
export const SESSION_MOVE_DIAGNOSTICS_PATH = '/dsh-session-move/diagnostics'
export const SESSION_MOVE_HEADER = 'x-dsh-session-move'

/** Cap for the POST body; anything past this is refused with 413 while streaming. */
export const MAX_MOVE_BODY_BYTES = 64 * 1024

/**
 * Staging directory under `$DSH_HOME`, deliberately outside the sessions root
 * and deliberately named after this bundle (not the reference plugin's shared
 * `.session-move-staging`): another session-move plugin that uses the same
 * folder name would otherwise fight over staged directories / auto-recover
 * each other's in-flight sessions at startup (v1 §2.1, v2.1 N-k).
 */
export const STAGING_DIRNAME = '.dsh-session-move-staging'

/** Above this many bytes the cold working-directory scan is skipped (with a warning). */
export const PROJECTION_SCAN_LIMIT_BYTES = 32 * 1024 * 1024

/** Zstandard frame magic (`0xFD2FB528` as an unsigned little-endian integer). */
const ZSTD_MAGIC = 4247762216
const CHECKSUM_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }
/** The current generation name; older generations share the `session[.vN].jsonl` shape. */
const GENERATION_FILE = /^session(?:\.v(0|[1-9][0-9]*))?\.jsonl(\.zstd)?$/

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function fail(code, message, extra) {
  return { ok: false, code, message, ...(extra || {}) }
}

function unavailable(missing) {
  return fail('session-move/unavailable', `缺少必要的宿主服务：${missing.join(', ')}`, { missing: [...missing] })
}

function dshHome() {
  const fromEnv = process.env.DSH_HOME
  return typeof fromEnv === 'string' && fromEnv.length > 0 ? fromEnv : join(homedir(), '.dsh')
}

/** The real filesystem, behind the replaceable `io` face the core uses. */
export function defaultIo() {
  return {
    readFile: (...args) => readFile(...args),
    writeFile: (...args) => writeFile(...args),
    mkdir: (...args) => mkdir(...args),
    rename: (...args) => rename(...args),
    readdir: (...args) => readdir(...args),
    realpath: (...args) => realpath(...args),
    stat: (...args) => stat(...args),
  }
}

function getService(ctx, name) {
  try {
    if (ctx && typeof ctx.get === 'function') {
      const value = ctx.get(name)
      if (value !== undefined && value !== null) return value
    }
  } catch (error) {
    // fall through to the plain-property lookup
  }
  try {
    return ctx ? ctx[name] : undefined
  } catch (error) {
    return undefined
  }
}

async function isDir(io, path) {
  try {
    const info = await io.stat(path)
    return !!(info && typeof info.isDirectory === 'function' && info.isDirectory())
  } catch (error) {
    return false
  }
}

/* ------------------------------------------------------------------ */
/* Path canonicalization (B4)                                          */
/* ------------------------------------------------------------------ */

/**
 * Canonical form used for every "is this the same directory?" comparison:
 * realpath (falling back to resolve when the path does not exist yet) ->
 * normalize -> strip trailing separators (keeping a drive/posix root) ->
 * lower-case on win32. Both sides of a comparison always go through this.
 * @param {string} input - path to canonicalize.
 * @param {object} [ioOverride] - optional io with a realpath function.
 * @returns {Promise<string>} canonical path.
 */
export async function canonicalPath(input, ioOverride) {
  const raw = typeof input === 'string' ? input : String(input === undefined || input === null ? '' : input)
  let resolved
  const realpathFn = ioOverride && typeof ioOverride.realpath === 'function' ? ioOverride.realpath : realpath
  try {
    resolved = await realpathFn(raw)
  } catch (error) {
    resolved = resolve(raw)
  }
  let out = normalize(resolved)
  // Keep a drive root (`C:\`) or the posix root (`/`), strip any other trailing separator.
  while (out.length > 1 && (out.endsWith('\\') || out.endsWith('/'))) {
    if (/^[A-Za-z]:[\\/]$/.test(out) || out === '/') break
    out = out.slice(0, -1)
  }
  if (process.platform === 'win32') out = out.toLowerCase()
  return out
}

/** Whether two paths name the same directory after canonicalization. */
export async function samePath(left, right, ioOverride) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  if (left.length === 0 || right.length === 0) return false
  const a = await canonicalPath(left, ioOverride)
  const b = await canonicalPath(right, ioOverride)
  return a === b
}

/* ------------------------------------------------------------------ */
/* Session directory naming (copied from the persistence backend)      */
/* ------------------------------------------------------------------ */

/**
 * Encode an arbitrary Session id as one safe path segment. Copied from the
 * session-persistence backend (`encodeSegment`) so this plugin derives exactly
 * the directory the backend itself would use.
 */
export function encodeSegment(raw) {
  const value = String(raw)
  if (value.length === 0) throw new Error('cannot encode an empty path segment')
  if (value === '.') return '~002E'
  if (value === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/**
 * The readable project-directory key for a canonical path. Copied from the
 * session-persistence backend (`projectKey`): separators become `-`, unsafe
 * code units use `~XXXX`, the result is bounded and wrapped in `--`.
 */
export function projectKey(cwd) {
  const value = String(cwd)
  if (value.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

/* ------------------------------------------------------------------ */
/* Zstandard frame surgery                                             */
/* ------------------------------------------------------------------ */

/**
 * Locate complete Zstandard frames without decompressing their blocks. Copied
 * from the backend's `scanZstdFrames`; only the first (header) frame is needed.
 */
export function scanZstdFrames(buffer, maxFrames = Number.POSITIVE_INFINITY) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`)
    }
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 24) !== 0) {
      throw new Error(`corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`)
    }
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) throw new Error(`corrupt Zstandard session log: reserved block type at byte ${offset - 3}`)
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
    if (frames.length === maxFrames) return { frames }
  }
  return { frames }
}

/** Read the header record out of a stored log, plus the byte length of its frame. */
export function inspectHeader(buffer, compressed) {
  if (compressed) {
    const { frames } = scanZstdFrames(buffer, 1)
    const first = frames[0]
    if (first === undefined) throw new Error('corrupt session log: no complete Zstandard frame')
    const plaintext = zstdDecompressSync(buffer.subarray(first.start, first.end))
    if (plaintext.length === 0 || plaintext[plaintext.length - 1] !== 10) {
      throw new Error('corrupt session log: first frame is not exactly one header line')
    }
    const line = plaintext.subarray(0, plaintext.length - 1).toString('utf8')
    return { header: JSON.parse(line), headerEnd: first.end }
  }
  const newline = buffer.indexOf(10)
  if (newline < 0) throw new Error('corrupt session log: header line is not newline-terminated')
  const line = buffer.subarray(0, newline).toString('utf8')
  return { header: JSON.parse(line), headerEnd: newline + 1 }
}

/** The current (highest) generation file inside one session directory. */
export async function findCurrentLogFile(dir, io) {
  const fs = io || defaultIo()
  let names = []
  try {
    names = await fs.readdir(dir)
  } catch (error) {
    return undefined
  }
  let best
  for (const entry of names || []) {
    const fileName = typeof entry === 'string' ? entry : (entry && entry.name)
    if (typeof fileName !== 'string') continue
    const match = GENERATION_FILE.exec(fileName)
    if (match === null) continue
    const version = match[1] === undefined ? 0 : Number(match[1])
    if (best === undefined || version > best.version) {
      best = { path: join(dir, fileName), version, compressed: match[2] === '.zstd' }
    }
  }
  return best
}

/**
 * Replace the header record's `cwd` in one stored log. The rest of the artifact
 * (all committed event frames, plus any torn tail the backend will recover) is
 * copied through byte for byte.
 */
export async function rewriteHeaderCwd(logPath, compressed, nextCwd, io) {
  const fs = io || defaultIo()
  const before = await fs.readFile(logPath)
  const inspected = inspectHeader(before, compressed)
  if (typeof inspected.header !== 'object' || inspected.header === null || inspected.header.type !== 'session') {
    throw new Error('corrupt session log: first line is not a session header')
  }
  const header = { ...inspected.header, cwd: nextCwd }
  const text = `${JSON.stringify(header)}\n`
  let next
  if (compressed) {
    const frame = zstdCompressSync(Buffer.from(text, 'utf8'), CHECKSUM_OPTIONS)
    const decoded = zstdDecompressSync(frame).toString('utf8')
    if (decoded !== text) throw new Error('could not verify the rewritten header frame')
    next = Buffer.concat([frame, before.subarray(inspected.headerEnd)])
  } else {
    next = Buffer.concat([Buffer.from(text, 'utf8'), before.subarray(inspected.headerEnd)])
  }
  const temporary = `${logPath}.session-move.tmp`
  await fs.writeFile(temporary, next)
  await fs.rename(temporary, logPath)
  // Read the artifact back: the next open by the backend validates this exact
  // identity, so a silent failure here must never be reported as success.
  const after = inspectHeader(await fs.readFile(logPath), compressed)
  if (after.header.cwd !== nextCwd) throw new Error('rewritten session header did not retain its new cwd')
  return { header, bytes: next.length }
}

/* ------------------------------------------------------------------ */
/* Git boundary check (B6 + N-e)                                       */
/* ------------------------------------------------------------------ */

function defaultGitDeps() {
  return { statSync: fsStatSync, readFileSync: fsReadFileSync, realpathSync: fsRealpathSync }
}

/**
 * Walk up from a directory to the volume root looking for `.git`.
 *
 * - a `.git` directory is an ordinary git repository -> allowed (`none`);
 * - a `.git` file whose target contains `/worktrees/` is a linked Git worktree
 *   -> refused (`worktree`);
 * - a `.git` file whose target contains `/.git/modules/` or `/modules/` is a
 *   Git submodule -> refused (`submodule`);
 * - an unreadable `.git` stat/read or an unrecognized `.git` file pointer is
 *   refused fail-closed (`worktree` with a `reason`).
 *
 * `statSync` follows symlinks, so a `.git` symlink pointing at a directory is
 * treated as a directory and one pointing at a file is read as a file.
 * @param {string} inputPath - directory to check (typically a session cwd).
 * @param {object} [deps] - optional fs overrides for unit tests.
 * @returns {{ kind: 'none' | 'worktree' | 'submodule', reason?: string }}
 */
export function checkGitBoundary(inputPath, deps = {}) {
  const statSync = typeof deps.statSync === 'function' ? deps.statSync : fsStatSync
  const readFileSync = typeof deps.readFileSync === 'function' ? deps.readFileSync : fsReadFileSync
  const realpathSync = typeof deps.realpathSync === 'function' ? deps.realpathSync : fsRealpathSync
  if (typeof inputPath !== 'string' || inputPath.length === 0) return { kind: 'none' }
  let cur
  try {
    cur = realpathSync(inputPath)
  } catch (error) {
    cur = resolve(inputPath)
  }
  for (;;) {
    const gitPath = join(cur, '.git')
    let info
    let missing = false
    try {
      info = statSync(gitPath)
    } catch (error) {
      const code = error && error.code
      if (code === 'ENOENT' || code === 'ENOTDIR') missing = true
      else return { kind: 'worktree', reason: 'unreadable-git-entry' }
    }
    if (!missing) {
      if (!info || typeof info.isDirectory !== 'function' || typeof info.isFile !== 'function') {
        return { kind: 'worktree', reason: 'unsupported-git-entry' }
      }
      if (info.isDirectory()) return { kind: 'none' }
      if (info.isFile()) {
        let text
        try {
          text = String(readFileSync(gitPath, 'utf8'))
        } catch (error) {
          return { kind: 'worktree', reason: 'unreadable-git-file' }
        }
        const normalized = text.replace(/\\/g, '/')
        if (normalized.includes('/worktrees/')) return { kind: 'worktree', reason: 'gitdir-worktree' }
        if (normalized.includes('/.git/modules/') || normalized.includes('/modules/')) {
          return { kind: 'submodule', reason: 'gitdir-submodule' }
        }
        return { kind: 'worktree', reason: 'unknown-git-file' }
      }
      return { kind: 'worktree', reason: 'unsupported-git-entry' }
    }
    let parent
    try {
      parent = dirname(cur)
    } catch (error) {
      break
    }
    if (!parent || parent === cur) break
    cur = parent
  }
  return { kind: 'none' }
}

/* ------------------------------------------------------------------ */
/* HTTP status map (N-c)                                               */
/* ------------------------------------------------------------------ */

/** Map one core result's `code` to its HTTP status. */
export function statusFor(result) {
  if (result && result.ok === true) return 200
  switch (result && result.code) {
    case 'request/missing-session':
    case 'request/missing-workspace':
    case 'request/json':
    case 'request/method':
      return 400
    case 'session/not-found':
    case 'session/log-not-found':
    case 'workspace/not-found':
      return 404
    case 'session/active':
    case 'session/activity-unknown':
    case 'session/writer-unavailable':
    case 'session/same-workspace':
    case 'session/target-exists':
    case 'workspace/missing-dir':
    case 'session/worktree':
    case 'session/submodule':
    case 'session/move-in-progress':
    case 'runtime/incompatible':
    case 'session/no-cwd':
      return 409
    case 'request/body-too-large':
      return 413
    case 'session-move/unavailable':
      return 503
    default:
      return 500
  }
}

/* ------------------------------------------------------------------ */
/* Registry helpers (same shapes the official registry exposes)        */
/* ------------------------------------------------------------------ */

/** The registry's internal header/path indexes, or undefined when they changed shape. */
function registryIndexes(registry) {
  const headers = registry ? registry.headers : undefined
  const paths = registry ? registry.sessionPaths : undefined
  if (!(headers instanceof Map) || !(paths instanceof Map)) return undefined
  return {
    headers,
    paths,
    missing: registry.missingSessionPaths instanceof Set ? registry.missingSessionPaths : undefined,
    invalid: registry.invalidSessionPaths instanceof Map ? registry.invalidSessionPaths : undefined,
  }
}

/** Every workspace record that durably accounts this session (raw, unfiltered). */
function rawAccounts(registry, sessionId) {
  const ids = []
  try {
    const table = registry.table
    if (table !== undefined && table !== null && typeof table.entries === 'function') {
      for (const [workspaceId, record] of table.entries()) {
        if (record && Array.isArray(record.sessionIds) && record.sessionIds.includes(sessionId)) ids.push(workspaceId)
      }
      return ids
    }
  } catch (error) {
    // fall through to the public projection
  }
  try {
    for (const workspace of registry.list() || []) {
      if (workspace && Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId)) ids.push(workspace.id)
    }
  } catch (error) {
    // unreadable registry: report no accounts
  }
  return ids
}

/** Restore one header-index entry exactly as it was before the move. */
function restoreIndexEntry(indexes, sessionId, previous) {
  if (!indexes || !previous) return
  if (previous.header === undefined) indexes.headers.delete(sessionId)
  else indexes.headers.set(sessionId, previous.header)
  if (previous.path === undefined) indexes.paths.delete(sessionId)
  else indexes.paths.set(sessionId, previous.path)
  if (previous.missing === true) indexes.missing?.add(sessionId)
  if (previous.invalid !== undefined) indexes.invalid?.set(sessionId, previous.invalid)
  else indexes.invalid?.delete(sessionId)
}

/**
 * The persistence write handle of a live session. The JSONL backend keeps one
 * writer per id in its tracker; relocating the log under a live session is only
 * safe when that handle's header can be repointed at the same time, because
 * every append derives its path from the header.
 */
function findWriteHandle(persistence, sessionId) {
  try {
    const writers = persistence && persistence.tracker ? persistence.tracker.writers : undefined
    if (writers === undefined || writers === null || typeof writers.get !== 'function') return undefined
    const handle = writers.get(sessionId)
    if (handle === undefined || handle === null) return undefined
    return handle.access === 'write' ? handle : undefined
  } catch (error) {
    return undefined
  }
}

/** Undo the in-memory repointing of a live session after a failed move. */
function restoreLiveHeaders(patch) {
  if (!patch) return
  try {
    if (patch.session && patch.previousSessionHeader !== undefined) patch.session.header = patch.previousSessionHeader
  } catch (error) {
    // best effort
  }
  try {
    if (patch.writer && patch.previousWriterHeader !== undefined) patch.writer.header = patch.previousWriterHeader
  } catch (error) {
    // best effort
  }
}

function headerWithCwd(header, cwd) {
  return { ...header, cwd }
}

/* ------------------------------------------------------------------ */
/* Locating a session directory                                        */
/* ------------------------------------------------------------------ */

/** The path the backend derives for a session's directory from its header. */
function expectedSessionDir(root, header) {
  return join(root, projectKey(header.cwd), encodeSegment(header.id))
}

/** Find one session's directory, preferring the header-derived location. */
async function locateSessionDir(io, root, header) {
  const expected = expectedSessionDir(root, header)
  if (await isDir(io, expected)) return { dir: expected }
  let entries = []
  try {
    entries = await io.readdir(root)
  } catch (error) {
    return { error: `会话根目录不可读：${root}` }
  }
  const matches = []
  const encoded = encodeSegment(header.id)
  for (const entry of entries || []) {
    const name = typeof entry === 'string' ? entry : (entry && entry.name)
    if (typeof name !== 'string' || name.length === 0) continue
    if (name.startsWith('.') || name.startsWith('_')) continue
    const candidate = join(root, name, encoded)
    if (await isDir(io, candidate)) matches.push(candidate)
  }
  if (matches.length === 1) return { dir: matches[0] }
  if (matches.length > 1) {
    return { error: `会话 '${header.id}' 存在多个存储目录：${matches.join(', ')}` }
  }
  return { error: `找不到会话 '${header.id}' 的存储目录（预期 ${expected}）` }
}

/* ------------------------------------------------------------------ */
/* workingDirectory alignment (B5 + Q5)                                */
/* ------------------------------------------------------------------ */

/**
 * Decide which live object to hand to `workingDirectory`.
 *
 * DSH 0.2.2's WorkingDirectoryService reads `get(session)`, but `set(agent, path)`
 * dereferences `agent.session` and `agent.ctx.fiber`. A successful `get` probe
 * therefore proves the service is readable, not that its `set` accepts the
 * session object. We probe `get` with the Session (preferred) and fall back to
 * the Agent for other service shapes, then always use the live Agent for `set`
 * when one exists; only a session-only live state falls back to the Session.
 */
async function probeWorkingDirectory(workingDirectory, liveSession, liveAgent) {
  if (!workingDirectory || typeof workingDirectory.set !== 'function') {
    return { ok: false, message: 'workingDirectory.set 不可用' }
  }
  const getSession = liveSession || (liveAgent && liveAgent.session)
  let getKind = null
  if (typeof workingDirectory.get === 'function') {
    if (getSession) {
      try {
        const value = await workingDirectory.get(getSession)
        if (typeof value === 'string' && value.length > 0) getKind = 'session'
      } catch (error) {
        // try the next shape
      }
    }
    if (!getKind && liveAgent) {
      try {
        const value = await workingDirectory.get(liveAgent)
        if (typeof value === 'string' && value.length > 0) getKind = 'agent'
      } catch (error) {
        // neither shape answered
      }
    }
    if (!getKind) return { ok: false, message: '无法识别 workingDirectory.get 的参数形态（session/agent 探测均失败）' }
  }
  const obj = liveAgent || liveSession
  if (!obj) return { ok: false, message: '没有可同步工作目录的 live 对象' }
  const kind = liveAgent ? 'agent' : 'session'
  return { ok: true, obj, kind, ...(getKind ? { getKind } : {}) }
}

/**
 * Cold-session alignment: append a `working-directory/change` projection event
 * when the conversation's effective working directory (the rewritten header
 * cwd, then each recorded change) still points somewhere else. Mirrors the
 * reference implementation's early returns, but the next `seq` is validated:
 * contiguous `0..n-1` -> `n`, gaps -> `max(seq) + 1`.
 */
async function alignWorkingDirectory(persistence, sessionId, sizeBytes, nextCwd, formatStatus) {
  if (formatStatus !== undefined && formatStatus !== null && formatStatus !== 'current') {
    return { appended: false, reason: `会话日志不是当前格式（formatStatus=${String(formatStatus)}），跳过 working-directory/change 追加` }
  }
  if (typeof sizeBytes === 'number' && sizeBytes > PROJECTION_SCAN_LIMIT_BYTES) {
    return { appended: false, reason: '会话日志超过 32MB，跳过 working-directory/change 追加' }
  }
  if (!persistence || typeof persistence.open !== 'function') {
    return { appended: false, reason: 'sessionPersistence 不可用，跳过 working-directory/change 追加' }
  }
  let events = []
  const reader = await persistence.open(sessionId, 'read')
  try {
    const result = await reader.read()
    events = Array.isArray(result && result.events) ? result.events : []
  } finally {
    try {
      if (reader && typeof reader.close === 'function') await reader.close()
    } catch (error) {
      // releasing a read handle is best effort
    }
  }
  let effective = nextCwd
  for (const event of events) {
    if (event && event.type === 'working-directory/change' && event.data && typeof event.data.cwd === 'string') {
      effective = event.data.cwd
    }
  }
  if (events.length === 0 || effective === nextCwd) return { appended: false }
  let nextSeq
  const contiguous = events.every((event, index) => event && event.seq === index)
  if (contiguous) {
    nextSeq = events.length
  } else {
    let maxSeq = -1
    for (const event of events) {
      const seq = Number(event && event.seq)
      if (Number.isFinite(seq) && seq > maxSeq) maxSeq = seq
    }
    nextSeq = maxSeq + 1
  }
  if (!Number.isSafeInteger(nextSeq) || nextSeq < 0) {
    return { appended: false, reason: '无法计算下一个事件 seq，跳过 working-directory/change 追加' }
  }
  const writer = await persistence.open(sessionId, 'write')
  try {
    await writer.append([
      {
        type: 'working-directory/change',
        seq: nextSeq,
        time: Date.now(),
        data: { cwd: nextCwd },
      },
    ])
    await writer.flush()
  } finally {
    try {
      if (writer && typeof writer.close === 'function') await writer.close()
    } catch (error) {
      // releasing a write handle is best effort
    }
  }
  return { appended: true, seq: nextSeq }
}

/* ------------------------------------------------------------------ */
/* The core                                                            */
/* ------------------------------------------------------------------ */

/**
 * Build the session-move core for one Host context.
 *
 * @param {object} ctx - Host context (service lookup through `ctx.get(name)` /
 *   plain properties, `ctx.waterfall` for activity, `ctx.logger` for warnings).
 * @param {object} [options] - `{ io, dshHome, gitDeps }` test overrides.
 * @returns `{ preflightMove, moveSession, listWorkspaces, diagnostics, recoverStagedMoves, paths }`
 */
export function createSessionMoveCore(ctx, options = {}) {
  const io = { ...defaultIo(), ...(options.io || {}) }
  const home = typeof options.dshHome === 'string' && options.dshHome.length > 0 ? options.dshHome : dshHome()
  const root = join(home, 'sessions')
  const staging = join(home, STAGING_DIRNAME)
  const gitDeps = options.gitDeps

  const inFlight = new Set()
  let chain = Promise.resolve()

  const enqueue = (task) => {
    const run = chain.then(() => task())
    chain = run.then(() => undefined, () => undefined)
    return run
  }

  const warn = (message) => {
    try {
      if (ctx && ctx.logger && typeof ctx.logger.warn === 'function') ctx.logger.warn(`[dsh-session-move] session-move: ${message}`)
    } catch (error) {
      // logging never breaks a request
    }
  }

  const checkServices = () => {
    const missing = []
    const registry = getService(ctx, 'workspaceRegistry')
    if (!registry || typeof registry.get !== 'function' || typeof registry.list !== 'function') missing.push('workspaceRegistry')
    const persistence = getService(ctx, 'sessionPersistence')
    if (!persistence || typeof persistence.stat !== 'function' || typeof persistence.open !== 'function') missing.push('sessionPersistence')
    const sessions = getService(ctx, 'sessions')
    if (!sessions || typeof sessions.get !== 'function') missing.push('sessions')
    const agents = getService(ctx, 'agents')
    if (!agents || typeof agents.get !== 'function') missing.push('agents')
    if (!ctx || typeof ctx.waterfall !== 'function') missing.push('waterfall')
    return { missing, registry, persistence, sessions, agents }
  }

  const safeServiceGet = (service, id) => {
    try {
      if (!service || typeof service.get !== 'function') return undefined
      return service.get(id)
    } catch (error) {
      return undefined
    }
  }

  /* ---------------- preflight (read-only, zero writes) ---------------- */

  async function preflightMove(input) {
    const safeInput = input || {}
    const sessionId = typeof safeInput.sessionId === 'string' ? safeInput.sessionId.trim() : ''
    const workspaceId = typeof safeInput.workspaceId === 'string' ? safeInput.workspaceId.trim() : ''
    if (sessionId.length === 0) return { status: 'fail', result: fail('request/missing-session', '缺少 sessionId') }
    if (workspaceId.length === 0) return { status: 'fail', result: fail('request/missing-workspace', '缺少 workspaceId') }

    // Step 0 (B9): every required service must exist before any service method
    // or fs write is touched. Missing `sessions` / `agents` cannot tell live
    // from cold, so it is fail-closed as well.
    const services = checkServices()
    if (services.missing.length > 0) return { status: 'fail', result: unavailable(services.missing) }
    const { registry, persistence, sessions, agents } = services

    // Step 2: the stored session snapshot.
    const snapshot = await persistence.stat(sessionId)
    if (!snapshot || !snapshot.header) return { status: 'fail', result: fail('session/not-found', `找不到会话 '${sessionId}'`) }
    const header = snapshot.header
    if (typeof header.id !== 'string' || header.id.length === 0) {
      return { status: 'fail', result: fail('session/not-found', `会话 '${sessionId}' 的日志头缺少 id`) }
    }
    if (typeof header.cwd !== 'string' || header.cwd.length === 0) {
      return { status: 'fail', result: fail('session/no-cwd', `会话 '${sessionId}' 没有记录工作目录，无法归属到项目`) }
    }

    // Step 3: target workspace + the full set of source workspaces.
    let target
    try {
      target = registry.get(workspaceId)
    } catch (error) {
      target = undefined
    }
    if (!target || typeof target !== 'object') {
      return { status: 'fail', result: fail('workspace/not-found', `找不到目标项目 '${workspaceId}'`) }
    }
    const accounts = rawAccounts(registry, header.id)
    const canonicalCwd = await canonicalPath(header.cwd, io)
    let listed = []
    try {
      listed = registry.list() || []
    } catch (error) {
      listed = []
    }
    const pathOwners = []
    for (const workspace of listed) {
      if (!workspace || typeof workspace.path !== 'string' || workspace.path.length === 0) continue
      try {
        if ((await canonicalPath(workspace.path, io)) === canonicalCwd) pathOwners.push(workspace.id)
      } catch (error) {
        // unreadable workspace path: not a candidate owner
      }
    }
    const allSourceIds = [...new Set([...accounts, ...pathOwners])]

    // Idempotent no-op: already belongs to the target (checked BEFORE any
    // write and before excluding the target from the detach list).
    // N1: only the canonical path match counts. A stale `sessionIds` ledger
    // entry on the target workspace (ghost accounting) must NOT turn a real
    // move into a no-op: the move proceeds and the detach step cleans up the
    // old ledger.
    if (safeInput.skipSameWorkspace !== true) {
      let same = pathOwners.includes(target.id)
      if (!same && typeof target.path === 'string' && target.path.length > 0) {
        try {
          same = await samePath(header.cwd, target.path, io)
        } catch (error) {
          same = false
        }
      }
      if (same) {
        return {
          status: 'same',
          result: {
            ok: true,
            moved: false,
            code: 'session/same-workspace',
            message: '对话已在该项目下',
            sessionId: header.id,
            toWorkspaceId: target.id,
          },
        }
      }
    }

    const sourceWorkspaceIds = allSourceIds.filter((id) => id !== target.id)
    const matchedOwners = pathOwners.filter((id) => id !== target.id)
    const fromWorkspaceId = matchedOwners.length > 0
      ? matchedOwners[0]
      : (sourceWorkspaceIds.length > 0 ? sourceWorkspaceIds[0] : null)

    // Step 4: read-only preflight. Nothing below writes a single byte.
    const incompat = []
    const indexes = registryIndexes(registry)
    if (!indexes) incompat.push('workspaceRegistry.headers/sessionPaths')
    if (typeof target.attachSession !== 'function') incompat.push('workspace.attachSession')
    if (typeof target.detachSession !== 'function') incompat.push('workspace.detachSession')
    if (typeof target.path !== 'string' || target.path.length === 0) incompat.push('workspace.path')

    let targetStatus = 'missing'
    if (typeof target.status === 'function') {
      try {
        targetStatus = await target.status()
      } catch (error) {
        targetStatus = 'error'
      }
    } else if (typeof target.path === 'string' && target.path.length > 0) {
      targetStatus = (await isDir(io, target.path)) ? 'ok' : 'missing'
    }
    if (targetStatus !== 'ok') {
      return { status: 'fail', result: fail('workspace/missing-dir', `目标项目目录已不存在：${String(target.path || '')}`) }
    }

    let activity
    try {
      activity = await ctx.waterfall.call(ctx, 'workspace/session-activity', { sessionId: header.id }, () => Promise.resolve([]))
    } catch (error) {
      return {
        status: 'fail',
        result: fail('session/activity-unknown', `无法确认对话是否空闲：${String((error && error.message) || error)}`),
      }
    }
    if (Array.isArray(activity) && activity.length > 0) {
      const kinds = activity.map((entry) => entry && entry.kind).filter((kind) => typeof kind === 'string')
      return {
        status: 'fail',
        result: fail(
          'session/active',
          `对话正在运行或等待审批/回答${kinds.length > 0 ? `（${kinds.join(', ')}）` : ''}，请等本轮结束后再移动`,
          { activity: kinds },
        ),
      }
    }

    const liveSession = safeServiceGet(sessions, header.id)
    const liveAgent = safeServiceGet(agents, header.id)
    const live = liveSession !== undefined || liveAgent !== undefined
    let liveWriter
    if (live) {
      if (sessions && typeof sessions.flush !== 'function') incompat.push('sessions.flush')
      liveWriter = findWriteHandle(persistence, header.id)
      if (!liveWriter) {
        return { status: 'fail', result: fail('session/writer-unavailable', '对话日志句柄不可用，暂时无法安全移动') }
      }
      const workingDirectory = getService(ctx, 'workingDirectory')
      if (!workingDirectory || typeof workingDirectory.set !== 'function') incompat.push('workingDirectory.set')
    }
    if (incompat.length > 0) {
      return {
        status: 'fail',
        result: fail('runtime/incompatible', `当前 DSH 环境缺少必要能力：${incompat.join(', ')}`, { missing: [...incompat] }),
      }
    }

    const sourceGit = checkGitBoundary(header.cwd, gitDeps)
    if (sourceGit.kind === 'worktree') {
      return { status: 'fail', result: fail('session/worktree', '该对话位于 Git worktree 目录，不支持跨项目移动', { git: sourceGit }) }
    }
    if (sourceGit.kind === 'submodule') {
      return { status: 'fail', result: fail('session/submodule', '该对话位于 Git 子模块目录，不支持跨项目移动', { git: sourceGit }) }
    }
    const targetGit = checkGitBoundary(target.path, gitDeps)
    if (targetGit.kind === 'worktree') {
      return { status: 'fail', result: fail('session/worktree', '目标项目位于 Git worktree 目录，不支持移入', { git: targetGit }) }
    }
    if (targetGit.kind === 'submodule') {
      return { status: 'fail', result: fail('session/submodule', '目标项目位于 Git 子模块目录，不支持移入', { git: targetGit }) }
    }

    const located = await locateSessionDir(io, root, header)
    if (located.error !== undefined) return { status: 'fail', result: fail('session/log-not-found', located.error) }
    const sourceDir = located.dir
    const finalDir = join(root, projectKey(target.path), encodeSegment(header.id))
    try {
      if (await samePath(sourceDir, finalDir, io)) {
        return {
          status: 'same',
          result: {
            ok: true,
            moved: false,
            code: 'session/same-workspace',
            message: '对话已在该项目下',
            sessionId: header.id,
            toWorkspaceId: target.id,
          },
        }
      }
    } catch (error) {
      // fall through to the existence check
    }
    if (await isDir(io, finalDir)) {
      return { status: 'fail', result: fail('session/target-exists', '目标位置已存在同名会话目录，未做任何改动') }
    }

    return {
      status: 'ready',
      plan: {
        sessionId: header.id,
        header,
        snapshot,
        target,
        sourceWorkspaceIds,
        fromWorkspaceId,
        sourceDir,
        finalDir,
        live,
        liveSession,
        liveAgent,
        liveWriter,
        indexes,
        sizeBytes: snapshot.sizeBytes,
        formatStatus: snapshot.formatStatus,
      },
    }
  }

  function dryRunResponse(pre) {
    if (pre.status !== 'ready') return pre.result
    const plan = pre.plan
    return {
      ok: true,
      moved: false,
      dryRun: true,
      sessionId: plan.sessionId,
      live: plan.live,
      writerFound: plan.liveWriter !== undefined,
      fromWorkspaceIds: [...plan.sourceWorkspaceIds],
      fromWorkspaceId: plan.fromWorkspaceId,
      fromPath: plan.header.cwd,
      toWorkspaceId: plan.target.id,
      toPath: plan.target.path,
      sourceDir: plan.sourceDir,
      finalDir: plan.finalDir,
    }
  }

  /* ---------------- the move (serialized, rolled back) ---------------- */

  async function executeMove(plan) {
    const { header, target, sourceWorkspaceIds, sourceDir, finalDir, live, liveSession, liveAgent, liveWriter, indexes } = plan
    const services = checkServices()
    const sessions = services.sessions
    const persistence = services.persistence
    const sid = header.id

    // 5a: staging directory. Nothing has been mutated yet, so a failure here
    // returns without any rollback.
    try {
      await io.mkdir(staging, { recursive: true })
    } catch (error) {
      return fail('move/file-failed', `无法创建暂存目录：${String((error && error.message) || error)}`, { rolledBack: false })
    }
    const staged = join(staging, `${encodeSegment(sid)}-${Date.now()}`)

    // 5b: live flush, then repoint the live session header + writer header.
    let livePatch = null
    if (live && liveSession !== undefined && liveSession !== null) {
      try {
        await sessions.flush(liveSession)
      } catch (error) {
        return fail('session/flush-failed', `移动前刷新会话失败：${String((error && error.message) || error)}`, { rolledBack: false })
      }
    }
    if (live) {
      livePatch = {
        session: liveSession,
        writer: liveWriter,
        previousSessionHeader: liveSession ? liveSession.header : undefined,
        previousWriterHeader: liveWriter ? liveWriter.header : undefined,
      }
      const nextHeader = headerWithCwd(header, target.path)
      try {
        if (liveSession) liveSession.header = nextHeader
        if (liveWriter) liveWriter.header = nextHeader
      } catch (error) {
        restoreLiveHeaders(livePatch)
        return fail('move/live-patch-failed', `无法更新打开会话的内存头：${String((error && error.message) || error)}`, { rolledBack: true })
      }
    }

    // 5c: everything below is inside one rollback-protected try/catch.
    let renamedToStaged = false
    let finalCreated = false
    let previousIndex
    let indexApplied = false
    let attachedTarget = false
    const detachedSources = []
    let workingDirObj = null
    let workingDirSet = false
    let stage = 'file'
    const warnings = []

    const registryGet = (id) => {
      try {
        return services.registry.get(id)
      } catch (error) {
        return undefined
      }
    }

    try {
      // ---- file relocation: stage, rewrite the header frame, publish.
      await io.rename(sourceDir, staged)
      renamedToStaged = true
      const logFile = await findCurrentLogFile(staged, io)
      if (logFile === undefined) {
        const error = new Error('会话目录中没有当前格式的日志文件')
        error.moveCode = 'session/log-not-found'
        throw error
      }
      await rewriteHeaderCwd(logFile.path, logFile.compressed, target.path, io)
      await io.mkdir(dirname(finalDir), { recursive: true })
      await io.rename(staged, finalDir)
      renamedToStaged = false
      finalCreated = true

      // ---- workspace accounting: repoint the header index, attach, detach.
      stage = 'registry'
      previousIndex = {
        path: indexes.paths.get(sid),
        header: indexes.headers.get(sid),
        missing: indexes.missing ? indexes.missing.has(sid) === true : false,
        invalid: indexes.invalid ? indexes.invalid.get(sid) : undefined,
      }
      indexApplied = true
      indexes.headers.set(sid, headerWithCwd(header, target.path))
      indexes.paths.set(sid, target.path)
      if (indexes.missing) indexes.missing.delete(sid)
      if (indexes.invalid) indexes.invalid.delete(sid)

      await target.attachSession(sid)
      attachedTarget = true
      for (const workspaceId of sourceWorkspaceIds) {
        const workspace = registryGet(workspaceId)
        if (!workspace || workspace === target || typeof workspace.detachSession !== 'function') continue
        await workspace.detachSession(sid)
        detachedSources.push(workspaceId)
      }

      // ---- working-directory alignment.
      stage = 'working-directory'
      if (live) {
        const workingDirectory = getService(ctx, 'workingDirectory')
        const probed = await probeWorkingDirectory(workingDirectory, liveSession, liveAgent)
        if (!probed.ok) {
          const error = new Error(probed.message)
          error.moveCode = 'runtime/incompatible'
          throw error
        }
        try {
          await workingDirectory.set(probed.obj, target.path)
        } catch (error) {
          const wrapped = new Error(`无法同步会话工作目录：${String((error && error.message) || error)}`)
          wrapped.moveCode = 'runtime/incompatible'
          throw wrapped
        }
        workingDirObj = probed.obj
        workingDirSet = true
      } else {
        try {
          const aligned = await alignWorkingDirectory(persistence, sid, plan.sizeBytes, target.path, plan.formatStatus)
          if (aligned && aligned.reason) warnings.push(aligned.reason)
        } catch (error) {
          warnings.push(`会话已移动，但 working-directory/change 追加失败：${String((error && error.message) || error)}`)
        }
      }
    } catch (error) {
      // ---- unified rollback (N-a order).
      // N4: `attachSession` may have written the target's ledger and only then
      // thrown; check the ledger itself so the target is detached even when the
      // `attachedTarget` flag never flipped.
      const targetHasLedger = Array.isArray(target.sessionIds) && target.sessionIds.includes(sid)
      if (attachedTarget || targetHasLedger) {
        try {
          await target.detachSession(sid)
        } catch (rollbackError) {
          warnings.push(`回滚 detach 目标项目失败：${String((rollbackError && rollbackError.message) || rollbackError)}`)
        }
      }
      if (livePatch) restoreLiveHeaders(livePatch)
      if (indexApplied && previousIndex) {
        try {
          restoreIndexEntry(indexes, sid, previousIndex)
        } catch (rollbackError) {
          warnings.push(`回滚索引失败：${String((rollbackError && rollbackError.message) || rollbackError)}`)
        }
      }
      try {
        if (finalCreated) {
          if (await isDir(io, finalDir)) {
            const current = await findCurrentLogFile(finalDir, io)
            if (current) await rewriteHeaderCwd(current.path, current.compressed, header.cwd, io)
            await io.mkdir(dirname(sourceDir), { recursive: true })
            await io.rename(finalDir, sourceDir)
          }
        } else if (renamedToStaged) {
          if (await isDir(io, staged)) {
            const current = await findCurrentLogFile(staged, io)
            if (current) await rewriteHeaderCwd(current.path, current.compressed, header.cwd, io)
            await io.mkdir(dirname(sourceDir), { recursive: true })
            await io.rename(staged, sourceDir)
          }
        }
      } catch (rollbackError) {
        warnings.push(`回滚会话目录失败：${String((rollbackError && rollbackError.message) || rollbackError)}`)
        warn(`rollback directory failed: ${String((rollbackError && rollbackError.message) || rollbackError)}`)
      }
      const rollbackSources = [...new Set([...detachedSources, ...sourceWorkspaceIds])]
      for (const workspaceId of rollbackSources) {
        try {
          const workspace = registryGet(workspaceId)
          if (!workspace) continue
          const wasDetached = detachedSources.includes(workspaceId)
          const stillAttached = !wasDetached && Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sid)
          if (stillAttached) continue
          if (typeof workspace.attachSession === 'function') {
            await workspace.attachSession(sid)
          }
        } catch (rollbackError) {
          warnings.push(`回滚恢复源项目归属失败：${String((rollbackError && rollbackError.message) || rollbackError)}`)
          try {
            const workspace = registryGet(workspaceId)
            if (workspace && Array.isArray(workspace.sessionIds) && !workspace.sessionIds.includes(sid)) workspace.sessionIds.push(sid)
            else if (workspace && typeof workspace.mutate === 'function') {
              await workspace.mutate((record) => {
                if (record && Array.isArray(record.sessionIds) && !record.sessionIds.includes(sid)) record.sessionIds.push(sid)
              })
            }
          } catch (fallbackError) {
            warn(`source re-attach fallback failed: ${String((fallbackError && fallbackError.message) || fallbackError)}`)
          }
        }
      }
      if (workingDirSet && workingDirObj) {
        try {
          const workingDirectory = getService(ctx, 'workingDirectory')
          await workingDirectory.set(workingDirObj, header.cwd)
        } catch (rollbackError) {
          warnings.push(`回滚工作目录失败：${String((rollbackError && rollbackError.message) || rollbackError)}`)
        }
      }
      const code = (error && error.moveCode) || (stage === 'registry' ? 'move/workspace-failed' : 'move/file-failed')
      const message = String((error && error.message) || error)
      warn(`move failed and rolled back: ${message}`)
      // N3: `rolledBack` is honest: if any rollback step failed (warnings
      // collected), the rollback is only partial and the warning says what
      // could not be undone.
      return {
        ok: false,
        code,
        message,
        rolledBack: warnings.length === 0,
        ...(warnings.length > 0 ? { warning: warnings.join('；') } : {}),
      }
    }

    // ---- success path: best-effort post-flush, surface any warnings.
    let warning
    if (live && liveSession) {
      try {
        await sessions.flush(liveSession)
      } catch (error) {
        warning = `会话已移动，但缓冲事件刷新失败：${String((error && error.message) || error)}`
      }
    }
    if (warnings.length > 0) {
      const joined = warnings.join('；')
      warning = warning ? `${warning}；${joined}` : joined
    }
    if (warning) warn(warning)

    const toWorkspaceTitle = typeof target.title === 'string' && target.title.trim().length > 0 ? target.title : target.id
    return {
      ok: true,
      moved: true,
      sessionId: sid,
      fromWorkspaceId: plan.fromWorkspaceId === undefined ? null : plan.fromWorkspaceId,
      toWorkspaceId: target.id,
      toWorkspaceTitle,
      fromPath: header.cwd,
      toPath: target.path,
      ...(warning ? { warning } : {}),
    }
  }

  async function runMove(sessionId, workspaceId) {
    const pre = await preflightMove({ sessionId, workspaceId })
    if (pre.status === 'same' || pre.status === 'fail') return pre.result
    return executeMove(pre.plan)
  }

  /**
   * Move one conversation. Failures carry `ok: false` and a stable `code`;
   * `moved: false` with `ok: true` means the conversation already belongs to
   * the target workspace.
   */
  async function moveSession(request) {
    const input = request || {}
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
    if (sessionId.length === 0) return fail('request/missing-session', '缺少 sessionId')
    const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : ''
    if (workspaceId.length === 0) return fail('request/missing-workspace', '缺少 workspaceId')

    // Step 0 runs before anything else, including dryRun.
    const services = checkServices()
    if (services.missing.length > 0) return unavailable(services.missing)

    if (input.dryRun === true) {
      return dryRunResponse(await preflightMove({ sessionId, workspaceId }))
    }
    if (inFlight.has(sessionId)) return fail('session/move-in-progress', '该对话正在移动中，请稍候')
    inFlight.add(sessionId)
    try {
      return await enqueue(() => runMove(sessionId, workspaceId))
    } finally {
      inFlight.delete(sessionId)
    }
  }

  /* ---------------- GET /workspaces (Q4 + B6) ---------------- */

  async function listWorkspaces(input) {
    const sessionId = input && typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
    const registry = getService(ctx, 'workspaceRegistry')
    if (!registry || typeof registry.list !== 'function' || typeof registry.get !== 'function') {
      return unavailable(['workspaceRegistry'])
    }
    let records
    try {
      records = registry.list()
    } catch (error) {
      return fail('session-move/unavailable', `读取项目列表失败：${String((error && error.message) || error)}`, { missing: ['workspaceRegistry'] })
    }
    records = Array.isArray(records) ? records : []

    let sessionCwd = null
    let haveCwd = false
    if (sessionId.length > 0) {
      const persistence = getService(ctx, 'sessionPersistence')
      if (persistence && typeof persistence.stat === 'function') {
        try {
          const snapshot = await persistence.stat(sessionId)
          const cwd = snapshot && snapshot.header && snapshot.header.cwd
          if (typeof cwd === 'string' && cwd.length > 0) {
            sessionCwd = await canonicalPath(cwd, io)
            haveCwd = true
          }
        } catch (error) {
          haveCwd = false
        }
      }
    }

    const items = []
    for (const record of records) {
      if (!record || typeof record !== 'object') continue
      const workspaceId = record.id
      const workspacePath = typeof record.path === 'string' ? record.path : ''
      const title = typeof record.title === 'string' && record.title.trim().length > 0
        ? record.title
        : (workspacePath ? basename(workspacePath) : String(workspaceId))
      let isCurrent = false
      if (sessionId.length > 0) {
        if (haveCwd) {
          if (workspacePath.length > 0) {
            try {
              isCurrent = (await canonicalPath(workspacePath, io)) === sessionCwd
            } catch (error) {
              isCurrent = false
            }
          }
        } else if (Array.isArray(record.sessionIds)) {
          isCurrent = record.sessionIds.includes(sessionId)
        }
      }
      let disabled = false
      let disabledReason = null
      if (isCurrent) {
        disabled = true
        disabledReason = 'current'
      } else {
        let statusOk = false
        if (typeof record.status === 'function') {
          try {
            statusOk = (await record.status()) === 'ok'
          } catch (error) {
            statusOk = false
          }
        } else if (workspacePath.length > 0) {
          statusOk = await isDir(io, workspacePath)
        }
        if (!statusOk) {
          disabled = true
          disabledReason = 'missing-dir'
        } else if (workspacePath.length > 0) {
          const git = checkGitBoundary(workspacePath, gitDeps)
          if (git.kind === 'worktree') {
            disabled = true
            disabledReason = 'worktree'
          } else if (git.kind === 'submodule') {
            disabled = true
            disabledReason = 'submodule'
          }
        }
      }
      items.push({ workspaceId, title, path: workspacePath, isCurrent, disabled, disabledReason })
    }
    return { ok: true, items }
  }

  /* ---------------- GET /diagnostics (N-d) ---------------- */

  async function diagnostics(input) {
    const safeInput = input || {}
    const sessionId = typeof safeInput.sessionId === 'string' ? safeInput.sessionId.trim() : ''
    const targetWorkspaceId = typeof safeInput.targetWorkspaceId === 'string' ? safeInput.targetWorkspaceId.trim() : ''
    const registry = getService(ctx, 'workspaceRegistry')
    const persistence = getService(ctx, 'sessionPersistence')
    const sessions = getService(ctx, 'sessions')
    const agents = getService(ctx, 'agents')
    const workingDirectory = getService(ctx, 'workingDirectory')
    const capabilities = {
      workspaceRegistry: !!(registry && typeof registry.get === 'function' && typeof registry.list === 'function'),
      sessionPersistence: !!(persistence && typeof persistence.stat === 'function' && typeof persistence.open === 'function'),
      sessions: !!(sessions && typeof sessions.get === 'function'),
      agents: !!(agents && typeof agents.get === 'function'),
      workingDirectory: !!(workingDirectory && typeof workingDirectory.set === 'function'),
      waterfall: typeof (ctx && ctx.waterfall) === 'function',
    }
    const registryShape = {
      hasGet: !!(registry && typeof registry.get === 'function'),
      hasList: !!(registry && typeof registry.list === 'function'),
      hasTable: !!(registry && registry.table && typeof registry.table.entries === 'function'),
      headersIsMap: !!(registry && registry.headers instanceof Map),
      sessionPathsIsMap: !!(registry && registry.sessionPaths instanceof Map),
      missingIsSet: !!(registry && registry.missingSessionPaths instanceof Set),
      invalidIsMap: !!(registry && registry.invalidSessionPaths instanceof Map),
    }
    let sessionsRootReadable = false
    try {
      await io.readdir(root)
      sessionsRootReadable = true
    } catch (error) {
      sessionsRootReadable = false
    }
    const result = { ok: true, capabilities, registryShape, sessionsRootReadable }
    if (sessionId.length === 0) return result

    let targetId = targetWorkspaceId
    if (targetId.length === 0 && registry && typeof registry.list === 'function') {
      try {
        let currentCwd = null
        if (persistence && typeof persistence.stat === 'function') {
          try {
            const snapshot = await persistence.stat(sessionId)
            const cwd = snapshot && snapshot.header && typeof snapshot.header.cwd === 'string' ? snapshot.header.cwd : null
            if (cwd) currentCwd = await canonicalPath(cwd, io)
          } catch (error) {
            currentCwd = null
          }
        }
        for (const workspace of registry.list() || []) {
          if (!workspace) continue
          if (currentCwd && typeof workspace.path === 'string' && workspace.path.length > 0) {
            let same = false
            try {
              same = (await canonicalPath(workspace.path, io)) === currentCwd
            } catch (error) {
              same = false
            }
            if (same) continue
          }
          targetId = workspace.id
          break
        }
      } catch (error) {
        targetId = ''
      }
    }
    if (targetId.length === 0) {
      result.preflight = fail('workspace/not-found', '没有可用的其它项目作为目标')
      return result
    }
    // N-d: call preflightMove directly (never the /move same-workspace early
    // return) so diagnostics really exercises the capability checks; read-only.
    const pre = await preflightMove({ sessionId, workspaceId: targetId, skipSameWorkspace: true })
    if (pre.status === 'ready') {
      const plan = pre.plan
      result.preflight = {
        ok: true,
        workspaceId: targetId,
        live: plan.live,
        fromWorkspaceId: plan.fromWorkspaceId,
        sourceDir: plan.sourceDir,
        finalDir: plan.finalDir,
      }
    } else if (pre.status === 'same') {
      result.preflight = { ...pre.result }
    } else {
      result.preflight = { ...pre.result }
    }
    return result
  }

  /* ---------------- staged-move recovery (N8) ---------------- */

  async function recoverStagedMoves() {
    let entries = []
    try {
      entries = await io.readdir(staging)
    } catch (error) {
      return { recovered: [], collisions: [] }
    }
    const recovered = []
    const collisions = []
    for (const entry of entries || []) {
      const name = typeof entry === 'string' ? entry : (entry && entry.name)
      if (typeof name !== 'string' || name.length === 0) continue
      const staged = join(staging, name)
      try {
        if (!(await isDir(io, staged))) continue
        const log = await findCurrentLogFile(staged, io)
        if (log === undefined) continue
        const buffer = await io.readFile(log.path)
        const { header } = inspectHeader(buffer, log.compressed)
        if (typeof header.cwd !== 'string' || header.cwd.length === 0) continue
        if (typeof header.id !== 'string' || header.id.length === 0) continue
        const destination = join(root, projectKey(header.cwd), encodeSegment(header.id))
        if (await isDir(io, destination)) {
          warn(`staged directory ${staged} collides with ${destination}; left in place`)
          collisions.push({ staged, destination })
          continue
        }
        await io.mkdir(dirname(destination), { recursive: true })
        await io.rename(staged, destination)
        recovered.push({ staged, destination })
        try {
          if (ctx && ctx.logger && typeof ctx.logger.info === 'function') {
            ctx.logger.info(`[dsh-session-move] session-move: completed an interrupted move of '${header.id}' to ${destination}`)
          }
        } catch (error) {
          // logging is best effort
        }
      } catch (error) {
        warn(`could not recover staged directory ${staged}: ${String((error && error.message) || error)}`)
      }
    }
    return { recovered, collisions }
  }

  return {
    preflightMove,
    moveSession,
    listWorkspaces,
    diagnostics,
    recoverStagedMoves,
    paths: { sessionsRoot: root, stagingRoot: staging },
  }
}

/* ------------------------------------------------------------------ */
/* HTTP layer                                                          */
/* ------------------------------------------------------------------ */

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  try {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  } catch (error) {
    // headers may already be sent; still try to end the response
  }
  try {
    res.end(body)
  } catch (error) {
    // connection gone
  }
}

function sendGuardFailure(res, guard) {
  const status = guard && Number.isInteger(guard.status) ? guard.status : 403
  const code = (guard && guard.error) || 'Forbidden'
  const message = (guard && guard.message) || '请求被拒绝'
  sendJson(res, status, { ok: false, code, message })
}

/**
 * Read a request body with a hard byte cap. The cap is checked on every chunk,
 * so an oversized upload is refused (413) without ever being buffered whole.
 */
function readBodyLimited(req, limit) {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    let total = 0
    const chunks = []
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (error) rejectPromise(error)
      else resolvePromise(value)
    }
    req.on('data', (chunk) => {
      if (settled) return
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      total += buffer ? buffer.length : 0
      if (total > limit) {
        const error = new Error('request body too large')
        error.code = 'request/body-too-large'
        finish(error)
        return
      }
      if (buffer) chunks.push(buffer)
    })
    req.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')))
    req.on('error', (error) => finish(error))
  })
}

async function handleWorkspacesRequest(core, checkRequest, req, res) {
  if (String((req && req.method) || 'GET').toUpperCase() !== 'GET') {
    sendJson(res, 405, fail('request/method', '仅支持 GET'))
    return
  }
  const guard = checkRequest(req, { post: false, headerName: SESSION_MOVE_HEADER })
  if (!guard || guard.ok !== true) {
    sendGuardFailure(res, guard)
    return
  }
  let sessionId = ''
  try {
    const url = new URL((req && req.url) || '/', 'http://localhost')
    sessionId = (url.searchParams.get('sessionId') || '').trim()
  } catch (error) {
    sessionId = ''
  }
  let result
  try {
    result = await core.listWorkspaces({ sessionId })
  } catch (error) {
    result = fail('move/file-failed', String((error && error.message) || error))
  }
  sendJson(res, statusFor(result), result)
}

async function handleMoveRequest(core, checkRequest, req, res) {
  if (String((req && req.method) || 'GET').toUpperCase() !== 'POST') {
    sendJson(res, 405, fail('request/method', '仅支持 POST'))
    return
  }
  const guard = checkRequest(req, { post: true, headerName: SESSION_MOVE_HEADER })
  if (!guard || guard.ok !== true) {
    sendGuardFailure(res, guard)
    return
  }
  let raw
  try {
    raw = await readBodyLimited(req, MAX_MOVE_BODY_BYTES)
  } catch (error) {
    if (error && error.code === 'request/body-too-large') {
      sendJson(res, 413, fail('request/body-too-large', '请求体超过 64KB 上限'))
      try {
        if (typeof req.destroy === 'function') req.destroy()
      } catch (destroyError) {
        // already gone
      }
      return
    }
    sendJson(res, 400, fail('request/json', '请求体读取失败'))
    return
  }
  let payload
  try {
    payload = JSON.parse(raw || '{}')
  } catch (error) {
    sendJson(res, 400, fail('request/json', '请求体不是有效的 JSON'))
    return
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    sendJson(res, 400, fail('request/json', '请求体不是有效的 JSON'))
    return
  }
  const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : ''
  const workspaceId = typeof payload.workspaceId === 'string' ? payload.workspaceId.trim() : ''
  if (sessionId.length === 0) {
    sendJson(res, 400, fail('request/missing-session', '缺少 sessionId'))
    return
  }
  if (workspaceId.length === 0) {
    sendJson(res, 400, fail('request/missing-workspace', '缺少 workspaceId'))
    return
  }
  let result
  try {
    result = await core.moveSession({ sessionId, workspaceId, dryRun: payload.dryRun === true })
  } catch (error) {
    result = fail('move/file-failed', String((error && error.message) || error))
  }
  sendJson(res, statusFor(result), result)
}

async function handleDiagnosticsRequest(core, checkRequest, req, res) {
  if (String((req && req.method) || 'GET').toUpperCase() !== 'GET') {
    sendJson(res, 405, fail('request/method', '仅支持 GET'))
    return
  }
  const guard = checkRequest(req, { post: false, headerName: SESSION_MOVE_HEADER })
  if (!guard || guard.ok !== true) {
    sendGuardFailure(res, guard)
    return
  }
  let sessionId = ''
  let targetWorkspaceId = ''
  try {
    const url = new URL((req && req.url) || '/', 'http://localhost')
    sessionId = (url.searchParams.get('sessionId') || '').trim()
    targetWorkspaceId = (url.searchParams.get('targetWorkspaceId') || '').trim()
  } catch (error) {
    sessionId = ''
    targetWorkspaceId = ''
  }
  let result
  try {
    result = await core.diagnostics({ sessionId, targetWorkspaceId })
  } catch (error) {
    result = fail('move/file-failed', String((error && error.message) || error))
  }
  sendJson(res, statusFor(result), result)
}

function wrapHandler(fn) {
  return (req, res) => {
    Promise.resolve()
      .then(() => fn(req, res))
      .catch((error) => {
        try {
          sendJson(res, 500, fail('move/file-failed', String((error && error.message) || error)))
        } catch (ignored) {}
      })
  }
}

/**
 * Register the three session-move routes on `ctx.webServer`.
 *
 * @param {object} ctx - Host context with `webServer.register`.
 * @param {object} options - `{ checkRequest, io, dshHome, gitDeps, autoRecover }`.
 *   `checkRequest(req, { post, headerName })` is required: index.js injects the
 *   request guard (see guard.js).
 * @returns {() => void} disposer for the registered routes.
 */
export function mountSessionMoveHost(ctx, options = {}) {
  const checkRequest = options.checkRequest
  if (typeof checkRequest !== 'function') throw new Error('mountSessionMoveHost requires a checkRequest function')
  const webServer = ctx && ctx.webServer
  if (!webServer || typeof webServer.register !== 'function') return () => {}

  const core = createSessionMoveCore(ctx, options)
  const disposers = []
  let disposed = false

  const register = (path, handler) => {
    const dispose = webServer.register({ kind: 'exact', path, handler: wrapHandler(handler) })
    if (typeof dispose === 'function') disposers.push(dispose)
  }

  try {
    register(SESSION_MOVE_WORKSPACES_PATH, (req, res) => handleWorkspacesRequest(core, checkRequest, req, res))
    register(SESSION_MOVE_MOVE_PATH, (req, res) => handleMoveRequest(core, checkRequest, req, res))
    register(SESSION_MOVE_DIAGNOSTICS_PATH, (req, res) => handleDiagnosticsRequest(core, checkRequest, req, res))
  } catch (error) {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch (ignored) {}
    }
    throw error
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    for (const fn of disposers.splice(0)) {
      try {
        fn()
      } catch (error) {
        // best effort
      }
    }
  }

  if (ctx && typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => dispose, 'dsh-session-move: session move routes')
    } catch (error) {
      // an effect failure must never make apply() throw
    }
  }

  // Finish any move interrupted by a process exit before serving requests.
  if (options.autoRecover !== false) {
    try {
      Promise.resolve()
        .then(() => core.recoverStagedMoves())
        .catch((error) => {
          try {
            if (ctx && ctx.logger && typeof ctx.logger.warn === 'function') {
              ctx.logger.warn(`[dsh-session-move] session-move staged recovery failed: ${String((error && error.message) || error)}`)
            }
          } catch (ignored) {}
        })
    } catch (error) {
      // never throw out of mount
    }
  }

  return dispose
}