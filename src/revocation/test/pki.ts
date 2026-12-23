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
import { daysFromNow } from '../../utils/dateUtil';

/**
 * Small throw-away PKI for tests: a CA, leaf certificates issued by it and CRLs signed by it.
 */
const algorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };

export const CRL_URL = 'http://crl.example.test/ca.crl';
export const ISSUER_URL = 'http://crl.example.test/ca.cer';

export class TestCa {
  static async create(name = 'CN=Test CA'): Promise<TestCa> {
    const keys = await webcrypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
    const certificate = await X509CertificateGenerator.createSelfSigned({
      serialNumber: '01',
      name,
      notBefore: daysFromNow(-1),
      notAfter: daysFromNow(365),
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
      notBefore: daysFromNow(-1),
      notAfter: daysFromNow(30),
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
      thisUpdate: daysFromNow(-1),
      nextUpdate: options.nextUpdate ?? daysFromNow(7),
      signingAlgorithm: algorithm,
      signingKey: this.keys.privateKey,
      entries: revokedSerials.map(serialNumber => ({ serialNumber, revocationDate: daysFromNow(-1) })),
    });
  }
}

export async function createSelfSignedLeaf(): Promise<X509Certificate> {
  const keys = await webcrypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
  return X509CertificateGenerator.createSelfSigned({
    serialNumber: '0A',
    name: 'CN=partner',
    notBefore: daysFromNow(-1),
    notAfter: daysFromNow(30),
    signingAlgorithm: algorithm,
    keys,
  });
}

export function toBytes(item: X509Certificate | X509Crl): Uint8Array {
  return new Uint8Array(item.rawData);
}
