import 'reflect-metadata';
import { webcrypto } from 'crypto';
import {
  AuthorityInfoAccessExtension,
  BasicConstraintsExtension,
  CRLDistributionPointsExtension,
  X509Certificate,
  X509CertificateGenerator,
  X509Crl,
  X509CrlGenerator,
} from '@peculiar/x509';

/**
 * Small throw-away PKI for tests: a CA, leaf certificates issued by it and CRLs signed by it.
 */
const algorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };

export const CRL_URL = 'http://crl.example.test/ca.crl';
export const ISSUER_URL = 'http://crl.example.test/ca.cer';

const DAY = 24 * 60 * 60 * 1000;

export class TestCa {
  static async create(name = 'CN=Test CA'): Promise<TestCa> {
    const keys = await webcrypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
    const certificate = await X509CertificateGenerator.createSelfSigned({
      serialNumber: '01',
      name,
      notBefore: new Date(Date.now() - DAY),
      notAfter: new Date(Date.now() + 365 * DAY),
      signingAlgorithm: algorithm,
      keys,
      extensions: [new BasicConstraintsExtension(true, undefined, true)],
    });
    return new TestCa(certificate, keys);
  }

  private constructor(public readonly certificate: X509Certificate, private readonly keys: webcrypto.CryptoKeyPair) {}

  async issueLeaf(serialNumber: string, options: { withCrl?: boolean; commonName?: string } = {}): Promise<X509Certificate> {
    const withCrl = options.withCrl ?? true;
    const leafKeys = await webcrypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
    return X509CertificateGenerator.create({
      serialNumber,
      subject: `CN=${options.commonName ?? 'application-' + serialNumber}`,
      issuer: this.certificate.subject,
      notBefore: new Date(Date.now() - DAY),
      notAfter: new Date(Date.now() + 30 * DAY),
      signingAlgorithm: algorithm,
      publicKey: leafKeys.publicKey,
      signingKey: this.keys.privateKey,
      extensions: withCrl ? [
        new CRLDistributionPointsExtension([CRL_URL]),
        new AuthorityInfoAccessExtension({ caIssuers: ISSUER_URL }),
      ] : [],
    });
  }

  async issueCrl(revokedSerials: string[], options: { nextUpdate?: Date } = {}): Promise<X509Crl> {
    return X509CrlGenerator.create({
      issuer: this.certificate.subject,
      thisUpdate: new Date(Date.now() - DAY),
      nextUpdate: options.nextUpdate ?? new Date(Date.now() + 7 * DAY),
      signingAlgorithm: algorithm,
      signingKey: this.keys.privateKey,
      entries: revokedSerials.map(serialNumber => ({ serialNumber, revocationDate: new Date(Date.now() - DAY) })),
    });
  }
}

export async function createSelfSignedLeaf(): Promise<X509Certificate> {
  const keys = await webcrypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
  return X509CertificateGenerator.createSelfSigned({
    serialNumber: '0A',
    name: 'CN=partner',
    notBefore: new Date(Date.now() - DAY),
    notAfter: new Date(Date.now() + 30 * DAY),
    signingAlgorithm: algorithm,
    keys,
  });
}

export function toBytes(item: X509Certificate | X509Crl): Uint8Array {
  return new Uint8Array(item.rawData);
}
