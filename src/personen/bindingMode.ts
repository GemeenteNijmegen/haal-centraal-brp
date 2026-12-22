/**
 * Feature flag for the certificate-to-API-key binding check.
 *
 * - `off`: the check is skipped entirely
 * - `log-only` (default): mismatches are logged and measured, requests are never blocked
 * - `enforce`: a mismatch is rejected with a 403
 */
export type CertBindingMode = 'off' | 'log-only' | 'enforce';

export const CERT_BINDING_MODES: CertBindingMode[] = ['off', 'log-only', 'enforce'];

/**
 * Parse a mode string. Anything unknown (or missing) is treated as `log-only`, which is the
 * behaviour before this flag existed. A misconfiguration can never switch on blocking by accident.
 * @param value raw value (e.g. from an environment variable)
 * @returns A valid binding mode
 */
export function parseCertBindingMode(value?: string): CertBindingMode {
  return CERT_BINDING_MODES.find(mode => mode === value) ?? 'log-only';
}
