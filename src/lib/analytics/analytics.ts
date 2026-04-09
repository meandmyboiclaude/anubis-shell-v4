/**
 * Renderer-side local logging helpers.
 *
 * Phase 4.1 strip: the PostHog-backed analytics pipeline has been removed.
 * These helpers are now pure console-logging no-ops, kept only so existing
 * call sites compile without churn. Nothing here transmits data externally.
 */

/** No-op. Previously fired a named event to the main-process PostHog client. */
export function capture(_event: string, _properties?: Record<string, unknown>): void {
  // intentional no-op
}

/** No-op. Previously captured an exception to PostHog error tracking. */
export function captureException(_error: Error, _properties?: Record<string, unknown>): void {
  // intentional no-op
}

/**
 * Log an error label + message to the devtools console. Previously also
 * forwarded to PostHog; now purely local.
 *
 * @returns The extracted error message string (for use in UI state).
 */
export function reportError(
  label: string,
  err: unknown,
  _context?: Record<string, unknown>,
): string {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[${label}]`, err);
  return message;
}
