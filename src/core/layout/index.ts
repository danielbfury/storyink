import type { Scene } from "../scene.ts"
import { isSequence, type Spec } from "../spec.ts"
import { compileStory, polyLength } from "../story/compile.ts"
import { applyChanges } from "./delta.ts"
import { layoutGraph } from "./graph.ts"
import { flattenPath } from "./paths.ts"
import { layoutSequence } from "./sequence.ts"
import { countCompile, countLayout } from "./stats.ts"

/** Pure, deterministic layout of a validated spec into absolute geometry. */
export function layout(spec: Spec): Scene {
  const scene = isSequence(spec) ? layoutSequence(spec) : layoutGraph(spec)
  countLayout()
  measureEdges(scene)
  applyChanges(scene, spec)
  return finishLayout(scene, spec)
}

/** Length of the drawn (rounded) wire, for draw-on dashes. */
function measureEdges(scene: Scene) {
  for (const e of scene.edges) e.length = Math.round(polyLength(flattenPath(e.d)) * 100) / 100
}

/** Embedded hunks and the compiled timeline (after geometry, lengths and change fields). */
function finishLayout(scene: Scene, spec: Spec): Scene {
  // Embedded hunks ride along for the HTML viewer's drawer (only when present).
  if (spec.changes?.files?.length) scene.changes = spec.changes
  if (spec.story !== undefined) {
    countCompile()
    const { timeline } = compileStory(scene, spec)
    if (timeline) scene.timeline = timeline
  }
  return scene
}

/**
 * Finish the geometry `validate` already laid out for its story check (change fields applied,
 * no lengths / timeline yet) into the same scene `layout(spec)` returns. Internal: the base
 * must come from `validateLaidOut` on this very spec.
 */
export function layoutFrom(base: Scene, spec: Spec): Scene {
  measureEdges(base)
  return finishLayout(base, spec)
}

export { layoutGraph, layoutSequence }
export { elbowPath, elbowPathV, flattenPath, roundedPolyline, wirePath } from "./paths.ts"
export { textWidth, wrap } from "./measure.ts"
