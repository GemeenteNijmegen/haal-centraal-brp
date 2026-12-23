import { CloudWatchClient, PutMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { DynamoDBClient, GetItemCommand } from '@aws-sdk/client-dynamodb';
import { X509Certificate } from '@peculiar/x509';
import { mockClient } from 'aws-sdk-client-mock';
import { revocationKeyForCertificate } from '../../revocation/revocationCommon';
import { createSelfSignedLeaf, TestCa } from '../../revocation/test/pki';
import { daysFromNow, hoursFromNow, toEpochSeconds } from '../../utils/dateUtil';
import { checkCertificateRevocation } from '../certRevocation';

const dynamoMock = mockClient(DynamoDBClient);
const cloudWatchMock = mockClient(CloudWatchClient);

const baseArgs = { profileName: 'TestApp', apiKeyId: 'key-id' };
const inOneDay = () => String(toEpochSeconds(daysFromNow(1)));
const oneHourAgo = () => String(toEpochSeconds(hoursFromNow(-1)));

function statusInTable(cert: X509Certificate, status: 'good' | 'revoked', validUntil: string = inOneDay()) {
  dynamoMock.on(GetItemCommand, { Key: { id: { S: revocationKeyForCertificate(cert) } } }).resolves({
    Item: { id: { S: revocationKeyForCertificate(cert) }, status: { S: status }, validUntil: { N: validUntil } },
  });
}

function metricNames(): string[] {
  return cloudWatchMock.commandCalls(PutMetricDataCommand).flatMap(call => (call.args[0].input.MetricData ?? []).map(data => data.MetricName!));
}

describe('checkCertificateRevocation', () => {
  let leaf: X509Certificate;
  let pem: string;

  beforeAll(async () => {
    const ca = await TestCa.create();
    leaf = await ca.issueLeaf('20');
    pem = leaf.toString('pem');
  });

  beforeEach(() => {
    process.env.REVOCATION_TABLE_NAME = 'revocation-table';
    dynamoMock.reset();
    cloudWatchMock.reset();
    dynamoMock.on(GetItemCommand).resolves({});
    cloudWatchMock.on(PutMetricDataCommand).resolves({});
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.REVOCATION_MODE;
  });

  it('does nothing when the feature flag is off (also by default)', async () => {
    const explicit = await checkCertificateRevocation({ ...baseArgs, clientCertPem: pem, mode: 'off' });
    const byDefault = await checkCertificateRevocation({ ...baseArgs, clientCertPem: pem });

    expect(explicit).toEqual({ allowed: true, outcome: 'off' });
    expect(byDefault).toEqual({ allowed: true, outcome: 'off' });
    expect(dynamoMock.calls()).toHaveLength(0);
    expect(cloudWatchMock.calls()).toHaveLength(0);
  });

  it('reads the mode from the REVOCATION_MODE environment variable', async () => {
    process.env.REVOCATION_MODE = 'enforce';
    statusInTable(leaf, 'revoked');

    const result = await checkCertificateRevocation({ ...baseArgs, clientCertPem: pem });

    expect(result).toEqual({ allowed: false, outcome: 'revoked' });
  });

  it('allows a certificate that is not revoked', async () => {
    statusInTable(leaf, 'good');

    const result = await checkCertificateRevocation({ ...baseArgs, clientCertPem: pem, mode: 'enforce' });

    expect(result).toEqual({ allowed: true, outcome: 'good' });
    expect(cloudWatchMock.calls()).toHaveLength(0);
  });

  it('rejects a revoked certificate in enforce mode and raises the revoked metric', async () => {
    statusInTable(leaf, 'revoked');

    const result = await checkCertificateRevocation({ ...baseArgs, clientCertPem: pem, mode: 'enforce' });

    expect(result).toEqual({ allowed: false, outcome: 'revoked' });
    expect(metricNames()).toContain('RevokedCertificatePresented');
  });

  it('only logs a revoked certificate in log-only mode', async () => {
    statusInTable(leaf, 'revoked');

    const result = await checkCertificateRevocation({ ...baseArgs, clientCertPem: pem, mode: 'log-only' });

    expect(result).toEqual({ allowed: true, outcome: 'revoked' });
    expect(metricNames()).toContain('RevokedCertificatePresented');
  });

  it('emits metrics both with and without dimension (alarms need the plain metric)', async () => {
    statusInTable(leaf, 'revoked');

    await checkCertificateRevocation({ ...baseArgs, clientCertPem: pem, mode: 'enforce' });

    const data = cloudWatchMock.commandCalls(PutMetricDataCommand)[0].args[0].input.MetricData!;
    expect(data.some(item => item.Dimensions?.length)).toBe(true);
    expect(data.some(item => !item.Dimensions)).toBe(true);
  });

  it('rejects when the CRL status has expired (source unreachable too long)', async () => {
    statusInTable(leaf, 'good', oneHourAgo());

    const result = await checkCertificateRevocation({ ...baseArgs, clientCertPem: pem, mode: 'enforce' });

    expect(result).toEqual({ allowed: false, outcome: 'stale' });
    expect(metricNames()).toContain('RevocationCheckUnavailable');
  });

  it.each(['abc', ''])('treats a non-numeric validUntil (%p) as expired', async (validUntil) => {
    statusInTable(leaf, 'good', validUntil);

    const result = await checkCertificateRevocation({ ...baseArgs, clientCertPem: pem, mode: 'enforce' });

    expect(result).toEqual({ allowed: false, outcome: 'stale' });
  });

  it('rejects a certificate with a CRL but without any status', async () => {
    const result = await checkCertificateRevocation({ ...baseArgs, clientCertPem: pem, mode: 'enforce' });

    expect(result).toEqual({ allowed: false, outcome: 'unknown' });
    expect(metricNames()).toContain('RevocationCheckUnavailable');
  });

  it('does not block on unknown status in log-only mode', async () => {
    const result = await checkCertificateRevocation({ ...baseArgs, clientCertPem: pem, mode: 'log-only' });

    expect(result).toEqual({ allowed: true, outcome: 'unknown' });
  });

  it('leaves certificates without a CRL to the binding check', async () => {
    const selfSigned = await createSelfSignedLeaf();

    const result = await checkCertificateRevocation({ ...baseArgs, clientCertPem: selfSigned.toString('pem'), mode: 'enforce' });

    expect(result).toEqual({ allowed: true, outcome: 'no-crl' });
    expect(dynamoMock.calls()).toHaveLength(0);
  });

  it('allows requests without a client certificate (devMode / execute-api)', async () => {
    const result = await checkCertificateRevocation({ ...baseArgs, clientCertPem: undefined, mode: 'enforce' });

    expect(result).toEqual({ allowed: true, outcome: 'missing-cert' });
  });

  it('fails closed in enforce mode when the lookup fails, without throwing', async () => {
    dynamoMock.on(GetItemCommand).rejects(new Error('DynamoDB down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});

    const enforce = await checkCertificateRevocation({ ...baseArgs, clientCertPem: pem, mode: 'enforce' });
    const logOnly = await checkCertificateRevocation({ ...baseArgs, clientCertPem: pem, mode: 'log-only' });

    expect(enforce).toEqual({ allowed: false, outcome: 'error' });
    expect(logOnly).toEqual({ allowed: true, outcome: 'error' });
  });

  it('does not throw when the metric emission fails', async () => {
    statusInTable(leaf, 'revoked');
    cloudWatchMock.on(PutMetricDataCommand).rejects(new Error('CloudWatch down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(checkCertificateRevocation({ ...baseArgs, clientCertPem: pem, mode: 'enforce' })).resolves.toEqual({ allowed: false, outcome: 'revoked' });
  });

  it('treats an unparseable certificate as an error', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});

    const result = await checkCertificateRevocation({ ...baseArgs, clientCertPem: 'not a certificate', mode: 'enforce' });

    expect(result).toEqual({ allowed: false, outcome: 'error' });
  });
});
