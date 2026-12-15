/**
 * Developer benchmark: wall time and browser launches per `snapshot()` invocation.
 *
 *   bun scripts/snapshot-bench.ts                    3 samples per case, table + JSON on stdout
 *   bun scripts/snapshot-bench.ts --samples 5        more samples
 *   bun scripts/snapshot-bench.ts --out run.json     also write the report
 *   bun scripts/snapshot-bench.ts --only diagram,acts
 *   bun scripts/snapshot-bench.ts --impl old.ts      time another snapshot module (e.g. an older
 *                                                    src/node/snapshot.ts copied next to the current one)
 *
 * Browser launches are counted with a wrapper executable (logs argv, then `exec`s the real
 * browser), so the count is identical in method on any checkout: it includes the `--version`
 * probe for the receipt. Capture hashes are recorded so runs can be compared for pixel parity.
 * Cases: a story diagram (themes sheet + gates), an act story (acts sheet), a page (full-page
 * captures), a deck (`slides`) and a scrolly page.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { findBrowser } from "../src/node/chrome.ts"
import type { SnapshotOptions, SnapshotResult } from "../src/node/snapshot.ts"

const root = path.join(import.meta.dir, "..")
const argv = process.argv.slice(2)
const flag = (f: string) => {
  const i = argv.indexOf(f)
  return i >= 0 ? argv[i + 1] : undefined
}
const impl = flag("--impl") ? path.resolve(flag("--impl")!) : path.join(root, "src/node/snapshot.ts")
const { snapshot } = (await import(impl)) as { snapshot: (html: string, o: SnapshotOptions) => Promise<SnapshotResult> }
const samples = Number(flag("--samples") ?? 3)
const only = flag("--only")?.split(",")
const real = findBrowser()
if (!real) {
  console.error("no browser")
  process.exit(2)
}
const D = fs.mkdtempSync(path.join(os.tmpdir(), "storyink-snapbench-"))
const log = path.join(D, "launches.log")
const wrapper = path.join(D, real.flavor === "headless-shell" ? "headless-shell-wrap" : "chrome-wrap")
fs.writeFileSync(wrapper, `#!/bin/sh\necho "$*" >> '${log}'\nexec '${real.path}' "$@"\n`, { mode: 0o755 })
const browser = { ...real, path: wrapper }

const render = (spec: string, out: string, extra: string[] = []) => {
  const r = spawnSync("bun", [path.join(root, "src/cli.ts"), "render", spec, "-o", out, ...extra], { cwd: path.dirname(spec), encoding: "utf8" })
  if (!fs.existsSync(out)) throw new Error(`render failed: ${spec}\n${r.stderr}${r.stdout}`)
  return out
}
const ex = (f: string) => path.join(root, "examples", f)
const html = {
  diagram: render(ex("changes/payment-retry.architecture.json"), path.join(D, "diagram.html")),
  acts: render(ex("stories/payment-retry.acts.architecture.json"), path.join(D, "acts.html")),
  page: render(ex("pages/pr-review.page.json"), path.join(D, "page.html")),
  deck: render(ex("pages/pr-review.deck.page.json"), path.join(D, "deck.html")),
  scrolly: render(ex("pages/payment-retry.scrolly.page.json"), path.join(D, "scrolly.html")),
}
const cases: { name: keyof typeof html; opts: SnapshotOptions }[] = [
  { name: "diagram", opts: {} },
  { name: "acts", opts: { sheet: "acts" } },
  { name: "page", opts: {} },
  { name: "deck", opts: { slides: true, themes: ["light"] } },
  { name: "scrolly", opts: { scrolly: "all", themes: ["light"] } },
]
const report: Record<string, { ms: number[]; launches: number[]; ok: boolean[]; gates: string[]; hashes: Record<string, string> }> = {}
for (const c of cases) {
  if (only && !only.includes(c.name)) continue
  const r = (report[c.name] = { ms: [] as number[], launches: [] as number[], ok: [] as boolean[], gates: [] as string[], hashes: {} as Record<string, string> })
  for (let s = 0; s < samples; s++) {
    fs.writeFileSync(log, "")
    const out = path.join(D, `${c.name}-${s}`)
    const t0 = performance.now()
    const res = await snapshot(html[c.name], { ...c.opts, browser, outDir: out })
    r.ms.push(Math.round(performance.now() - t0))
    r.launches.push(fs.readFileSync(log, "utf8").split("\n").filter(Boolean).length)
    r.ok.push(!!res.receipt?.ok)
    r.gates = res.receipt?.gates.map((g) => `${g.name}:${g.pass ? "pass" : "FAIL"}`) ?? [res.error ?? "error"]
    const rc = res.receipt
    for (const cap of [...(rc?.captures ?? []), ...(rc?.sheet ? [rc.sheet] : []), ...(rc?.beats ?? []), ...(rc?.acts ?? [])]) r.hashes[path.basename(cap.png)] = cap.sha256.slice(0, 16)
  }
}
const med = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]
for (const [k, r] of Object.entries(report))
  console.log(`${k.padEnd(8)} median ${String(med(r.ms)).padStart(6)} ms  samples ${r.ms.join("/")}  launches ${r.launches.join("/")}  ok ${r.ok.join("/")}  ${r.gates.join(" ")}`)
const json = JSON.stringify({ browser: real.path, impl, samples, report }, null, 2)
if (flag("--out")) fs.writeFileSync(flag("--out")!, json)
fs.rmSync(D, { recursive: true, force: true })
