import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'

const DEVTOOLS_READY_TIMEOUT_MS = 10_000
const HTTP_OP_TIMEOUT_MS = 5_000
const CLOSE_TERM_TIMEOUT_MS = 3_000
const STDERR_RING_MAX_BYTES = 4096

const DIRECT_HEADLESS_BASE_ARGS = [
  '--headless',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-sync',
  '--disable-popup-blocking',
  '--disable-prompt-on-repost',
  '--disable-infobars',
  '--disable-breakpad',
  '--disable-back-forward-cache',
  '--password-store=basic',
  '--use-mock-keychain',
  '--hide-scrollbars',
  '--metrics-recording-only',
  '--disable-search-engine-choice-screen'
]

export interface DirectChromiumLaunchOptions {
  executablePath: string
  baseArgs: string[]
  /** When true, binds `--remote-debugging-port=0` on 127.0.0.1 for HTTP-only `/json/new` & `/json/close` (NO CDP WebSocket!). */
  remoteDebuggingPort: boolean
  /** Initial URL opened on startup. In `remoteDebuggingPort` mode defaults to `about:blank`. */
  initialUrl?: string
  disableDevShmUsage?: boolean
}

export function resolveDirectChromiumExecutable(
  configExecutablePath: string,
  playwrightExecutablePath?: () => string
): string | null {
  const explicit = configExecutablePath.trim()
  if (explicit) {
    return fs.existsSync(explicit) ? explicit : null
  }
  if (!playwrightExecutablePath) return null
  try {
    const candidate = playwrightExecutablePath()
    if (candidate && fs.existsSync(candidate)) {
      return candidate
    }
  } catch {
    // Playwright browser not installed or unavailable
  }
  return null
}

export function buildDirectChromiumArgs(
  baseArgs: string[],
  opts: {
    profileDir: string
    remoteDebuggingPort: boolean
    initialUrl?: string
    disableDevShmUsage?: boolean
  }
): string[] {
  const result: string[] = []
  const seenExact = new Set<string>()
  const pushUnique = (arg: string): void => {
    if (!arg || seenExact.has(arg)) return
    seenExact.add(arg)
    result.push(arg)
  }

  for (const arg of DIRECT_HEADLESS_BASE_ARGS) pushUnique(arg)
  if (opts.disableDevShmUsage) pushUnique('--disable-dev-shm-usage')
  for (const arg of baseArgs) pushUnique(arg)

  result.push(`--user-data-dir=${opts.profileDir}`)
  if (opts.remoteDebuggingPort) {
    result.push('--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1')
    result.push(opts.initialUrl || 'about:blank')
  } else {
    result.push(opts.initialUrl || 'about:blank')
  }
  return result
}

function devtoolsHttpRequest(
  port: number,
  method: 'GET' | 'PUT',
  reqPath: string,
  timeoutMs = HTTP_OP_TIMEOUT_MS
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        timeout: timeoutMs
      },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          body += chunk
        })
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body })
        })
      }
    )
    req.on('timeout', () => {
      req.destroy(new Error(`DevTools HTTP ${method} ${reqPath} timed out after ${timeoutMs}ms`))
    })
    req.on('error', reject)
    req.end()
  })
}

export class DirectPage extends EventEmitter {
  readonly isDirect = true
  private closed = false
  private targetId: string | null = null

  constructor(private readonly browser: DirectBrowser) {
    super()
  }

  isClosed(): boolean {
    return this.closed
  }

  async goto(url: string, _options?: unknown): Promise<void> {
    if (this.closed) {
      throw new Error('DirectPage is already closed')
    }
    if (!this.browser.devtoolsPort) {
      // Standalone mode: browser was launched directly with the worker URL as its CLI arg.
      return
    }
    if (this.targetId) {
      const prevId = this.targetId
      this.targetId = null
      await this.browser.closeTarget(prevId)
    }
    this.targetId = await this.browser.openTarget(url)
  }

  async evaluate(_expression: string): Promise<never> {
    throw new Error('DirectPage does not use CDP evaluate()')
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const tid = this.targetId
    this.targetId = null
    this.browser.detachPage(this)
    if (tid && this.browser.devtoolsPort && this.browser.isConnected()) {
      await this.browser.closeTarget(tid)
    }
    this.emit('close')
  }

  /** @internal */
  forceClosedByBrowserExit(): void {
    if (this.closed) return
    this.closed = true
    this.targetId = null
    this.emit('close')
  }
}

/**
 * Direct headless Chromium launcher that NEVER opens a CDP WebSocket session.
 *
 * Playwright attaches CDP (`Network.enable`) to every page and auto-attached DedicatedWorker,
 * which forces Chromium's `DevToolsPipeHan` thread to base64-encode every binary WebSocket video
 * frame (~146 MB/s -> ~195 MB/s JSON) over the pipe and stalls Node.js's main thread in
 * `JSON.parse()` + GC. Launching Chromium directly eliminates CDP sniffing entirely while
 * keeping `sharedBrowser` support via HTTP-only `PUT /json/new?<encodedUrl>` / `GET /json/close/<id>`.
 */
export class DirectBrowser extends EventEmitter {
  readonly isDirect = true
  private readonly child: ChildProcess
  private readonly profileDir: string
  private readonly pages = new Set<DirectPage>()
  private connected = true
  private closing = false
  private closePromise: Promise<void> | null = null
  private exited: Promise<void>
  private profileRemoved = false
  readonly devtoolsPort: number | null

  private constructor(
    child: ChildProcess,
    profileDir: string,
    devtoolsPort: number | null,
    exited: Promise<void>
  ) {
    super()
    this.child = child
    this.profileDir = profileDir
    this.devtoolsPort = devtoolsPort
    this.exited = exited

    this.child.once('exit', () => {
      this.connected = false
      for (const page of Array.from(this.pages)) {
        this.pages.delete(page)
        page.forceClosedByBrowserExit()
      }
      this.cleanupProfileDir()
      this.emit('disconnected')
    })
  }

  static async launch(opts: DirectChromiumLaunchOptions): Promise<DirectBrowser> {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-chrome-'))
    const args = buildDirectChromiumArgs(opts.baseArgs, {
      profileDir,
      remoteDebuggingPort: opts.remoteDebuggingPort,
      initialUrl: opts.initialUrl,
      disableDevShmUsage: opts.disableDevShmUsage
    })

    const child = spawn(opts.executablePath, args, {
      stdio: ['ignore', 'ignore', 'pipe']
    })

    let stderrRing = ''
    let exitedResolve!: () => void
    const exited = new Promise<void>((resolve) => {
      exitedResolve = resolve
    })
    child.once('exit', () => exitedResolve())

    const cleanupOnEarlyFailure = async (): Promise<void> => {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL')
          await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 2000))])
        }
      } catch {
        // ignore
      }
      try {
        fs.rmSync(profileDir, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }

    let devtoolsPort: number | null = null
    if (opts.remoteDebuggingPort) {
      try {
        devtoolsPort = await new Promise<number>((resolve, reject) => {
          let settled = false
          const timer = setTimeout(() => {
            if (settled) return
            settled = true
            reject(
              new Error(
                `Direct Chromium failed to emit DevTools port within ${DEVTOOLS_READY_TIMEOUT_MS}ms. stderr: ${stderrRing}`
              )
            )
          }, DEVTOOLS_READY_TIMEOUT_MS)
          timer.unref?.()

          const onData = (chunk: Buffer): void => {
            stderrRing += chunk.toString('utf8')
            if (stderrRing.length > STDERR_RING_MAX_BYTES) {
              stderrRing = stderrRing.slice(-STDERR_RING_MAX_BYTES)
            }
            if (settled) return
            const match = stderrRing.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)
            if (match) {
              settled = true
              clearTimeout(timer)
              resolve(Number(match[1]))
            }
          }

          const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            reject(
              new Error(
                `Direct Chromium exited before ready (code=${code}, signal=${signal}). stderr: ${stderrRing}`
              )
            )
          }

          const onError = (err: Error): void => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            reject(err)
          }

          child.stderr?.on('data', onData)
          child.once('exit', onExit)
          child.once('error', onError)
        })
      } catch (err) {
        await cleanupOnEarlyFailure()
        throw err
      }
    } else {
      // Drain stderr silently so Chromium can never block on a full pipe buffer.
      child.stderr?.on('data', () => {})
      try {
        await new Promise<void>((resolve, reject) => {
          const onSpawn = (): void => {
            child.off('error', onError)
            resolve()
          }
          const onError = (err: Error): void => {
            child.off('spawn', onSpawn)
            reject(err)
          }
          child.once('spawn', onSpawn)
          child.once('error', onError)
        })
      } catch (err) {
        await cleanupOnEarlyFailure()
        throw err
      }
    }

    return new DirectBrowser(child, profileDir, devtoolsPort, exited)
  }

  isConnected(): boolean {
    return this.connected && this.child.exitCode === null && this.child.signalCode === null
  }

  process(): ChildProcess {
    return this.child
  }

  async newPage(): Promise<DirectPage> {
    if (!this.isConnected()) {
      throw new Error('DirectBrowser is not connected')
    }
    const page = new DirectPage(this)
    this.pages.add(page)
    return page
  }

  /** @internal */
  detachPage(page: DirectPage): void {
    this.pages.delete(page)
  }

  /** @internal */
  async openTarget(url: string): Promise<string> {
    if (!this.devtoolsPort) {
      throw new Error('DirectBrowser has no DevTools HTTP port')
    }
    const res = await devtoolsHttpRequest(
      this.devtoolsPort,
      'PUT',
      `/json/new?${encodeURIComponent(url)}`
    )
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`DevTools PUT /json/new failed (${res.status}): ${res.body}`)
    }
    const parsed = JSON.parse(res.body) as { id?: string }
    if (!parsed.id) {
      throw new Error(`DevTools PUT /json/new returned no target id: ${res.body}`)
    }
    return parsed.id
  }

  /** @internal */
  async closeTarget(targetId: string): Promise<void> {
    if (!this.devtoolsPort) return
    try {
      await devtoolsHttpRequest(
        this.devtoolsPort,
        'GET',
        `/json/close/${encodeURIComponent(targetId)}`,
        3_000
      )
    } catch {
      // Target or browser may already be closing/closed
    }
  }

  private cleanupProfileDir(): void {
    if (this.profileRemoved) return
    this.profileRemoved = true
    try {
      fs.rmSync(this.profileDir, { recursive: true, force: true })
    } catch {
      // Ignore transient lockfile errors on shutdown
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closing = true
    this.connected = false
    this.closePromise = (async () => {
      if (this.child.exitCode === null && this.child.signalCode === null) {
        try {
          this.child.kill('SIGTERM')
        } catch {
          // ignore
        }
        let timer: ReturnType<typeof setTimeout> | null = null
        await Promise.race([
          this.exited,
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              if (this.child.exitCode === null && this.child.signalCode === null) {
                try {
                  this.child.kill('SIGKILL')
                } catch {
                  // ignore
                }
              }
              resolve()
            }, CLOSE_TERM_TIMEOUT_MS)
            timer.unref?.()
          })
        ])
        if (timer) clearTimeout(timer)
        if (this.child.exitCode === null && this.child.signalCode === null) {
          await Promise.race([this.exited, new Promise<void>((r) => setTimeout(r, 1000))])
        }
      }
      this.cleanupProfileDir()
    })()
    void this.closing
    return this.closePromise
  }
}
