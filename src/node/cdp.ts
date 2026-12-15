/**
 * One headless browser per snapshot invocation, driven over the DevTools protocol on a pipe
 * (`--remote-debugging-pipe`: fd 3 in, fd 4 out, NUL-separated JSON; no port, no WebSocket, no
 * dependency). Every capture / DOM read gets a fresh browser context (own storage, cache and
 * cookies, like the former fresh `--user-data-dir` per process) and a fresh tab, so no state
 * carries over between captures. Each load runs under the same virtual-time budget as Chrome's
 * `--virtual-time-budget` (`pauseIfNetworkFetchesPending`, armed before navigation), then is
 * captured. The device scale factor is the process flag (`--force-device-scale-factor`, as before;
 * a per-tab emulated factor rasterizes differently), so one session serves one scale. Sessions are never shared between invocations; `close()` kills the whole process
 * group and removes the profile; process exit / signals kill any still running.
 */
import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Browser } from "./chrome.ts"

// Every live browser process started here or by snapshot's one-shot runs; killed on exit / signals.
export const live = new Set<ChildProcess>()
export function killTree(child: ChildProcess) {
  try {
    if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL")
    else child.kill("SIGKILL")
  } catch {
    try {
      child.kill("SIGKILL")
    } catch {}
  }
}
let hooked = false
export function hookExit() {
  if (hooked) return
  hooked = true
  process.on("exit", () => {
    for (const c of live) killTree(c)
  })
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.once(sig, () => {
      for (const c of live) killTree(c)
      process.exit(128 + (sig === "SIGINT" ? 2 : sig === "SIGTERM" ? 15 : 1))
    })
}

/** Browser launches by this module (process-wide counter, for tests and benchmarks). */
let launches = 0
export const browserLaunches = (): number => launches

export interface LoadOptions {
  url: string
  width: number
  height: number
  /** Virtual time budget in ms. */
  budgetMs: number
}

export interface BrowserSession {
  /** Load `url` in a fresh context + tab, run the budget, write a screenshot (PNG, or JPEG by extension). */
  screenshot(o: LoadOptions & { file: string }): Promise<void>
  /** Load `url` in a fresh context + tab, run the budget, return the serialized DOM (like `--dump-dom`). */
  dumpDom(o: LoadOptions): Promise<string>
  /** Launch flags (for the receipt). */
  readonly flags: string[]
  readonly alive: boolean
  /** Browser process id (tests). */
  readonly pid: number | undefined
  close(): Promise<void>
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void }

/**
 * Start a browser for one snapshot invocation. `timeoutMs` bounds each load (navigation through
 * capture) and the startup; `signal` aborts every pending call and kills the browser.
 */
export async function launchBrowser(browser: Browser, opts: { timeoutMs: number; signal?: AbortSignal; flags?: string[] }): Promise<BrowserSession> {
  hookExit()
  if (opts.signal?.aborted) throw new Error("aborted")
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "storyink-cdp-"))
  const flags = [
    ...(browser.flavor === "chrome" ? ["--headless=new"] : []),
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-scrollbars",
    "--force-prefers-no-reduced-motion",
    "--disable-extensions",
    "--mute-audio",
    ...(opts.flags ?? []),
    "--remote-debugging-pipe",
  ]
  const child = spawn(browser.path, [...flags, `--user-data-dir=${profile}`, "about:blank"], {
    stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  })
  launches++
  live.add(child)
  const toBrowser = child.stdio[3] as NodeJS.WritableStream
  const fromBrowser = child.stdio[4] as NodeJS.ReadableStream
  let stderr = ""
  child.stderr?.on("data", (d) => {
    stderr = (stderr + d).slice(-4000)
  })
  let dead: Error | undefined
  let id = 0
  const pending = new Map<number, Pending & { method: string }>()
  const listeners = new Set<(m: { method: string; params: any; sessionId?: string }) => void>()
  const die = (e: Error) => {
    if (dead) return
    dead = e
    for (const p of pending.values()) p.reject(e)
    pending.clear()
    killTree(child)
    live.delete(child)
  }
  child.on("error", (e) => die(new Error(`browser failed to start: ${e.message}`)))
  child.on("exit", (code, sig) => {
    live.delete(child)
    die(new Error(`browser exited (${sig ?? code})${stderr.trim() ? `: ${stderr.trim().split("\n").slice(-3).join(" | ")}` : ""}`))
  })
  // Writes to a dead pipe: surface as a dead session, never an unhandled error.
  ;(toBrowser as unknown as { on(e: string, f: (e: Error) => void): void }).on("error", (e) => die(e))
  ;(fromBrowser as unknown as { on(e: string, f: (e: Error) => void): void }).on("error", (e) => die(e))
  let buf = ""
  fromBrowser.on("data", (d: Buffer) => {
    buf += d.toString("utf8")
    let i: number
    while ((i = buf.indexOf("\0")) >= 0) {
      const raw = buf.slice(0, i)
      buf = buf.slice(i + 1)
      let m: any
      try {
        m = JSON.parse(raw)
      } catch {
        continue
      }
      if (m.id !== undefined) {
        const p = pending.get(m.id)
        if (!p) continue
        pending.delete(m.id)
        if (m.error) p.reject(new Error(`CDP ${p.method}: ${m.error.message ?? "error"}`))
        else p.resolve(m.result ?? {})
      } else if (m.method) for (const f of listeners) f(m)
    }
  })
  const onAbort = () => die(new Error("aborted"))
  opts.signal?.addEventListener("abort", onAbort)

  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> => {
    if (dead) return Promise.reject(dead)
    return new Promise((resolve, reject) => {
      const n = ++id
      pending.set(n, { resolve, reject, method })
      toBrowser.write(`${JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) })}\0`)
    })
  }
  /** Reject after `ms` (the browser stays up; the caller disposes the tab / context). */
  const within = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms)
      p.then(
        (v) => (clearTimeout(t), resolve(v)),
        (e) => (clearTimeout(t), reject(e)),
      )
    })

  // Every new tab starts paused (before its first navigation) until set up and released.
  const attached = new Map<string, string>()
  const waiters = new Map<string, (sid: string) => void>()
  listeners.add((m) => {
    if (m.method !== "Target.attachedToTarget" || m.params.targetInfo.type !== "page") return
    const tid = m.params.targetInfo.targetId as string
    const sid = m.params.sessionId as string
    const w = waiters.get(tid)
    if (w) w(sid)
    else attached.set(tid, sid)
  })
  try {
    await within(send("Browser.getVersion"), opts.timeoutMs, "browser startup")
    await within(send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }), opts.timeoutMs, "auto-attach")
  } catch (e) {
    die(e as Error)
    opts.signal?.removeEventListener("abort", onAbort)
    fs.rmSync(profile, { recursive: true, force: true })
    throw new Error(`could not start the browser over CDP: ${(e as Error).message}`)
  }
  attached.clear()
  const sessionFor = (tid: string) =>
    new Promise<string>((resolve) => {
      const sid = attached.get(tid)
      if (sid) {
        attached.delete(tid)
        resolve(sid)
      } else
        waiters.set(tid, (s) => {
          waiters.delete(tid)
          resolve(s)
        })
    })

  /**
   * Fresh context + tab created on the URL but held before its navigation; metrics, media and the
   * virtual-time budget are set, then it runs: the budget covers exactly this load.
   */
  const load = async <T>(o: LoadOptions, use: (sid: string) => Promise<T>): Promise<T> => {
    const { browserContextId } = await send("Target.createBrowserContext", { disposeOnDetach: true })
    let onExpire: ((m: { method: string; sessionId?: string }) => void) | undefined
    try {
      const { targetId } = await send("Target.createTarget", { url: o.url, browserContextId, width: o.width, height: o.height })
      const s = await within(sessionFor(targetId), opts.timeoutMs, "tab attach")
      const expired = new Promise<void>((resolve) => {
        onExpire = (m) => {
          if (m.method === "Emulation.virtualTimeBudgetExpired" && m.sessionId === s) resolve()
        }
        listeners.add(onExpire)
      })
      // Sent together, in order (a paused tab answers some only once it runs): metrics, media and
      // the budget are in place before the release, so the budget covers exactly this load.
      await within(
        Promise.all([
          send("Page.enable", {}, s),
          send("Emulation.setDeviceMetricsOverride", { width: o.width, height: o.height, deviceScaleFactor: 0, mobile: false }, s),
          send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] }, s),
          send("Emulation.setVirtualTimePolicy", { policy: "pauseIfNetworkFetchesPending", budget: o.budgetMs }, s),
          send("Runtime.runIfWaitingForDebugger", {}, s),
        ]),
        opts.timeoutMs,
        "tab setup",
      )
      await within(expired, opts.timeoutMs, "virtual time budget")
      return await use(s)
    } finally {
      if (onExpire) listeners.delete(onExpire)
      if (!dead) await send("Target.disposeBrowserContext", { browserContextId }).catch(() => {})
    }
  }

  return {
    flags,
    get alive() {
      return !dead
    },
    pid: child.pid,
    async screenshot(o) {
      await within(
        load(o, async (s) => {
          const jpeg = /\.jpe?g$/i.test(o.file)
          const r = await send("Page.captureScreenshot", { format: jpeg ? "jpeg" : "png", ...(jpeg ? { quality: 80 } : {}) }, s)
          fs.writeFileSync(o.file, Buffer.from(r.data as string, "base64"))
        }),
        opts.timeoutMs * 2,
        "capture",
      )
    },
    async dumpDom(o) {
      return within(
        load(o, async (s) => {
          const r = await send("Runtime.evaluate", { expression: "(document.doctype ? new XMLSerializer().serializeToString(document.doctype) + '\\n' : '') + document.documentElement.outerHTML", returnByValue: true }, s)
          return String(r.result?.value ?? "")
        }),
        opts.timeoutMs * 2,
        "DOM read",
      )
    },
    async close() {
      opts.signal?.removeEventListener("abort", onAbort)
      if (!dead) {
        const exited = new Promise<void>((r) => child.once("exit", () => r()))
        await within(send("Browser.close"), 2000, "close").catch(() => {})
        await within(exited, 2000, "exit").catch(() => {})
      }
      die(new Error("closed"))
      fs.rmSync(profile, { recursive: true, force: true })
    },
  }
}
