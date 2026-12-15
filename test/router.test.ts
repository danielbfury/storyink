import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { BoxIndex, Router } from "../src/core/layout/route.ts"
import type { Box } from "../src/core/scene.ts"
import { routerCases } from "./router-cases.ts"

// Routes captured from the 0.6.0 router (before the occupancy cache / spatial index).
const golden = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "fixtures/router/baseline-0.6.0.json"), "utf8")) as Record<string, unknown>

describe("router parity", () => {
  for (const c of routerCases())
    test(`${c.name}: identical routes to 0.6.0`, () => {
      const r = new Router(c.obstacles, { margin: 8, stub: 14, bend: 28 })
      if (c.avoid) r.avoid(c.avoid)
      expect(c.routes.map((q) => r.route(q))).toEqual(golden[c.name] as never)
    })

  test("a fresh router per obstacle set: no state leaks between instances", () => {
    const [a, b] = routerCases().filter((c) => c.name === "grid-sequential" || c.name === "random-field")
    // Interleave two routers; each must match its own golden.
    const ra = new Router(a.obstacles, { margin: 8, stub: 14, bend: 28 })
    const rb = new Router(b.obstacles, { margin: 8, stub: 14, bend: 28 })
    if (a.avoid) ra.avoid(a.avoid)
    const outA: unknown[] = []
    const outB: unknown[] = []
    for (let i = 0; i < Math.max(a.routes.length, b.routes.length); i++) {
      if (a.routes[i]) outA.push(ra.route(a.routes[i]))
      if (b.routes[i]) outB.push(rb.route(b.routes[i]))
    }
    expect(outA).toEqual(golden[a.name] as never)
    expect(outB).toEqual(golden[b.name] as never)
  })
})

describe("BoxIndex", () => {
  const naive = (boxes: Box[], x: number, y: number) => boxes.some((b) => x > b.x + 0.01 && x < b.x + b.w - 0.01 && y > b.y + 0.01 && y < b.y + b.h - 0.01)

  test("matches the linear scan, including boundaries and the 0.01 tolerance", () => {
    for (const c of routerCases()) {
      const ix = new BoxIndex(c.obstacles)
      const pts: [number, number][] = []
      for (const b of c.obstacles)
        for (const dx of [-0.02, -0.01, -0.005, 0, 0.005, 0.01, 0.011, 0.02])
          for (const [x, y] of [
            [b.x + dx, b.y + b.h / 2],
            [b.x + b.w + dx, b.y + b.h / 2],
            [b.x + b.w / 2, b.y + dx],
            [b.x + b.w / 2, b.y + b.h + dx],
            [b.x + dx, b.y + dx],
          ])
            pts.push([x, y])
      for (let i = 0; i < 400; i++) pts.push([((i * 37) % 1700) - 50 + i / 7, ((i * 53) % 1100) - 50 + i / 11])
      pts.push([NaN, 0], [0, NaN], [Infinity, 0], [-Infinity, -Infinity])
      for (const [x, y] of pts) expect([x, y, ix.inside(x, y)]).toEqual([x, y, naive(c.obstacles, x, y)])
    }
  })

  test("empty and degenerate boxes", () => {
    expect(new BoxIndex([]).inside(0, 0)).toBe(false)
    const zero = [{ x: 5, y: 5, w: 0, h: 0 }]
    expect(new BoxIndex(zero).inside(5, 5)).toBe(false)
    const tiny = [{ x: 0, y: 0, w: 0.03, h: 0.03 }]
    expect(new BoxIndex(tiny).inside(0.015, 0.015)).toBe(naive(tiny, 0.015, 0.015))
  })
})
