import { parseRevocationMode } from '../mode';
import {
  buildRevocationKey,
  getCrlUrls,
  getIssuerCertUrls,
  hasFetchableCrl,
  isFetchableUrl,
  isLeafCertificate,
  normalizeSerial,
  parseCertificates,
  revocationKeyForCertificate,
} from '../revocationCommon';
import { createSelfSignedLeaf, CRL_URL, ISSUER_URL, TestCa } from './pki';

describe('parseRevocationMode', () => {
  it('accepts the three modes', () => {
    expect(parseRevocationMode('off')).toBe('off');
    expect(parseRevocationMode('log-only')).toBe('log-only');
    expect(parseRevocationMode('enforce')).toBe('enforce');
  });

  it('falls back to off for anything else, so a typo never enables blocking', () => {
    expect(parseRevocationMode(undefined)).toBe('off');
    expect(parseRevocationMode('')).toBe('off');
    expect(parseRevocationMode('ENFORCE')).toBe('off');
    expect(parseRevocationMode('true')).toBe('off');
  });
});

describe('revocation key', () => {
  it('normalizes serial numbers', () => {
    expect(normalizeSerial('00:ab:Cd')).toBe('ABCD');
    expect(normalizeSerial('0001')).toBe('1');
    expect(normalizeSerial('00')).toBe('0');
  });

  it('includes the issuer, because serial numbers are only unique per issuer', () => {
    expect(buildRevocationKey('CN=CA One', '01')).not.toBe(buildRevocationKey('CN=CA Two', '01'));
    expect(buildRevocationKey('CN=CA One', '01')).toBe(buildRevocationKey('CN=CA One', '0001'));
  });

  it('is identical for the same certificate', async () => {
    const ca = await TestCa.create();
    const leaf = await ca.issueLeaf('1234');
    expect(revocationKeyForCertificate(leaf)).toBe(revocationKeyForCertificate(parseCertificates(leaf.toString('pem'))[0]));
  });
});

describe('certificate inspection', () => {
  it('reads the CRL and issuer URLs from the certificate itself', async () => {
    const ca = await TestCa.create();
    const leaf = await ca.issueLeaf('02');
    expect(getCrlUrls(leaf)).toEqual([CRL_URL]);
    expect(getIssuerCertUrls(leaf)).toEqual([ISSUER_URL]);
    expect(hasFetchableCrl(leaf)).toBe(true);
  });

  it('returns nothing for self-signed/private certificates without a CRL', async () => {
    const leaf = await createSelfSignedLeaf();
    expect(getCrlUrls(leaf)).toEqual([]);
    expect(hasFetchableCrl(leaf)).toBe(false);
  });

  it('distinguishes leaf from CA certificates', async () => {
    const ca = await TestCa.create();
    expect(isLeafCertificate(ca.certificate)).toBe(false);
    expect(isLeafCertificate(await ca.issueLeaf('03'))).toBe(true);
  });

  it('parses multiple PEM blocks and skips garbage', async () => {
    const ca = await TestCa.create();
    const leaf = await ca.issueLeaf('04');
    const content = `${leaf.toString('pem')}\n-----BEGIN CERTIFICATE-----\nnot-a-cert\n-----END CERTIFICATE-----\n${ca.certificate.toString('pem')}`;
    expect(parseCertificates(content)).toHaveLength(2);
  });
});

describe('isFetchableUrl', () => {
  it.each([
    ['http://crl.example.com/a.crl', true],
    ['https://crl.example.com/a.crl', true],
    ['ldap://directory.example.com/cn=ca', false],
    ['file:///etc/passwd', false],
    ['http://localhost/a.crl', false],
    ['http://127.0.0.1/a.crl', false],
    ['http://169.254.169.254/latest/meta-data', false],
    ['http://10.1.2.3/a.crl', false],
    ['http://192.168.1.1/a.crl', false],
    ['http://172.16.0.1/a.crl', false],
    ['http://[::1]/a.crl', false],
    ['not a url', false],
  ])('%s -> %s', (url, expected) => {
    expect(isFetchableUrl(url)).toBe(expected);
  });
});
