/** Router scenarios shared by test/router.test.ts and its golden (captured from the 0.6.0 router). */
import type { Box, Pt } from "../src/core/scene.ts"
import type { Dir, RouteRequest } from "../src/core/layout/route.ts"

export interface RouterCase {
  name: string
  obstacles: Box[]
  avoid?: Pt[][]
  routes: RouteRequest[]
}

/** Deterministic LCG so the cases never change. */
function rng(seed: number) {
  let s = seed >>> 0
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32)
}

function gridBoxes(cols: number, rows: number, w = 120, h = 56, gx = 60, gy = 70): Box[] {
  const out: Box[] = []
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) out.push({ x: c * (w + gx), y: r * (h + gy), w, h })
  return out
}

const req = (from: Pt, fromDir: Dir, to: Pt, toDir: Dir): RouteRequest => ({ from, fromDir, to, toDir })

export function routerCases(): RouterCase[] {
  const cases: RouterCase[] = []
  cases.push({ name: "empty", obstacles: [], routes: [req({ x: 0, y: 0 }, 0, { x: 200, y: 80 }, 0), req({ x: 10, y: 10 }, 1, { x: 10, y: 300 }, 1)] })
  const g = gridBoxes(4, 3)
  const port = (b: Box, side: "r" | "l" | "t" | "b"): Pt =>
    side === "r" ? { x: b.x + b.w, y: b.y + b.h / 2 } : side === "l" ? { x: b.x, y: b.y + b.h / 2 } : side === "t" ? { x: b.x + b.w / 2, y: b.y } : { x: b.x + b.w / 2, y: b.y + b.h }
  // Shared corridors: later routes pay for reusing earlier wires.
  cases.push({
    name: "grid-sequential",
    obstacles: g,
    avoid: [[{ x: -20, y: -20 }, { x: 700, y: -20 }, { x: 700, y: 400 }, { x: -20, y: 400 }, { x: -20, y: -20 }]],
    routes: [
      req(port(g[0], "b"), 1, port(g[8], "t"), 1),
      req(port(g[0], "r"), 0, port(g[11], "l"), 0),
      req(port(g[1], "b"), 1, port(g[10], "t"), 1),
      req(port(g[3], "b"), 1, port(g[8], "r"), 2),
      req(port(g[5], "t"), 3, port(g[2], "b"), 3),
      req(port(g[9], "l"), 2, port(g[4], "r"), 0),
    ],
  })
  // Fully enclosed target: no path, the fallback elbow is used.
  cases.push({
    name: "unreachable",
    obstacles: [{ x: 0, y: 0, w: 40, h: 40 }, { x: 200, y: 0, w: 300, h: 20 }, { x: 200, y: 180, w: 300, h: 20 }, { x: 200, y: 0, w: 20, h: 200 }, { x: 480, y: 0, w: 20, h: 200 }],
    routes: [req({ x: 40, y: 20 }, 0, { x: 350, y: 100 }, 0)],
  })
  // Ports exactly on inflated boundaries, epsilon-close coordinates, stubs inside obstacles.
  cases.push({
    name: "edges-and-epsilon",
    obstacles: [{ x: 0, y: 0, w: 100, h: 50 }, { x: 100.005, y: 0, w: 100, h: 50 }, { x: 50, y: 120, w: 100, h: 50 }, { x: 49.995, y: 240, w: 100.01, h: 50 }],
    routes: [
      req({ x: 50, y: 50 }, 1, { x: 100, y: 120 }, 1),
      req({ x: 100, y: 25 }, 0, { x: 100.005, y: 25 }, 0),
      req({ x: 150.004, y: 50 }, 1, { x: 99.996, y: 240 }, 1),
      req({ x: 0, y: 25 }, 2, { x: 50, y: 290 }, 3),
    ],
  })
  // Overlapping and nested obstacles (containers are not obstacles, but leaves may touch).
  cases.push({
    name: "overlapping",
    obstacles: [{ x: 0, y: 0, w: 200, h: 100 }, { x: 150, y: 50, w: 200, h: 100 }, { x: 60, y: 20, w: 40, h: 40 }, { x: 400, y: 0, w: 10, h: 300 }],
    routes: [req({ x: 0, y: 50 }, 2, { x: 420, y: 150 }, 2), req({ x: 100, y: 100 }, 1, { x: 405, y: 300 }, 3)],
  })
  // Random dense field (deterministic), many routes.
  const r = rng(42)
  const field: Box[] = []
  for (let i = 0; i < 60; i++) field.push({ x: Math.round(r() * 1600 * 100) / 100, y: Math.round(r() * 1000 * 100) / 100, w: 40 + Math.round(r() * 120), h: 30 + Math.round(r() * 50) })
  const routes: RouteRequest[] = []
  for (let i = 0; i < 25; i++) {
    const a = field[Math.floor(r() * field.length)]
    const b = field[Math.floor(r() * field.length)]
    routes.push(req(port(a, "b"), 1, port(b, "t"), 1))
  }
  cases.push({ name: "random-field", obstacles: field, routes })
  return cases
}
