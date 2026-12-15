import { afterAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { validate } from "../src/core/index.ts"
import { launchBrowser } from "../src/node/cdp.ts"
import { findBrowser } from "../src/node/chrome.ts"
import { snapshot, writeDiagram } from "../src/node/index.ts"
import { browserLaunches, liveBrowsers } from "../src/node/snapshot.ts"

/**
 * Browser lifecycle of `snapshot()`: one browser per invocation (not one per capture), never shared
 * between invocations, always closed (success, gate failure, abort, timeout, crash), and every
 * capture in a fresh browser context so no state carries over.
 */
const browser = findBrowser()
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "storyink-lifecycle-"))
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

const spec = {
  type: "architecture",
  title: "Lifecycle",
  nodes: [
    { id: "a", label: "Client" },
    { id: "b", label: "API" },
    { id: "c", label: "Store" },
  ],
  edges: [
    { from: "a", to: "b", label: "call" },
    { from: "b", to: "c", label: "write" },
  ],
  story: "auto",
}
const html = path.join(dir, "d.html")
if (browser) writeDiagram(validate(spec).spec!, { html })
const profiles = () => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("storyink-cdp-")).length

describe.skipIf(!browser)("snapshot browser lifecycle", () => {
  test(
    "one browser for a whole story snapshot (captures, sheet, gates, DOM lint), closed after",
    async () => {
      const n0 = browserLaunches()
      const p0 = profiles()
      const r = await snapshot(html, { outDir: path.join(dir, "one"), at: [1, "end"], preview: {} })
      expect(r.receipt!.gates.map((g) => `${g.name}:${g.pass}`)).toEqual(["deterministic:true", "end=static:true", "reduced=static:true", "reduced=stepped:true", "ready:true", "lint:true"])
      expect(r.receipt!.captures.length).toBe(4)
      expect(r.receipt!.sheet).toBeDefined()
      expect(browserLaunches() - n0).toBe(1)
      expect(liveBrowsers()).toBe(0)
      expect(profiles()).toBe(p0)
    },
    120_000,
  )

  test(
    "concurrent invocations get their own browsers and both close",
    async () => {
      const n0 = browserLaunches()
      const [a, b] = await Promise.all([
        snapshot(html, { outDir: path.join(dir, "c1"), themes: ["light"], sheet: false }),
        snapshot(html, { outDir: path.join(dir, "c2"), themes: ["dark"], sheet: false }),
      ])
      expect(a.receipt!.ok && b.receipt!.ok).toBe(true)
      expect(browserLaunches() - n0).toBe(2)
      expect(liveBrowsers()).toBe(0)
    },
    120_000,
  )

  test(
    "abort mid-run: resolves with a capture failure, browser and profile gone",
    async () => {
      const p0 = profiles()
      const ac = new AbortController()
      setTimeout(() => ac.abort(), 400)
      const r = await snapshot(html, { outDir: path.join(dir, "abort"), signal: ac.signal })
      expect(r.receipt!.ok).toBe(false)
      expect(r.receipt!.gates.some((g) => g.name === "capture" && !g.pass)).toBe(true)
      expect(liveBrowsers()).toBe(0)
      expect(profiles()).toBe(p0)
    },
    60_000,
  )

  test(
    "a browser that never speaks CDP fails fast and leaves nothing running",
    async () => {
      const fake = path.join(dir, "fake-chrome")
      fs.writeFileSync(fake, "#!/bin/sh\nexit 1\n", { mode: 0o755 })
      const r = await snapshot(html, { outDir: path.join(dir, "fake"), browser: { path: fake, flavor: "headless-shell", source: "env" }, timeoutMs: 3000 })
      expect(r.code).toBe(1)
      expect(r.receipt!.gates[0]).toMatchObject({ name: "capture", pass: false })
      expect(liveBrowsers()).toBe(0)
    },
    60_000,
  )

  test(
    "each load gets a fresh context: no storage carries over; a hung page times out and the browser stays usable",
    async () => {
      const page = path.join(dir, "state.html")
      fs.writeFileSync(page, `<!doctype html><html><body><script>localStorage.n=String(Number(localStorage.n||0)+1);document.documentElement.dataset.n=localStorage.n;if(location.hash==="#hang")for(;;){}</script></body></html>`)
      const s = await launchBrowser(browser!, { timeoutMs: 2000 })
      try {
        const u = pathToFileURL(page).href
        const o = { width: 400, height: 300, budgetMs: 200 }
        for (let i = 0; i < 2; i++) expect(await s.dumpDom({ ...o, url: u })).toContain('data-n="1"')
        await expect(s.dumpDom({ ...o, url: `${u}#hang` })).rejects.toThrow(/timed out/)
        expect(await s.dumpDom({ ...o, url: u })).toContain('data-n="1"')
        const png = path.join(dir, "state.png")
        await s.screenshot({ ...o, url: u, file: png })
        expect(fs.readFileSync(png).readUInt32BE(16)).toBe(400)
      } finally {
        await s.close()
      }
      expect(s.alive).toBe(false)
      expect(liveBrowsers()).toBe(0)
    },
    60_000,
  )

  test(
    "a browser killed mid-session rejects pending work instead of hanging",
    async () => {
      const s = await launchBrowser(browser!, { timeoutMs: 5000 })
      process.kill(-s.pid!, "SIGKILL")
      await expect(s.dumpDom({ url: pathToFileURL(html).href, width: 400, height: 300, budgetMs: 200 })).rejects.toThrow()
      expect(s.alive).toBe(false)
      await s.close()
      expect(liveBrowsers()).toBe(0)
    },
    30_000,
  )
})
