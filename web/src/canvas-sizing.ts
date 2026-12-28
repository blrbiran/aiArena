export interface CanvasBackingSize {
  readonly cssWidth: number;
  readonly cssHeight: number;
  readonly devicePixelRatio: number;
  readonly width: number;
  readonly height: number;
}

export interface ResizableCanvas {
  width: number;
  height: number;
}

/**
 * Derive square backing-store pixel dimensions from the canvas CSS layout box
 * and a uniform device pixel ratio. The CSS box is square (aspect-ratio: 1/1);
 * taking the limiting CSS side before rounding guarantees fractional layout
 * sizes can never skew the backing aspect ratio.
 */
export function computeCanvasBackingSize(
  cssWidth: number,
  cssHeight: number,
  devicePixelRatio: number,
): CanvasBackingSize {
  const safeCssWidth = Number.isFinite(cssWidth)
    ? Math.max(0, cssWidth)
    : 0;
  const safeCssHeight = Number.isFinite(cssHeight)
    ? Math.max(0, cssHeight)
    : 0;
  const safeDpr =
    Number.isFinite(devicePixelRatio) && devicePixelRatio > 0
      ? devicePixelRatio
      : 1;
  const cssSide =
    safeCssWidth > 0 && safeCssHeight > 0
      ? Math.min(safeCssWidth, safeCssHeight)
      : Math.max(safeCssWidth, safeCssHeight);
  const side = Math.max(1, Math.round(cssSide * safeDpr));
  return {
    cssWidth: safeCssWidth,
    cssHeight: safeCssHeight,
    devicePixelRatio: safeDpr,
    width: side,
    height: side,
  };
}

/**
 * Sync the canvas backing store to its CSS layout box. Assigning width/height
 * resets the 2D context, so only touch them when integer pixel dimensions
 * actually change. Returns true when the backing store was resized.
 */
export function syncCanvasBackingStore(
  canvas: ResizableCanvas,
  cssWidth: number,
  cssHeight: number,
  devicePixelRatio: number,
): boolean {
  const size = computeCanvasBackingSize(cssWidth, cssHeight, devicePixelRatio);
  if (canvas.width === size.width && canvas.height === size.height) {
    return false;
  }
  canvas.width = size.width;
  canvas.height = size.height;
  return true;
}
