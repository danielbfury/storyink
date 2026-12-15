/**
 * Developer benchmark: layout / compile / render timings and output parity.
 *
 *   bun scripts/bench.ts                         timings + parity hashes for every case
 *   bun scripts/bench.ts --out base.json         also write the report as JSON
 *   bun scripts/bench.ts --compare base.json     fail (exit 1) when any output hash differs
 *   bun scripts/bench.ts --quick                 fewer iterations, skip the 200-node cases
 *
 * Cases: a small real example, synthetic flat / grouped graphs with 25, 100 and 200 nodes
 * (each with the auto story), and every example spec for parity only. Uses only the public
 * core / node API, so a report captured on an older checkout compares against a newer one.
 */
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { layout } from "../src/core/layout/index.ts"
import { renderHtml, renderSvg } from "../src/core/render/index.tsx"
import { animatedSvg } from "../src/core/render/smil.tsx"
import { compileStory } from "../src/core/story/compile.ts"
import type { Spec } from "../src/core/spec.ts"
import { validate } from "../src/core/validate.ts"
import { loadSpec, writeAnimatedSvg, writeDiagram } from "../src/node/index.ts"

const root = path.join(import.meta.dir, "..")
const argv = process.argv.slice(2)
const flag = (f: string) => {
  const i = argv.indexOf(f)
  return i >= 0 ? argv[i + 1] : undefined
}
const quick = argv.includes("--quick")

const hash = (s: string | Uint8Array) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 16)

/** Synthetic graph: `n` nodes in rows of 5, chain + skip edges; `grouped` puts each row in a group. */
export function synthetic(n: number, grouped: boolean): Spec {
  const rows = Math.ceil(n / 5)
  const groups = grouped ? Array.from({ length: rows }, (_, r) => ({ id: `g${r}`, label: `Tier ${r + 1}` })) : undefined
  const nodes = Array.from({ length: n }, (_, i) => ({
    id: `n${i}`,
    label: `Component ${i + 1}`,
    kind: ["service", "database", "queue", "cache", "function"][i % 5],
    ...(grouped ? { parent: `g${Math.floor(i / 5)}` } : {}),
  }))
  const edges: { from: string; to: string; label?: string }[] = []
  for (let i = 0; i + 5 < n; i++) {
    edges.push({ from: `n${i}`, to: `n${i + 5}`, ...(i % 7 === 0 ? { label: `call ${i}` } : {}) })
    if (i % 3 === 0 && (i % 5) + 1 < 5 && i + 6 < n) edges.push({ from: `n${i}`, to: `n${i + 6}` })
  }
  return { type: "architecture", title: `Synthetic ${grouped ? "grouped" : "flat"} ${n}`, direction: "TB", ...(groups ? { groups } : {}), nodes, edges, story: "auto" } as unknown as Spec
}

interface Case {
  name: string
  spec: Spec
  /** Static SVG at this act's end (act stories). */
  act?: string
  timed: boolean
}

const cases: Case[] = [{ name: "example:checkout", spec: loadSpec(path.join(root, "examples/checkout.architecture.json")).spec!, timed: true }]
for (const n of quick ? [25, 100] : [25, 100, 200])
  for (const grouped of [false, true]) cases.push({ name: `synthetic:${grouped ? "grouped" : "flat"}-${n}`, spec: synthetic(n, grouped), timed: true })

// Parity-only: every example spec (stories, acts, changes, mermaid).
const exampleFiles = [
  ...["examples", "examples/stories", "examples/changes", "examples/mermaid"].flatMap((d) =>
    fs
      .readdirSync(path.join(root, d))
      .filter((f) => /\.(json|mmd)$/.test(f))
      .map((f) => `${d}/${f}`),
  ),
  "test/fixtures/openwick-architecture.json",
].sort()
for (const f of exampleFiles) {
  const l = loadSpec(path.join(root, f))
  if (!l.ok || !l.spec || (l.spec as { type?: string }).type === "page") continue
  if (cases.some((c) => c.name === `example:${f}`)) continue
  cases.push({ name: `file:${f}`, spec: l.spec, timed: false })
  const acts = (l.spec.story as { acts?: { id: string }[] } | undefined)?.acts
  if (acts?.length) cases.push({ name: `file:${f}#act=${acts[0].id}`, spec: l.spec, act: acts[0].id, timed: false })
}

const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x))

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

function time(iter: number, fn: () => unknown): { median: number; max: number } {
  const xs: number[] = []
  for (let i = 0; i < iter; i++) {
    const t0 = performance.now()
    fn()
    xs.push(performance.now() - t0)
  }
  return { median: +median(xs).toFixed(2), max: +Math.max(...xs).toFixed(2) }
}

const tmp = fs.mkdtempSync(path.join(process.env.STORYINK_BENCH_TMP ?? os.tmpdir(), "storyink-bench-"))

/** The end-to-end write path the CLI uses for `render -o x.html --svg x.svg` and `--animated-svg --theme both`. */
function endToEnd(c: Case, dir: string): Record<string, string> {
  fs.mkdirSync(dir, { recursive: true })
  const out: Record<string, string> = {}
  const r = writeDiagram(clone(c.spec), { html: path.join(dir, "d.html"), svg: path.join(dir, "d.svg"), ...(c.act ? { act: c.act } : {}) })
  if (!r.ok) throw new Error(`${c.name}: writeDiagram failed`)
  const a = writeAnimatedSvg(clone(c.spec), path.join(dir, "a.svg"), { theme: "both" })
  if (!a.ok) throw new Error(`${c.name}: writeAnimatedSvg failed`)
  for (const f of ["d.html", "d.svg", "a.light.svg", "a.dark.svg"]) out[`e2e:${f}`] = hash(fs.readFileSync(path.join(dir, f)))
  out["e2e:snippet"] = hash(a.snippet ?? "")
  return out
}

interface Row {
  name: string
  nodes: number
  edges: number
  ms?: Record<string, { median: number; max: number }>
  hashes: Record<string, string>
}

const rows: Row[] = []
for (const c of cases) {
  const spec = c.spec
  const v = validate(clone(spec))
  if (!v.ok || !v.spec) throw new Error(`${c.name}: invalid`)
  const scene = layout(v.spec)
  const hashes: Record<string, string> = {
    layout: hash(JSON.stringify(scene)),
    svg: hash(renderSvg(v.spec, { theme: "light", font: false })),
    html: hash(renderHtml(v.spec)),
    "animated:light": hash(animatedSvg(v.spec, { theme: "light" }).svg),
    "animated:dark": hash(animatedSvg(v.spec, { theme: "dark" }).svg),
    ...endToEnd(c, path.join(tmp, c.name.replace(/[^a-z0-9]+/gi, "_"))),
  }
  const row: Row = { name: c.name, nodes: scene.nodes.length, edges: scene.edges.length, hashes }
  if (c.timed) {
    const iter = quick ? 1 : scene.nodes.length >= 100 ? 1 : 5
    const s = v.spec
    row.ms = {
      validate: time(iter, () => validate(s)),
      layout: time(iter, () => layout(s)),
      compile: time(iter, () => compileStory({ ...scene, timeline: undefined }, s)),
      "render:svg(scene)": time(iter, () => renderSvg(scene, { theme: "light" })),
      "render:html(scene)": time(iter, () => renderHtml(scene)),
      "render:animated(scene)": time(iter, () => animatedSvg(scene, { theme: "light" })),
      "render:svg(spec)": time(iter, () => renderSvg(s, { theme: "light" })),
      "e2e:render+svg+animated-both": time(iter, () => endToEnd(c, path.join(tmp, "timed"))),
    }
  }
  rows.push(row)
  const ms = row.ms
  console.log(
    `${c.name.padEnd(58)} ${String(row.nodes).padStart(4)}n ${String(row.edges).padStart(4)}e` +
      (ms ? `  layout ${ms.layout.median}ms  compile ${ms.compile.median}ms  validate ${ms.validate.median}ms  e2e ${ms["e2e:render+svg+animated-both"].median}ms` : ""),
  )
}
fs.rmSync(tmp, { recursive: true, force: true })

const report = { bun: Bun.version, platform: `${process.platform}-${process.arch}`, quick, rows }
const outFile = flag("--out")
if (outFile) {
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2))
  console.log(`wrote ${outFile}`)
}

const base = flag("--compare")
if (base) {
  const b = JSON.parse(fs.readFileSync(base, "utf8")) as typeof report
  let diffs = 0
  for (const r of rows) {
    const old = b.rows.find((x) => x.name === r.name)
    if (!old) {
      console.log(`new case (no baseline): ${r.name}`)
      continue
    }
    for (const [k, h] of Object.entries(r.hashes))
      if (old.hashes[k] !== h) {
        diffs++
        console.log(`DIFF ${r.name} ${k}: ${old.hashes[k]} -> ${h}`)
      }
    if (r.ms && old.ms)
      console.log(
        `${r.name.padEnd(30)} ` +
          Object.keys(r.ms)
            .map((k) => `${k} ${old.ms![k]?.median ?? "?"}→${r.ms![k].median}`)
            .join("  "),
      )
  }
  console.log(diffs ? `${diffs} output hash(es) differ from ${base}` : `all output hashes match ${base}`)
  if (diffs) process.exit(1)
}
