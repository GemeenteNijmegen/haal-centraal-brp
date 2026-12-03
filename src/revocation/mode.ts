/**
 * Feature flag for the certificate revocation check (CRL).
 *
 * - `off`: nothing happens (no parsing, no DynamoDB calls, no metrics, fetch lambda is a no-op)
 * - `log-only`: the check runs and logs/emits metrics, but never blocks a request
 * - `enforce`: revoked / unverifiable certificates are rejected with a 403
 */
export type RevocationMode = 'off' | 'log-only' | 'enforce';

export const REVOCATION_MODES: RevocationMode[] = ['off', 'log-only', 'enforce'];

/**
 * Parse a mode string. Anything unknown (or missing) is treated as `off`, so a misconfiguration
 * can never switch on blocking behaviour by accident.
 * @param value raw value (e.g. from an environment variable)
 * @returns A valid revocation mode
 */
export function parseRevocationMode(value?: string): RevocationMode {
  return REVOCATION_MODES.find(mode => mode === value) ?? 'off';
}
