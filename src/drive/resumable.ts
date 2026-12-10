/**
 * Resumable uploads to Drive.
 *
 * A large file is sent in 8 MB chunks, each with a `Content-Range` header.
 * The chunks are small enough that a dropped connection costs one chunk
 * rather than the whole file, and Drive assembles them server-side.
 *
 * The awkward part is the end of the upload. Drive's final response is
 * supposed to carry the new file's id, but it sometimes arrives empty or
 * malformed - a 200 with no body, most often. The naive answer is to
 * upload again, which would create a second copy of the file. The right
 * answer is to look the file up: the upload did happen, and Drive knows
 * about it.
 *
 * So a missing final status never causes a second upload. It causes a
 * lookup, retried for a few seconds while Drive catches up, and a candidate
 * is only adopted when its content hash and its size both match what was
 * sent.
 */

import { randomBytes } from 'node:crypto'
import type { Readable } from 'node:stream'

/** How big each chunk is. */
export const CHUNK_SIZE = 8 * 1024 * 1024

/** Maximum size for single-request multipart/media uploads (5 MB). */
export const MULTIPART_THRESHOLD = 5 * 1024 * 1024

/** A static token or an async token provider that refreshes expired tokens. */
export type AccessTokenSource = string | ((forceRefresh?: boolean) => Promise<string>)

/** What the uploader learned about the file it sent. */
export interface ResumableResult {
  /** The Drive file id, or null when it could not be confirmed. */
  fileId: string | null
  /** True when the id came from a lookup rather than from the upload. */
  verifiedByLookup: boolean
}

/** Where the verification lookup looks. */
const VERIFY_ENDPOINT = 'https://www.googleapis.com/upload/drive/v3/files'

/** How the verification lookup and retries behave. */
export interface VerifyControl {
  /** How many times the lookup is tried. */
  attempts?: number
  /** How long to wait between attempts, in milliseconds. */
  delayMs?: number
  /** Base backoff in milliseconds for upload retries (defaults to 1000). */
  retryBaseMs?: number
}

const DEFAULT_ATTEMPTS = 10
const DEFAULT_DELAY_MS = 500
const MAX_SERVER_RETRIES = 3
const MAX_RATE_LIMIT_RETRIES = 5

/** True when a status/body indicates Google Drive API rate limiting. */
export function isDriveRateLimit(status: number, body: string): boolean {
  if (status === 429) return true
  if (status !== 403) return false
  return body.includes('rateLimitExceeded') || body.includes('userRateLimitExceeded')
}

/** Exponential backoff with jitter, capped at 15s (scaled by `baseMs`). */
export function retryBackoffMs(attempt: number, baseMs = 1000): number {
  const base = Math.min(baseMs * 2 ** (attempt - 1), 15000)
  const jitterCap = Math.min(250, Math.max(1, Math.floor(baseMs / 4)))
  return base + Math.floor(Math.random() * jitterCap)
}

/** Honor `Retry-After` when present, otherwise use exponential backoff. */
export function rateLimitDelayMs(response: Response, attempt: number, baseMs = 1000): number {
  const header = response.headers.get('retry-after')
  if (header) {
    const seconds = Number(header)
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  }
  return retryBackoffMs(attempt, baseMs)
}

/**
 * Execute a fetch request with 401 token refresh, 403/429 rate-limit backoff,
 * and 5xx/network retries. Treats `acceptStatuses` (e.g. 308) as non-error.
 */
export async function fetchWithRetry(
  fetchImpl: typeof fetch,
  tokenSource: AccessTokenSource,
  url: string,
  buildInit: (token: string) => RequestInit,
  opts: { acceptStatuses?: number[]; retryBaseMs?: number } = {},
): Promise<Response> {
  const getToken =
    typeof tokenSource === 'function'
      ? tokenSource
      : async () => tokenSource
  const canRefresh = typeof tokenSource === 'function'
  const baseMs = opts.retryBaseMs ?? 1000
  const accept = opts.acceptStatuses ?? []

  let token = await getToken(false)
  let refreshed = false
  let serverRetries = 0
  let rateLimitRetries = 0

  for (;;) {
    let response: Response
    try {
      response = await fetchImpl(url, buildInit(token))
    } catch (err) {
      if (serverRetries >= MAX_SERVER_RETRIES) {
        throw err
      }
      serverRetries += 1
      await delay(retryBackoffMs(serverRetries, baseMs))
      continue
    }

    if (accept.includes(response.status) || response.ok) {
      return response
    }

    if (response.status === 401 && canRefresh && !refreshed) {
      await response.text().catch(() => '')
      refreshed = true
      token = await getToken(true)
      continue
    }

    if ((response.status === 403 || response.status === 429) && rateLimitRetries < MAX_RATE_LIMIT_RETRIES) {
      const body = await response.text()
      if (!isDriveRateLimit(response.status, body)) {
        throw new Error(`the Drive request was refused: ${response.status} ${body}`)
      }
      rateLimitRetries += 1
      await delay(rateLimitDelayMs(response, rateLimitRetries, baseMs))
      continue
    }

    if (response.status >= 500 && serverRetries < MAX_SERVER_RETRIES) {
      await response.text().catch(() => '')
      serverRetries += 1
      await delay(retryBackoffMs(serverRetries, baseMs))
      continue
    }

    return response
  }
}

/**
 * Escape a value for a Drive query string literal.
 *
 * Drive wraps string values in single quotes and escapes an embedded quote
 * with a backslash. A file called `Bob's.psd` becomes `'Bob\'s.psd'`.
 */
export function escapeDriveString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

/** The query that finds a file by name inside a folder. */
export function buildNameQuery(fileName: string, parentId: string): string {
  return `name = '${escapeDriveString(fileName)}' and '${escapeDriveString(parentId)}' in parents and trashed = false`
}

/**
 * Upload a file in chunks, and find out its Drive id.
 *
 * @param endpoint the upload endpoint, without the `uploadType` parameter
 * @param method `POST` to create a file, `PATCH` to replace a file's content
 */
export async function uploadResumable(
  fetchImpl: typeof fetch,
  accessToken: AccessTokenSource,
  endpoint: string,
  metadata: Record<string, unknown>,
  body: Readable,
  opts: { md5: string; size: number; parentId: string; fileName: string },
  method: 'POST' | 'PATCH' = 'POST',
  control: VerifyControl = {},
): Promise<ResumableResult> {
  const total = opts.size
  const separator = endpoint.includes('?') ? '&' : '?'
  const retryBaseMs = control.retryBaseMs ?? 1000
  let cachedToken: string | undefined
  const tokenProvider: AccessTokenSource =
    typeof accessToken === 'function'
      ? async (forceRefresh = false) => {
          if (!cachedToken || forceRefresh) {
            cachedToken = await accessToken(forceRefresh)
          }
          return cachedToken
        }
      : accessToken

  const sessionResponse = await fetchWithRetry(
    fetchImpl,
    tokenProvider,
    `${endpoint}${separator}uploadType=resumable`,
    (token) => ({
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(total),
      },
      body: JSON.stringify(metadata),
    }),
    { retryBaseMs },
  )

  if (!sessionResponse.ok) {
    throw new Error(
      `the upload session could not be opened: ${sessionResponse.status} ${await sessionResponse.text()}`,
    )
  }

  const sessionUri = sessionResponse.headers.get('location')
  if (!sessionUri) {
    throw new Error('the upload session response carried no session address')
  }

  let offset = 0
  let pending = Buffer.alloc(0)
  let finalResponse: Response | undefined

  const put = async (payload: Buffer): Promise<Response | undefined> => {
    const from = offset
    const to = from + payload.length - 1
    const response = await fetchWithRetry(
      fetchImpl,
      tokenProvider,
      sessionUri,
      (token) => ({
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(payload.length),
          'Content-Range': `bytes ${from}-${to}/${total}`,
        },
        body: payload,
      }),
      { acceptStatuses: [308], retryBaseMs },
    )

    offset += payload.length

    if (response.status === 308) {
      // The chunk was accepted; the upload continues.
      await response.text()
      return undefined
    }
    if (!response.ok) {
      throw new Error(
        `the upload failed: ${response.status} ${await response.text()}`,
      )
    }
    return response
  }

  for await (const chunk of body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    pending = pending.length === 0 ? buf : Buffer.concat([pending, buf])
    while (pending.length >= CHUNK_SIZE) {
      const slice = pending.subarray(0, CHUNK_SIZE)
      pending = pending.subarray(CHUNK_SIZE)
      const response = await put(slice)
      if (response) finalResponse = response
    }
  }
  if (pending.length > 0) {
    const response = await put(pending)
    if (response) finalResponse = response
  }

  // The final response is supposed to carry the file. Sometimes it does
  // not, and a second upload would create a duplicate. Look it up instead.
  if (finalResponse) {
    const text = await finalResponse.text()
    if (text.trim().length > 0) {
      try {
        const parsed = JSON.parse(text) as { id?: string }
        if (parsed.id) {
          return { fileId: parsed.id, verifiedByLookup: false }
        }
      } catch {
        // Not JSON. Fall through to the lookup.
      }
    }
  }

  const fileId = await verifyUploadedFile(fetchImpl, tokenProvider, opts, control)
  return { fileId, verifiedByLookup: true }
}

/**
 * Upload a small file (<= 5 MB) in a single HTTP request using `multipart`
 * (when creating with metadata) or `media` (when replacing content only).
 */
export async function uploadSingleRequest(
  fetchImpl: typeof fetch,
  accessToken: AccessTokenSource,
  endpoint: string,
  metadata: Record<string, unknown>,
  body: Readable,
  opts: { md5: string; size: number; parentId: string; fileName: string; mimeType?: string },
  method: 'POST' | 'PATCH' = 'POST',
  control: VerifyControl = {},
): Promise<ResumableResult> {
  const chunks: Buffer[] = []
  for await (const chunk of body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  const payload = Buffer.concat(chunks)
  const separator = endpoint.includes('?') ? '&' : '?'
  const retryBaseMs = control.retryBaseMs ?? 1000
  const hasMetadata = Object.keys(metadata).length > 0

  let url: string
  let contentType: string
  let requestBody: Buffer

  if (hasMetadata) {
    const boundary = `drive-mirror-${randomBytes(12).toString('hex')}`
    const mediaType = opts.mimeType ?? 'application/octet-stream'
    const preamble = Buffer.from(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
        `--${boundary}\r\nContent-Type: ${mediaType}\r\n\r\n`,
      'utf8',
    )
    const closing = Buffer.from(`\r\n--${boundary}--`, 'utf8')
    url = `${endpoint}${separator}uploadType=multipart`
    contentType = `multipart/related; boundary=${boundary}`
    requestBody = Buffer.concat([preamble, payload, closing])
  } else {
    url = `${endpoint}${separator}uploadType=media`
    contentType = 'application/octet-stream'
    requestBody = payload
  }

  const response = await fetchWithRetry(
    fetchImpl,
    accessToken,
    url,
    (token) => ({
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': contentType,
        'Content-Length': String(requestBody.length),
      },
      body: requestBody,
    }),
    { retryBaseMs },
  )

  if (!response.ok) {
    throw new Error(`the upload failed: ${response.status} ${await response.text()}`)
  }

  const text = await response.text()
  if (text.trim().length > 0) {
    try {
      const parsed = JSON.parse(text) as { id?: string }
      if (parsed.id) {
        return { fileId: parsed.id, verifiedByLookup: false }
      }
    } catch {
      // Not JSON. Fall through to the lookup.
    }
  }

  const fileId = await verifyUploadedFile(fetchImpl, accessToken, opts, control)
  return { fileId, verifiedByLookup: true }
}

/**
 * Find the file that an upload just created.
 *
 * The candidate must match on both the content hash and the size. Drive
 * allows exact duplicate names, so the name alone is not enough: adopting
 * the wrong one would leave the real upload unrecorded, and the next run
 * would upload it again.
 */
export async function verifyUploadedFile(
  fetchImpl: typeof fetch,
  accessToken: AccessTokenSource,
  opts: { md5: string; size: number; parentId: string; fileName: string },
  control: VerifyControl = {},
): Promise<string | null> {
  const attempts = control.attempts ?? DEFAULT_ATTEMPTS
  const delayMs = control.delayMs ?? DEFAULT_DELAY_MS
  const query = buildNameQuery(opts.fileName, opts.parentId)
  const getToken = typeof accessToken === 'function' ? accessToken : async () => accessToken

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const token = await getToken()
      const url = `${VERIFY_ENDPOINT}?q=${encodeURIComponent(query)}&fields=${encodeURIComponent('files(id,name,size,md5Checksum)')}`
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      })
      if (response.ok) {
        const body = (await response.json()) as {
          files?: Array<{ id?: string; size?: string; md5Checksum?: string }>
        }
        for (const candidate of body.files ?? []) {
          const sizeMatches = candidate.size !== undefined && Number(candidate.size) === opts.size
          const hashMatches = candidate.md5Checksum === opts.md5
          if (candidate.id && sizeMatches && hashMatches) {
            return candidate.id
          }
        }
      }
    } catch {
      // A failed lookup is not a failed upload. Try again.
    }
    if (attempt < attempts - 1) {
      await delay(delayMs)
    }
  }
  return null
}

/** Wait, without blocking the thread's work. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
