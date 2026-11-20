// Renderer errors for the diagnostic log. A crashed interface is otherwise only
// an empty window, with nothing in the log to say why.
const MAX_FIELD = 4_000;
const REPEAT_WINDOW_MS = 5_000;
const MAX_REPORTS = 100;
// Chromium warns about this on every start; it is not an app error.
const IGNORED = [/frame-ancestors' is ignored when delivered via a <meta> element/];

const text = (value, maximum = MAX_FIELD) => (typeof value === "string" ? value.slice(0, maximum) : undefined);

/** The fields of a renderer report that are safe and small enough to log. */
export function rendererErrorRecord(report) {
  return {
    kind: text(report?.kind, 40) ?? "error",
    message: text(report?.message) ?? "Unknown renderer error",
    stack: text(report?.stack),
    componentStack: text(report?.componentStack),
    source: text(report?.source, 500),
    line: Number.isFinite(report?.line) ? report.line : undefined,
  };
}

/**
 * Decide which reports to write: ignored noise, repeats of the same message
 * within a few seconds and anything past a per-run budget are dropped, so an
 * error inside a playback loop cannot flood the log.
 */
export function createRendererErrorFilter({ now = () => Date.now() } = {}) {
  const lastSeen = new Map();
  let written = 0;
  return (record) => {
    if (IGNORED.some((pattern) => pattern.test(record.message))) return false;
    if (written >= MAX_REPORTS) return false;
    const time = now();
    const previous = lastSeen.get(record.message);
    lastSeen.set(record.message, time);
    if (previous !== undefined && time - previous < REPEAT_WINDOW_MS) return false;
    written += 1;
    return true;
  };
}
