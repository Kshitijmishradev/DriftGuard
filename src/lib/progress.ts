/**
 * Formatting helpers for the worker's progress output.
 *
 * The worker is a foreground process you watch, and the slow part —
 * semantic checks — is one model call per endpoint/page pair. Without
 * per-step output it prints a start line, goes silent for minutes, then
 * prints a summary, which is indistinguishable from being hung. These
 * exist so each unit of work announces itself and reports how long it
 * took.
 */

/** Human-readable duration: "820ms", "4.1s", "2m 03s". */
export function elapsed(startedAtMs: number, nowMs = Date.now()): string {
  const ms = Math.max(0, nowMs - startedAtMs);
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

/** "  3/10" — right-aligned so the column stays put as the count grows. */
export function counter(index: number, total: number): string {
  const width = String(total).length;
  return `${String(index).padStart(width)}/${total}`;
}

/** Pads a method for column alignment: "GET   ", "DELETE". */
export function method(value: string): string {
  return value.toUpperCase().padEnd(6);
}

/** Trims a long path so lines stay scannable, keeping the tail (the distinctive part). */
export function truncate(value: string, max = 46): string {
  return value.length <= max ? value : `…${value.slice(-(max - 1))}`;
}
