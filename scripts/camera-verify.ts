/**
 * Follow-camera transition comparison in headless Chrome (wall clock).
 *
 * Writes the large architecture story twice, `story.cameraTransition` default ("spring") and
 * "continuous", then drives rapid → → → ← ← through `step()` (mid-flight retargets) while an
 * in-page rAF tracer records the `.si-canvas` transform, the goal, Motion's velocity estimate
 * (`camera().velocity`) and the analytic sample (`camera().spring`) every frame. Reports, per
 * transition, the velocity just before / after each retarget against the largest change a
 * critically damped spring can make in that time (a restart from rest exceeds it), and checks for
 * continuous:
 *  - the analytic spring velocity carries through every in-flight retarget;
 *  - it settles exactly on the pure goal; a scrub / `#t=` / reduced motion halts it.
 * Usage: bun scripts/camera-verify.ts [outDir]   (the two HTML files stay there for inspection)
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { CAMERA, omegaOf, validate } from "../src/core/index.ts"
import { writeDiagram } from "../src/node/index.ts"
import { largeSpec } from "../test/fixtures/large.ts"
import { killAll, session } from "./cdp.ts"

setTimeout(() => {
  console.error("FAIL camera-verify: deadline (5 min) exceeded")
  killAll()
  process.exit(1)
}, 5 * 60_000).unref()

const D = process.argv[2] ? path.resolve(process.argv[2]) : fs.mkdtempSync(path.join(os.tmpdir(), "storyink-camera-"))
fs.mkdirSync(D, { recursive: true })
// The large 25-node fixture with a zigzag story: every beat focuses the opposite end of the
// diagram, so each → / ← moves the follow camera (and rapid presses retarget it mid-flight).
const base = largeSpec()
const zig = ["n0", "n24", "n4", "n20", "n2", "n22", "n0", "n24"]
const spec = validate({
  ...base,
  title: "Zigzag follow camera",
  story: { steps: [{ reveal: base.nodes.map((n) => n.id), caption: "The whole system" }, ...zig.map((id, i) => ({ at: "+0.1", focus: id, highlight: [id], caption: `Look at ${id} (${i + 1})` }))] },
}).spec!
const files = {
  spring: path.join(D, "camera-spring.html"),
  continuous: path.join(D, "camera-continuous.html"),
}
writeDiagram(spec, { html: files.spring })
writeDiagram({ ...spec, story: { ...(spec.story as object), cameraTransition: "continuous" } } as typeof spec, { html: files.continuous })

let fail = 0
const check = (ok: boolean, msg: string) => {
  if (!ok) fail++
  console.log(`${ok ? "pass" : "FAIL"} ${msg}`)
}
type S = Awaited<ReturnType<typeof session>>
type F = { mv: { k: number; x: number; y: number }; g: string; st: number; t: number; k: number; x: number; y: number; sp: null | { pos: { x: number; y: number; k: number }; vel: { x: number; y: number; k: number } } }

const TRACE = `(()=>{window.__trace=[];const cv=document.querySelector(".si-canvas");const f=()=>{const m=new DOMMatrix(getComputedStyle(cv).transform);const c=window.__storyink.camera();window.__trace.push({t:performance.now()/1000,k:m.a,x:m.e,y:m.f,sp:c.spring,mv:c.velocity,g:c.goal.x+","+c.goal.y+","+c.goal.k,st:c.step});if(window.__trace.length<2000)requestAnimationFrame(f)};requestAnimationFrame(f);return 1})()`

async function run(s: S, which: keyof typeof files) {
  const tag = `[${which}]`
  await s.go(`file://${files[which]}`)
  await s.ev(`localStorage.clear()`)
  await s.ev("location.reload()")
  await Bun.sleep(1400)
  // Leave the gate and land settled on beat 2 so the camera is following.
  // (The gate ignores moveTo; step() leaves it.) Then settle on beat 2.
  await s.ev(`window.__storyink.step(1).then(() => 1)`)
  await s.ev(`window.__storyink.step(1).then(() => 1)`)
  await Bun.sleep(600)
  check((await s.ev(`window.__storyink.camera().transition`)) === which, `${tag} camera().transition = ${which}`)
  await s.ev(TRACE)
  await Bun.sleep(100)
  const marks: number[] = []
  const press = async (k: string) => {
    marks.push(Number(await s.ev(`performance.now()/1000`)))
    // step() is the → / ← path (armed follow, animated beat move).
    await s.ev(`void window.__storyink.step(${k === "ArrowLeft" ? -1 : 1}), 1`)
  }
  // Rapid → → → then ← ← (reversal), each faster than a camera move settles (~1.3 s).
  for (const k of ["ArrowRight", "ArrowRight", "ArrowRight", "ArrowLeft", "ArrowLeft"]) {
    await press(k)
    await Bun.sleep(350)
  }
  await Bun.sleep(4500)
  const tr = JSON.parse(await s.ev(`JSON.stringify(window.__trace)`)) as F[]
  const goals = tr.filter((f, i, a) => !i || f.g !== a[i - 1].g)
  console.log(`  ${tag} goal changes: ${goals.map((f) => `${(f.t - marks[0]).toFixed(2)}s step ${f.st} → ${f.g}${f.sp ? " (in flight)" : ""}`).join("; ")}`)
  const moved = tr.some((f) => Math.abs(f.x - tr[0].x) > 20 || Math.abs(f.y - tr[0].y) > 20)
  check(moved, `${tag} camera moved during the rapid presses (${tr.length} frames)`)
  // At each retarget (goal change while moving): Motion's displayed-velocity estimate just before
  // and just after. A restart from rest shows as a drop to ~0 / a jump bigger than the spring's
  // own acceleration allows.
  const w = omegaOf(CAMERA.spring.visualDuration)
  const rt = tr
    .map((f, i) => ({ f, p: tr[i - 1], n: tr[i + 2] }))
    .filter(({ f, p, n }) => p && n && f.g !== p.g && Math.hypot(p.mv.x, p.mv.y) > 50)
    .map(({ p, n }) => {
      const before = Math.hypot(p.mv.x, p.mv.y)
      const after = Math.hypot(n.mv.x, n.mv.y)
      const dt = n.t - p.t
      // The largest |Δv| a critically damped spring can make over dt: (ω²·span + 2ω·|v|)·dt.
      const allowed = (w * w * 700 + 2 * w * before) * dt
      return { before, after, dv: Math.hypot(n.mv.x - p.mv.x, n.mv.y - p.mv.y), allowed, dt }
    })
  console.log(`  ${tag} retargets while moving (Motion velocity estimate, px/s): ${rt.map((d) => `${d.before.toFixed(0)}→${d.after.toFixed(0)} (|Δv| ${d.dv.toFixed(0)} ≤ ${d.allowed.toFixed(0)}?)`).join("; ") || "none"}`)
  const last = tr[tr.length - 1]
  const goal = JSON.parse(await s.ev(`JSON.stringify(window.__storyink.camera().goal)`)) as { k: number; x: number; y: number }
  check(Math.abs(last.x - goal.x) < 0.5 && Math.abs(last.y - goal.y) < 0.5 && Math.abs(last.k - goal.k) < 1e-3, `${tag} settles on the pure goal (${last.x.toFixed(2)},${last.y.toFixed(2)} vs ${goal.x},${goal.y})`)
  if (which === "continuous") {
    // Analytic samples: compare each frame's sampled velocity with its neighbour's; a retarget
    // that dropped velocity would show a full-speed step in one frame.
    const sp = tr.filter((f) => f.sp)
    let worst = 0
    for (let i = 1; i < sp.length; i++) {
      const a = sp[i - 1].sp!.vel
      const b = sp[i].sp!.vel
      const dt = Math.max(1e-3, sp[i].t - sp[i - 1].t)
      worst = Math.max(worst, Math.hypot(b.x - a.x, b.y - a.y) / dt)
    }
    const peakV = Math.max(...sp.map((f) => Math.hypot(f.sp!.vel.x, f.sp!.vel.y)))
    console.log(`  ${tag} analytic: ${sp.length} spring frames, peak speed ${peakV.toFixed(0)} px/s, peak |dv/dt| ${worst.toFixed(0)} px/s²`)
    // At each in-flight retarget frame: the sampled velocity just before vs just after.
    const at = tr.map((f, i) => ({ f, p: tr[i - 1] })).filter(({ f, p }) => p && f.g !== p.g && f.sp && p.sp)
    const dv = at.map(({ f, p }) => ({ before: Math.hypot(p.sp!.vel.x, p.sp!.vel.y), after: Math.hypot(f.sp!.vel.x, f.sp!.vel.y), dt: f.t - p.t }))
    console.log(`  ${tag} analytic in-flight retargets: ${dv.map((d) => `${d.before.toFixed(0)}→${d.after.toFixed(0)} px/s over ${(d.dt * 1000).toFixed(0)} ms`).join("; ")}`)
    const ok = dv.filter((d) => d.before > 50).every((d) => Math.abs(d.after - d.before) <= (w * w * 700 + 2 * w * d.before) * d.dt + 1)
    check(dv.filter((d) => d.before > 50).length >= 2 && ok, `${tag} analytic velocity carries through ${dv.length} in-flight retarget(s) (|Δv| within the spring's own acceleration)`)
    check(rt.length >= 2 && rt.every((d) => d.dv <= d.allowed * 1.5 + 50), `${tag} displayed velocity continuous at ${rt.length} retarget(s)`)
    check(sp.length > 10, `${tag} the continuous spring drove the camera`)
    // A from-rest restart at peak speed would need |Δv| ≈ peakV within one frame (≈ peakV·60 px/s²).
    const amax = w * w * 700 + 2 * w * peakV
    check(worst <= amax, `${tag} analytic |dv/dt| bounded by the spring (${worst.toFixed(0)} ≤ ${amax.toFixed(0)} px/s²)`)
    check(!(await s.ev(`window.__storyink.camera().spring`)), `${tag} spring cleared once settled`)
    // Halts: a scrub-like setTime mid-flight drops velocity and stops the spring.
    let mid = false
    for (let i = 0; i < 8 && !mid; i++) {
      await s.ev(`void window.__storyink.step(${i % 2 ? -1 : 1}), 1`)
      await Bun.sleep(120)
      mid = await s.ev(`!!window.__storyink.camera().spring`)
    }
    await s.ev(`window.__storyink.setTime(window.__storyink.state().t)`)
    const after = await s.ev(`window.__storyink.camera().spring`)
    check(mid === true && !after, `${tag} setTime (seek) halts the spring (mid=${mid}, after=${JSON.stringify(after)})`)
    // A settled move mid-flight (the hash / snapshot path): spring gone, camera = the pure goal.
    await s.ev(`void window.__storyink.step(1), 1`)
    await Bun.sleep(120)
    const mid2 = await s.ev(`!!window.__storyink.camera().spring`)
    await s.ev(`window.__storyink.moveTo({ beat: 3 }, { animate: false }).then(() => 1)`)
    await Bun.sleep(300)
    const h = JSON.parse(await s.ev(`JSON.stringify(window.__storyink.camera())`))
    check(mid2 === true && !h.spring && h.x === h.goal.x && h.y === h.goal.y && h.k === h.goal.k, `${tag} settled moveTo mid-flight halts and places the pure camera (${h.x},${h.y} = goal ${h.goal.x},${h.goal.y})`)
    // Reduced motion: every follow move is instant, the spring never runs.
    await s.go(`file://${files[which]}#motion=reduced`)
    await s.ev(`location.reload()`)
    await Bun.sleep(1400)
    let ran = false
    for (let i = 0; i < 3; i++) {
      await s.ev(`void window.__storyink.step(1), 1`)
      for (let j = 0; j < 6; j++) {
        await Bun.sleep(50)
        ran ||= await s.ev(`!!window.__storyink.camera().spring`)
      }
    }
    check(!ran, `${tag} reduced motion: the spring never runs (instant settled moves)`)
  }
  return rt
}

const s = await session(["--force-prefers-no-reduced-motion"], { width: 1280, height: 720 })
try {
  const a = await run(s, "spring")
  const b = await run(s, "continuous")
  const worst = (r: typeof a) => Math.max(0, ...r.map((d) => d.dv / Math.max(1, d.allowed)))
  console.log(`\nworst retarget |Δv| / spring-allowed (≤ 1 is continuous): spring ${worst(a).toFixed(2)}  continuous ${worst(b).toFixed(2)}`)
  console.log(`HTML for side-by-side inspection:\n  ${files.spring}\n  ${files.continuous}`)
} finally {
  s.close()
}
if (fail) {
  console.error(`FAIL camera-verify: ${fail} check(s)`)
  process.exit(1)
}
console.log("camera-verify: all checks passed")
process.exit(0)
