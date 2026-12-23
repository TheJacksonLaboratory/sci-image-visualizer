import { ToolOverlayCanvas } from './tool-overlay';

/**
 * Draw a tool's reach around the pointer on its overlay: a dashed red circle of `screenRadius`
 * CSS px centred on `at` (overlay-local CSS px). Clears the overlay first; draws nothing without
 * a position or a positive radius. Shared by the brush (its diameter) and the vertex eraser (its
 * radius).
 */
export function drawRadiusCursor(
  overlay: ToolOverlayCanvas,
  at: { x: number; y: number } | null,
  screenRadius: number,
): void {
  const ctx = overlay.context();
  if (!ctx) return;
  ctx.clearRect(0, 0, overlay.cssWidth, overlay.cssHeight);
  if (!at || !Number.isFinite(screenRadius) || screenRadius <= 0) return;
  ctx.save();
  ctx.strokeStyle = 'rgba(255, 80, 80, 0.9)';
  ctx.lineWidth = 1.5;
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  ctx.arc(at.x, at.y, screenRadius, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}
