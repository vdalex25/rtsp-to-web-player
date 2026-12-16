/**
 * Creates a debug logger that logs only when debug is truthy.
 * @param debug - false: no log; true: log with timestamp; 'trace': console.trace
 */
export function createDebugLogger(
  debug: boolean | 'trace'
): (...args: unknown[]) => void {
  return (...args: unknown[]) => {
    if (!debug) return;
    if (debug === 'trace') {
      console.trace(...args);
    } else {
      const d = new Date();
      console.log(
        d.toLocaleTimeString() + `.${d.getMilliseconds()}`,
        ...args
      );
    }
  };
}
