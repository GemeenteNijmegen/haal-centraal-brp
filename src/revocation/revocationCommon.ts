import 'reflect-metadata';
import * as crypto from 'crypto';
import {
  AuthorityInfoAccessExtension,
  BasicConstraintsExtension,
  CRLDistributionPointsExtension,
  X509Certificate,
} from '@peculiar/x509';

/**
 * Status item stored in the revocation table (one item per leaf certificate).
 */
export interface RevocationStatusItem {
  /** Revocation key, see buildRevocationKey */
  id: string;
  status: 'good' | 'revoked';
  /** Epoch seconds: the CRL nextUpdate. After this moment the status can no longer be trusted. */
  validUntil: number;
  /** Epoch seconds: when the fetch lambda last verified this certificate */
  checkedAt: number;
  crlUrl: string;
  subject: string;
  /** Epoch seconds, only present when revoked */
  revokedAt?: number;
  /** Epoch seconds: DynamoDB TTL used for cleanup of certificates that are no longer in the bucket */
  ttl: number;
}

/**
 * Normalize a hexadecimal serial number: uppercase, no separators, no leading zeros.
 * @param serialHex serial number as hex string
 * @returns normalized serial
 */
export function normalizeSerial(serialHex: string): string {
  const cleaned = serialHex.replace(/[^0-9a-f]/gi, '').toUpperCase().replace(/^0+(?=.)/, '');
  return cleaned === '' ? '0' : cleaned;
}

/**
 * Build the composite key `issuer + serial`. Serial numbers are only unique per issuer, hence the
 * issuer is part of the key. The issuer is hashed to keep the key short and free of special characters.
 * @param issuer issuer distinguished name (string)
 * @param serialHex serial number as hex string
 * @returns key to use in the revocation table
 */
export function buildRevocationKey(issuer: string, serialHex: string): string {
  const issuerHash = crypto.createHash('sha256').update(issuer).digest('hex');
  return `${issuerHash}#${normalizeSerial(serialHex)}`;
}

/**
 * Revocation key of a certificate. Always derived from the certificate itself (never from the CRL),
 * so writer (fetch lambda) and reader (request lambda) end up with the same key.
 * @param cert certificate
 * @returns key to use in the revocation table
 */
export function revocationKeyForCertificate(cert: X509Certificate): string {
  return buildRevocationKey(cert.issuer, cert.serialNumber);
}

/**
 * Split a string containing one or more PEM certificates and parse them. Unparseable blocks are skipped.
 * @param content file content
 * @returns parsed certificates
 */
export function parseCertificates(content: string): X509Certificate[] {
  const blocks = content.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  const certificates: X509Certificate[] = [];
  for (const block of blocks) {
    try {
      certificates.push(new X509Certificate(block));
    } catch {
      // skip unparseable block
    }
  }
  return certificates;
}

/**
 * Whether a certificate is a leaf (end-entity) certificate. CA certificates are skipped: their CRL
 * distribution point refers to the CRL of their *parent* CA, not to a CRL covering our clients.
 * @param cert certificate
 * @returns true when the certificate is not a CA
 */
export function isLeafCertificate(cert: X509Certificate): boolean {
  const basicConstraints = cert.getExtension(BasicConstraintsExtension);
  return !basicConstraints?.ca;
}

const BLOCKED_HOST = /^(localhost|127\.|0\.|10\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$|\[?fe80:|\[?f[cd][0-9a-f]{2}:)/i;

/**
 * Only plain http(s) URLs to non-local hosts are fetched. URLs come from certificates that passed
 * truststore validation, but we still do not want the lambda to be steered to internal endpoints.
 * @param value url string
 * @returns whether the url may be fetched
 */
export function isFetchableUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return false;
    }
    return !BLOCKED_HOST.test(url.hostname);
  } catch {
    return false;
  }
}

function fetchableUris(uris: Array<string | undefined>): string[] {
  return uris.filter((uri): uri is string => typeof uri === 'string' && isFetchableUrl(uri));
}

/**
 * CRL URLs (CRL distribution point extension) of a certificate. This is where the CRL covering
 * this specific certificate is published. Never hardcoded: different CAs publish in different places.
 * @param cert certificate
 * @returns list of fetchable CRL URLs (empty for self-signed/private certificates)
 */
export function getCrlUrls(cert: X509Certificate): string[] {
  const extension = cert.getExtension(CRLDistributionPointsExtension);
  if (!extension) {
    return [];
  }
  const names = extension.distributionPoints.flatMap(point => point.distributionPoint?.fullName ?? []);
  return fetchableUris(names.map(name => name.uniformResourceIdentifier));
}

/**
 * Issuer certificate URLs (authority information access, `caIssuers`) of a certificate.
 * @param cert certificate
 * @returns list of fetchable issuer certificate URLs
 */
export function getIssuerCertUrls(cert: X509Certificate): string[] {
  const extension = cert.getExtension(AuthorityInfoAccessExtension);
  if (!extension) {
    return [];
  }
  return fetchableUris(extension.caIssuers.map(name => (name.type === 'url' ? name.value : undefined)));
}

/**
 * Whether a certificate has a revocation source we can actually use (a fetchable CRL URL).
 * Certificates without one (self-signed/private, or LDAP-only) rely on the binding check alone.
 * @param cert certificate
 * @returns true when the certificate refers to a fetchable CRL
 */
export function hasFetchableCrl(cert: X509Certificate): boolean {
  return getCrlUrls(cert).length > 0;
}
