// Opt-in file logger keyed on PI_SAP_AICORE_DEBUG_LOG.
// Silent no-op when the env var is unset. Never throws — logging must never
// break the extension. clientsecret and any BTP creds are the caller's job to
// redact before passing strings in.

import { appendFileSync } from "node:fs";

const LOG_PATH = process.env.PI_SAP_AICORE_DEBUG_LOG;

/**
 * Append one line to the debug log file if PI_SAP_AICORE_DEBUG_LOG is set.
 * Format: `<ISO-timestamp> [sap-ai-core] <message>`.
 *
 * Errors (bad path, permission denied, disk full) are swallowed silently —
 * this is a debug channel, not a critical path.
 */
export function log(message: string): void {
  if (!LOG_PATH) return;
  const line = `${new Date().toISOString()} [sap-ai-core] ${message}\n`;
  try {
    appendFileSync(LOG_PATH, line);
  } catch {
    // debug log is best-effort; never surface I/O errors to the caller
  }
}

/** True when debug logging is enabled. Useful to gate expensive formatting. */
export function isDebug(): boolean {
  return Boolean(LOG_PATH);
}
