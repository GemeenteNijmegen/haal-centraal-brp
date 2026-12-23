import 'reflect-metadata';
import { Logger } from '@aws-lambda-powertools/logger';
import { CloudWatchClient, PutMetricDataCommand, StandardUnit } from '@aws-sdk/client-cloudwatch';
import { DynamoDBClient, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { X509Certificate, X509Crl } from '@peculiar/x509';
import { DAY_SECONDS } from '../utils/dateUtil';
import { parseRevocationMode } from './mode';
import {
  getCrlUrls,
  getIssuerCertUrls,
  isFetchableUrl,
  isLeafCertificate,
  parseCertificates,
  revocationKeyForCertificate,
  RevocationStatusItem,
} from './revocationCommon';

const s3client = new S3Client({ region: 'eu-central-1' });
const dynamodb = new DynamoDBClient();
const cloudwatch = new CloudWatchClient({ region: 'eu-central-1' });
const logger = new Logger({ serviceName: 'HaalCentraal' });

const FETCH_TIMEOUT_MS = 10_000;
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const ITEM_TTL_AFTER_VALID_UNTIL_SECONDS = 30 * DAY_SECONDS;

/**
 * Daily (and on certificate bucket changes) refresh of the revocation status of all leaf certificates
 * in the certificate bucket.
 *
 * For every leaf certificate the CRL URL is read from the certificate itself (CRL distribution point),
 * the CRL is fetched, its signature is verified with the issuer certificate (found via the authority
 * information access extension and authenticated by the leaf signature), and the status of the leaf is
 * stored in DynamoDB. Certificates without a CRL URL (self-signed/private) are skipped.
 *
 * When a CRL cannot be fetched or verified the previously stored status is left untouched: it stays
 * usable until the nextUpdate of the last good CRL and is rejected by the request check after that.
 */
export async function handler(event?: any): Promise<any> {
  logger.debug('Received event', { event: event ?? {} });
  const mode = parseRevocationMode(process.env.REVOCATION_MODE);
  if (mode === 'off') {
    logger.info('Revocation check is switched off, nothing to do.');
    return { statusCode: 200, body: JSON.stringify({ mode, message: 'disabled' }) };
  }

  const leaves = await getLeafCertificates();
  logger.info('Found leaf certificates with a CRL URL', { count: leaves.length });

  const crls = new Map<string, Promise<X509Crl>>();
  const issuers = new Map<string, Promise<X509Certificate>>();
  const verifiedCrls = new Map<string, Promise<boolean>>();

  let good = 0;
  let revoked = 0;
  let failed = 0;

  for (const leaf of leaves) {
    try {
      const status = await determineStatus(leaf, crls, issuers, verifiedCrls);
      await storeStatus(status);
      if (status.status === 'revoked') {
        revoked++;
        logger.error('Certificate is REVOKED according to its CRL', { subject: status.subject, crlUrl: status.crlUrl });
      } else {
        good++;
      }
    } catch (error) {
      failed++;
      logger.error('Unable to determine revocation status', { subject: leaf.subject, error });
    }
  }

  if (failed > 0) {
    await emitMetric('RevocationCheckUnavailable', failed);
  }

  logger.info('Revocation refresh done', { mode, good, revoked, failed });
  return { statusCode: 200, body: JSON.stringify({ mode, good, revoked, failed }) };
}

async function determineStatus(
  leaf: X509Certificate,
  crls: Map<string, Promise<X509Crl>>,
  issuers: Map<string, Promise<X509Certificate>>,
  verifiedCrls: Map<string, Promise<boolean>>,
): Promise<RevocationStatusItem> {
  const crlUrl = getCrlUrls(leaf)[0];
  const issuerUrl = getIssuerCertUrls(leaf)[0];
  if (!issuerUrl) {
    throw new Error('Certificate has a CRL but no issuer URL (authority information access), cannot verify the CRL signature');
  }

  const issuerCert = await cached(issuers, issuerUrl, async () => parseCertificate(await download(issuerUrl)));
  if (!await leaf.verify({ publicKey: issuerCert, signatureOnly: true })) {
    throw new Error(`Certificate was not signed by the issuer found at ${issuerUrl}`);
  }

  const crl = await cached(crls, crlUrl, async () => parseCrl(await download(crlUrl)));
  const verified = await cached(verifiedCrls, `${crlUrl}|${issuerUrl}`, async () => {
    return crl.issuer === issuerCert.subject && await crl.verify({ publicKey: issuerCert });
  });
  if (!verified) {
    throw new Error(`CRL signature or issuer verification failed for ${crlUrl}`);
  }

  const now = Date.now();
  if (!crl.nextUpdate || crl.nextUpdate.getTime() <= now) {
    throw new Error(`CRL ${crlUrl} has no nextUpdate or is already expired`);
  }

  const validUntil = Math.floor(crl.nextUpdate.getTime() / 1000);
  const entry = crl.findRevoked(leaf);
  return {
    id: revocationKeyForCertificate(leaf),
    status: entry ? 'revoked' : 'good',
    validUntil,
    checkedAt: Math.floor(now / 1000),
    crlUrl,
    subject: leaf.subject,
    revokedAt: entry ? Math.floor(entry.revocationDate.getTime() / 1000) : undefined,
    ttl: validUntil + ITEM_TTL_AFTER_VALID_UNTIL_SECONDS,
  };
}

function cached<T>(cache: Map<string, Promise<T>>, key: string, create: () => Promise<T>): Promise<T> {
  let value = cache.get(key);
  if (!value) {
    value = create();
    // A failed download stays cached for this run on purpose: every leaf on that URL reports the same failure.
    cache.set(key, value);
  }
  return value;
}

/**
 * Parse DER or PEM bytes into a certificate.
 * @param bytes downloaded content
 * @returns certificate
 */
export function parseCertificate(bytes: Uint8Array): X509Certificate {
  return new X509Certificate(isPem(bytes) ? Buffer.from(bytes).toString('utf-8') : bytes);
}

/**
 * Parse DER or PEM bytes into a CRL.
 * @param bytes downloaded content
 * @returns CRL
 */
export function parseCrl(bytes: Uint8Array): X509Crl {
  return new X509Crl(isPem(bytes) ? Buffer.from(bytes).toString('utf-8') : bytes);
}

function isPem(bytes: Uint8Array): boolean {
  return Buffer.from(bytes.subarray(0, 11)).toString('utf-8') === '-----BEGIN ';
}

/**
 * Download a (small) public file over http(s) with a timeout and a size limit.
 * Redirects are followed manually and every hop is checked against the URL allow rules.
 * @param url location
 * @returns the response body
 */
export async function download(url: string): Promise<Uint8Array> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isFetchableUrl(current)) {
      throw new Error(`URL is not allowed: ${current}`);
    }
    const response = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) {
        throw new Error(`Redirect without location from ${current}`);
      }
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok) {
      throw new Error(`Download of ${current} failed with status ${response.status}`);
    }
    const declared = Number(response.headers.get('content-length') ?? 0);
    if (declared > MAX_DOWNLOAD_BYTES) {
      throw new Error(`Download of ${current} is too large`);
    }
    const body = new Uint8Array(await response.arrayBuffer());
    if (body.byteLength > MAX_DOWNLOAD_BYTES) {
      throw new Error(`Download of ${current} is too large`);
    }
    return body;
  }
  throw new Error(`Too many redirects for ${url}`);
}

async function getLeafCertificates(): Promise<X509Certificate[]> {
  const bucket = process.env.CERT_BUCKET_NAME ?? '';
  const leaves: X509Certificate[] = [];
  let continuationToken: string | undefined;

  do {
    const list = await s3client.send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: continuationToken }));
    for (const object of list.Contents ?? []) {
      if (!object.Key) {
        continue;
      }
      try {
        const response = await s3client.send(new GetObjectCommand({ Bucket: bucket, Key: object.Key }));
        const content = await response.Body?.transformToString();
        for (const cert of parseCertificates(content ?? '')) {
          if (isLeafCertificate(cert) && getCrlUrls(cert).length > 0) {
            leaves.push(cert);
          }
        }
      } catch (error) {
        logger.error('Unable to read certificate from bucket', { key: object.Key, bucket, error });
      }
    }
    continuationToken = list.IsTruncated ? list.NextContinuationToken : undefined;
  } while (continuationToken);

  return leaves;
}

async function storeStatus(item: RevocationStatusItem): Promise<void> {
  await dynamodb.send(new PutItemCommand({
    TableName: process.env.REVOCATION_TABLE_NAME!,
    Item: {
      id: { S: item.id },
      status: { S: item.status },
      validUntil: { N: String(item.validUntil) },
      checkedAt: { N: String(item.checkedAt) },
      crlUrl: { S: item.crlUrl },
      subject: { S: item.subject },
      ttl: { N: String(item.ttl) },
      ...(item.revokedAt !== undefined ? { revokedAt: { N: String(item.revokedAt) } } : {}),
    },
  }));
}

async function emitMetric(metricName: string, value: number): Promise<void> {
  try {
    await cloudwatch.send(new PutMetricDataCommand({
      Namespace: 'CertificateRevocation',
      MetricData: [{ MetricName: metricName, Value: value, Unit: StandardUnit.Count, Timestamp: new Date() }],
    }));
  } catch (error) {
    logger.error('Error sending revocation metric to CloudWatch', { error });
  }
}
