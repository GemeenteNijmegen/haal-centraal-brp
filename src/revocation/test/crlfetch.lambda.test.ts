import { CloudWatchClient, PutMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { DynamoDBClient, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { X509Certificate } from '@peculiar/x509';
import { mockClient } from 'aws-sdk-client-mock';
import { SECOND_MS } from '../../utils/dateUtil';
import { handler } from '../crlfetch.lambda';
import { revocationKeyForCertificate } from '../revocationCommon';
import { createSelfSignedLeaf, CRL_URL, ISSUER_URL, TestCa, toBytes } from './pki';

const s3Mock = mockClient(S3Client);
const dynamoMock = mockClient(DynamoDBClient);
const cloudWatchMock = mockClient(CloudWatchClient);

function respond(body: Uint8Array | string, status = 200): Response {
  return new Response(body, { status });
}

function bucketContains(...certificates: X509Certificate[]) {
  s3Mock.on(ListObjectsV2Command).resolves({
    Contents: certificates.map((_, index) => ({ Key: `cert-${index}.pem` })),
  });
  certificates.forEach((certificate, index) => {
    s3Mock.on(GetObjectCommand, { Key: `cert-${index}.pem` }).resolves({
      Body: { transformToString: async () => certificate.toString('pem') } as any,
    });
  });
}

function serve(routes: Record<string, Response | Error>) {
  jest.spyOn(global, 'fetch').mockImplementation(async (input: any) => {
    const route = routes[String(input)];
    if (!route) {
      return respond('not found', 404);
    }
    if (route instanceof Error) {
      throw route;
    }
    return route.clone();
  });
}

function storedItems() {
  return dynamoMock.commandCalls(PutItemCommand).map(call => call.args[0].input.Item!);
}

describe('crlfetch lambda', () => {
  beforeEach(() => {
    process.env.REVOCATION_MODE = 'log-only';
    process.env.CERT_BUCKET_NAME = 'cert-bucket';
    process.env.REVOCATION_TABLE_NAME = 'revocation-table';
    s3Mock.reset();
    dynamoMock.reset();
    cloudWatchMock.reset();
    dynamoMock.on(PutItemCommand).resolves({});
    cloudWatchMock.on(PutMetricDataCommand).resolves({});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.REVOCATION_MODE;
  });

  it('does nothing when the feature flag is off', async () => {
    process.env.REVOCATION_MODE = 'off';
    const fetchSpy = jest.spyOn(global, 'fetch');

    const result = await handler({});

    expect(JSON.parse(result.body).message).toBe('disabled');
    expect(s3Mock.calls()).toHaveLength(0);
    expect(dynamoMock.calls()).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('stores good and revoked status per leaf, based on the CRL URL inside the leaf', async () => {
    const ca = await TestCa.create();
    const good = await ca.issueLeaf('10');
    const revoked = await ca.issueLeaf('11');
    bucketContains(good, revoked);
    const crl = await ca.issueCrl(['11']);
    serve({ [CRL_URL]: respond(toBytes(crl)), [ISSUER_URL]: respond(toBytes(ca.certificate)) });

    await handler({});

    const items = storedItems();
    expect(items).toHaveLength(2);
    const byId = Object.fromEntries(items.map(item => [item.id.S!, item]));
    expect(byId[revocationKeyForCertificate(good)].status.S).toBe('good');
    expect(byId[revocationKeyForCertificate(revoked)].status.S).toBe('revoked');
    expect(byId[revocationKeyForCertificate(revoked)].revokedAt).toBeDefined();
    expect(Number(byId[revocationKeyForCertificate(good)].validUntil.N)).toBe(Math.floor(crl.nextUpdate!.getTime() / 1000));
    // CRL and issuer are downloaded once for all leaves that share them
    expect(jest.mocked(global.fetch)).toHaveBeenCalledTimes(2);
    expect(cloudWatchMock.commandCalls(PutMetricDataCommand)).toHaveLength(0);
  });

  it('accepts PEM encoded CRLs and issuer certificates', async () => {
    const ca = await TestCa.create();
    const leaf = await ca.issueLeaf('12');
    bucketContains(leaf);
    const crl = await ca.issueCrl([]);
    serve({ [CRL_URL]: respond(crl.toString('pem')), [ISSUER_URL]: respond(ca.certificate.toString('pem')) });

    await handler({});

    expect(storedItems().map(item => item.status.S)).toEqual(['good']);
  });

  it('skips certificates without CRL and CA certificates', async () => {
    const ca = await TestCa.create();
    bucketContains(await createSelfSignedLeaf(), await ca.issueLeaf('13', { withCrl: false }), ca.certificate);
    const fetchSpy = jest.spyOn(global, 'fetch');

    await handler({});

    expect(storedItems()).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects a CRL that was not signed by the issuer of the leaf and keeps the previous status', async () => {
    const ca = await TestCa.create();
    const attacker = await TestCa.create(ca.certificate.subject); // same name, other key
    const leaf = await ca.issueLeaf('14');
    bucketContains(leaf);
    const forgedCrl = await attacker.issueCrl([]);
    serve({ [CRL_URL]: respond(toBytes(forgedCrl)), [ISSUER_URL]: respond(toBytes(ca.certificate)) });

    await handler({});

    expect(storedItems()).toHaveLength(0);
    const metrics = cloudWatchMock.commandCalls(PutMetricDataCommand);
    expect(metrics).toHaveLength(1);
    expect(metrics[0].args[0].input.MetricData?.[0].MetricName).toBe('RevocationCheckUnavailable');
  });

  it('rejects an issuer certificate that did not sign the leaf', async () => {
    const ca = await TestCa.create();
    const otherCa = await TestCa.create('CN=Other CA');
    const leaf = await ca.issueLeaf('15');
    bucketContains(leaf);
    serve({ [CRL_URL]: respond(toBytes(await otherCa.issueCrl([]))), [ISSUER_URL]: respond(toBytes(otherCa.certificate)) });

    await handler({});

    expect(storedItems()).toHaveLength(0);
    expect(cloudWatchMock.commandCalls(PutMetricDataCommand)).toHaveLength(1);
  });

  it('does not store a status from an expired CRL', async () => {
    const ca = await TestCa.create();
    const leaf = await ca.issueLeaf('16');
    bucketContains(leaf);
    const expired = await ca.issueCrl([], { nextUpdate: new Date(Date.now() - SECOND_MS) });
    serve({ [CRL_URL]: respond(toBytes(expired)), [ISSUER_URL]: respond(toBytes(ca.certificate)) });

    await handler({});

    expect(storedItems()).toHaveLength(0);
    expect(cloudWatchMock.commandCalls(PutMetricDataCommand)).toHaveLength(1);
  });

  it('keeps going and alarms when the CRL source is unreachable', async () => {
    const ca = await TestCa.create();
    bucketContains(await ca.issueLeaf('17'));
    serve({ [CRL_URL]: new Error('connection refused'), [ISSUER_URL]: respond(toBytes(ca.certificate)) });

    const result = await handler({});

    expect(JSON.parse(result.body).failed).toBe(1);
    expect(storedItems()).toHaveLength(0);
    expect(cloudWatchMock.commandCalls(PutMetricDataCommand)).toHaveLength(1);
  });

  it('does not follow redirects to internal addresses', async () => {
    const ca = await TestCa.create();
    bucketContains(await ca.issueLeaf('18'));
    jest.spyOn(global, 'fetch').mockImplementation(async (input: any) => {
      if (String(input) === CRL_URL) {
        return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } });
      }
      return respond(toBytes(ca.certificate));
    });

    await handler({});

    expect(storedItems()).toHaveLength(0);
    expect(jest.mocked(global.fetch).mock.calls.map(call => String(call[0]))).not.toContain('http://169.254.169.254/latest/meta-data');
  });
});
