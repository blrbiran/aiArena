import type { ArenaFrame } from "./arena-frame.ts";
import { drawFallbackArena } from "./fallback-renderer.ts";

type ArenaRendererModule = {
  readonly drawArena?: (
    canvas: HTMLCanvasElement,
    frame: ArenaFrame,
  ) => void;
};

// The real renderer is delivered by its own concurrent slice. Optional eager
// glob keeps this worktree buildable until web/src/arena-canvas.ts lands, and
// automatically switches to the real renderer when it is present.
const rendererModules = import.meta.glob<ArenaRendererModule>(
  "./arena-canvas.ts",
  { eager: true },
);
const realDrawArena = rendererModules["./arena-canvas.ts"]?.drawArena;

export const hasRealArenaRenderer = typeof realDrawArena === "function";

export function drawArena(canvas: HTMLCanvasElement, frame: ArenaFrame): void {
  if (typeof realDrawArena === "function") {
    realDrawArena(canvas, frame);
    return;
  }
  drawFallbackArena(canvas, frame);
}
