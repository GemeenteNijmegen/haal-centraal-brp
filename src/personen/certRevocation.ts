import { Logger } from '@aws-lambda-powertools/logger';
import { CloudWatchClient, PutMetricDataCommand, StandardUnit } from '@aws-sdk/client-cloudwatch';
import { DynamoDBClient, GetItemCommand } from '@aws-sdk/client-dynamodb';
import type * as X509Module from '@peculiar/x509';
import { parseRevocationMode, RevocationMode } from '../revocation/mode';
import type * as CommonModule from '../revocation/revocationCommon';

const cloudwatch = new CloudWatchClient({ region: 'eu-central-1' });
const dynamodb = new DynamoDBClient();
const logger = new Logger({ serviceName: 'HaalCentraal' });

/**
 * Outcome of a revocation check:
 * - `off`: feature flag is off, nothing was checked
 * - `missing-cert`: no client certificate on the event (devMode / execute-api), nothing to check
 * - `no-crl`: certificate has no (fetchable) CRL distribution point, only the binding check applies
 * - `good`: certificate is on a valid CRL and not revoked
 * - `revoked`: certificate is on the CRL
 * - `unknown`: certificate has a CRL but the fetch lambda has not (yet) produced a status
 * - `stale`: status exists, but the CRL nextUpdate has passed (source unreachable for too long)
 * - `error`: certificate could not be parsed or the lookup failed
 */
export type RevocationOutcome = 'off' | 'missing-cert' | 'no-crl' | 'good' | 'revoked' | 'unknown' | 'stale' | 'error';

export interface RevocationCheckResult {
  /** Whether the request may continue (always true in `off` and `log-only` mode) */
  allowed: boolean;
  outcome: RevocationOutcome;
}

interface RevocationCheckArgs {
  clientCertPem?: string;
  profileName: string;
  apiKeyId: string;
  /** Overrides the REVOCATION_MODE environment variable (used in tests) */
  mode?: RevocationMode;
}

const PASS_OUTCOMES: RevocationOutcome[] = ['off', 'missing-cert', 'no-crl', 'good'];

/**
 * Check whether the client certificate has been revoked, using the status that the daily CRL fetch
 * lambda stored in DynamoDB (a local key lookup, no external call in the request path).
 *
 * Failure behaviour (mode `enforce`):
 * - certificate is revoked -> reject (fail-closed)
 * - CRL source unreachable but the last CRL is still within nextUpdate -> allow (cached status, alarm by fetch lambda)
 * - CRL expired or no status at all for a certificate that has a CRL -> reject (fail-closed, persoonsgegevens)
 *
 * In mode `log-only` the same outcomes are logged and emitted as metrics, but the request is never blocked.
 * In mode `off` nothing happens. This function never throws.
 * @param args client certificate, profile name and api key id (for logging only)
 * @returns whether the request is allowed and the outcome
 */
export async function checkCertificateRevocation(args: RevocationCheckArgs): Promise<RevocationCheckResult> {
  const mode = args.mode ?? parseRevocationMode(process.env.REVOCATION_MODE);
  if (mode === 'off') {
    return { allowed: true, outcome: 'off' };
  }

  const outcome = await determineOutcome(args.clientCertPem);

  const logDetails = { application: args.profileName, apiKeyId: args.apiKeyId, outcome, mode };
  if (PASS_OUTCOMES.includes(outcome)) {
    // Debug only, so the check is visible in dev (debug logging) but silent in production.
    logger.debug('Certificate revocation check', logDetails);
  } else {
    logger.warn('Certificate revocation check', logDetails);
    await emitMetric(outcome === 'revoked' ? 'RevokedCertificatePresented' : 'RevocationCheckUnavailable', args.profileName);
  }

  const allowed = mode === 'log-only' || PASS_OUTCOMES.includes(outcome);
  return { allowed, outcome };
}

async function determineOutcome(clientCertPem?: string): Promise<RevocationOutcome> {
  if (!clientCertPem) {
    return 'missing-cert';
  }

  try {
    // Loaded lazily so that the x509 library is never loaded when the feature flag is off.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const common: typeof CommonModule = require('../revocation/revocationCommon');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { X509Certificate }: typeof X509Module = require('@peculiar/x509');

    const cert = new X509Certificate(clientCertPem);
    if (!common.hasFetchableCrl(cert)) {
      return 'no-crl';
    }

    const data = await dynamodb.send(new GetItemCommand({
      TableName: process.env.REVOCATION_TABLE_NAME!,
      Key: { id: { S: common.revocationKeyForCertificate(cert) } },
    }));

    if (!data.Item) {
      return 'unknown';
    }
    if (data.Item.status?.S === 'revoked') {
      return 'revoked';
    }
    const validUntil = Number(data.Item.validUntil?.N ?? 0);
    // A missing or non-numeric validUntil (NaN) can never be trusted: treat it as expired (fail-closed).
    if (data.Item.status?.S !== 'good' || !Number.isFinite(validUntil) || validUntil * 1000 < Date.now()) {
      return 'stale';
    }
    return 'good';
  } catch (error) {
    logger.error('Certificate revocation check failed', { error });
    return 'error';
  }
}

/**
 * Emit a CloudWatch metric. Emitted twice: with an Application dimension (for dashboards) and without
 * dimensions (for alarms, which only match the exact dimension set). Non-fatal.
 * @param metricName name of the metric
 * @param profileName application profile name
 */
async function emitMetric(metricName: string, profileName: string): Promise<void> {
  try {
    await cloudwatch.send(new PutMetricDataCommand({
      Namespace: 'CertificateRevocation',
      MetricData: [
        {
          MetricName: metricName,
          Dimensions: [{ Name: 'Application', Value: profileName.substring(0, 255) }],
          Value: 1,
          Unit: StandardUnit.Count,
          Timestamp: new Date(),
        },
        {
          MetricName: metricName,
          Value: 1,
          Unit: StandardUnit.Count,
          Timestamp: new Date(),
        },
      ],
    }));
  } catch (error) {
    logger.error('Error sending certificate revocation metric to CloudWatch', { error });
  }
}
