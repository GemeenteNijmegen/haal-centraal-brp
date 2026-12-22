import { ErrorMonitoringAlarm } from '@gemeentenijmegen/aws-constructs';
import { ApiKey, LambdaIntegration, RestApi, SecurityPolicy } from 'aws-cdk-lib/aws-apigateway';
import { Certificate, CertificateValidation } from 'aws-cdk-lib/aws-certificatemanager';
import { Alarm, ComparisonOperator, Metric, TreatMissingData } from 'aws-cdk-lib/aws-cloudwatch';
import { AttributeType, BillingMode, Table } from 'aws-cdk-lib/aws-dynamodb';
import { Rule, Schedule } from 'aws-cdk-lib/aws-events';
import { LambdaFunction } from 'aws-cdk-lib/aws-events-targets';
import { ManagedPolicy, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { ApplicationLogLevel, Function as LambdaFunctionBase, LoggingFormat, SystemLogLevel, Tracing } from 'aws-cdk-lib/aws-lambda';
import { ApplicationLogLevel, Function, LoggingFormat, SystemLogLevel, Tracing } from 'aws-cdk-lib/aws-lambda';
import { S3EventSourceV2 } from 'aws-cdk-lib/aws-lambda-event-sources';
import { ARecord, RecordTarget } from 'aws-cdk-lib/aws-route53';
import { ApiGateway } from 'aws-cdk-lib/aws-route53-targets';
import { Bucket, EventType } from 'aws-cdk-lib/aws-s3';
import { BucketDeployment, Source } from 'aws-cdk-lib/aws-s3-deployment';
import { ISecret, Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';
import { Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib/core';
import { Construct } from 'constructs';
import { CertmetricsFunction } from './certmetrics/certmetrics-function';
import { CertificatesFunction } from './certs/certificates-function';
import { Configurable, Configuration } from './Configuration';
import { DnsConstruct } from './constructs/DnsConstruct';
import { PartnerFilterFunction } from './personen/partner-filter/partner-filter-function';
import { PersonenFunction } from './personen/personen-function';
import { SUBSET_ENDPOINTS } from './personen/subset/handlers/subset-endpoint-handler-config';
import { SubsetFunction } from './personen/subset/subset-function';
import { CrlfetchFunction } from './revocation/crlfetch-function';
import { Statics } from './Statics';

interface ApiStackProps extends Configurable, StackProps {

}

export class ApiStack extends Stack {
  readonly subdomain: DnsConstruct;
  private configuration: Configuration;

  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props);

    this.configuration = props.configuration;

    this.subdomain = new DnsConstruct(this, 'subdomain', {
      subdomain: 'api',
    });

    const idTable = this.appIdStorage();
    const revocationTable = this.revocationStorage();
    const auditLogTable = this.auditLogStorage();
    const cert = this.cert();
    const truststore = this.trustStore();
    const environmentVariables = this.environmentVariables();
    const api = this.api(cert, truststore.bucket, truststore.deployment, props.configuration.devMode);
    this.addDnsRecords(api);

    const resource = api.root.addResource('personen');
    const personenFunction = this.personenFunction(idTable, environmentVariables, props.configuration.devMode);
    const subsetPersonenFunction = this.subsetPersonenFunction(idTable, environmentVariables, props.configuration.devMode);
    const partnerFilterPersonenFunction = this.partnerFilterPersonenFunction(idTable, environmentVariables, props.configuration.devMode);
    for (const requestFunction of [personenFunction, subsetPersonenFunction, partnerFilterPersonenFunction]) {
      this.addAuditLog(requestFunction, auditLogTable, environmentVariables.bsnHashSalt);
    }

    const lambdaIntegration = new LambdaIntegration(personenFunction);
    resource.addMethod('POST', lambdaIntegration, {
      apiKeyRequired: true,
    });

    // Also expose /brp/personen for consumers that include the 'brp' path prefix (for kiss)
    const brpResource = api.root.addResource('brp');
    const brpPersonenResource = brpResource.addResource('personen');
    brpPersonenResource.addMethod('POST', lambdaIntegration, {
      apiKeyRequired: true,
    });

    const partnerFilterResource = api.root.addResource('partnerfilter').addResource('personen');
    const partnerFilterLambdaIntegration = new LambdaIntegration(partnerFilterPersonenFunction);
    partnerFilterResource.addMethod('POST', partnerFilterLambdaIntegration, {
      apiKeyRequired: true,
    });

    const bsnResource = resource.addResource('burgerservicenummer');
    const subsetLambdaIntegration = new LambdaIntegration(subsetPersonenFunction);
    bsnResource.addMethod('GET', subsetLambdaIntegration, {
      apiKeyRequired: true,
    });

    for (const endpoint of SUBSET_ENDPOINTS) {
      const endpointResource = bsnResource.addResource(endpoint.path);
      endpointResource.addMethod('GET', subsetLambdaIntegration, {
        apiKeyRequired: true,
      });
    }

    const certificateStorage = this.certificateStorage();
    const certificateFunction = this.certificateFunction(api, certificateStorage.bucketName, truststore.bucket.bucketName);

    const lambdaEventSource = new S3EventSourceV2(certificateStorage, {
      events: [
        EventType.OBJECT_CREATED,
        EventType.OBJECT_REMOVED,
      ],
    });
    certificateFunction.addEventSource(lambdaEventSource);
    certificateStorage.grantReadWrite(certificateFunction); // Granting certificate function read and decrypt access to the certificate storage bucket.
    truststore.bucket.grantReadWrite(certificateFunction); // Granting certificate function read and write access to the truststore bucket.

    // Grant the Lambda function permission to access the API Gateway
    const apiGatewayPolicy = new PolicyStatement({
      actions: ['apigateway:GET', 'apigateway:PATCH', 'apigateway:AddCertificateToDomain', 'apigateway:RemoveCertificateFromDomain'],
      resources: ['*'], // Wildcard since it is unclear which resource is needed. /domainnames/{domainName} is not working.
    });
    certificateFunction.addToRolePolicy(apiGatewayPolicy);

    // Certificate metrics function
    // Runs daily to monitor certificate expiration
    const certmetricsFunction = this.certmetricsFunction(certificateStorage.bucketName);
    certificateStorage.grantRead(certmetricsFunction); // Grant read access to certificate storage

    // Grant the certmetrics function permission to publish CloudWatch metrics
    const cloudWatchPolicy = new PolicyStatement({
      actions: ['cloudwatch:PutMetricData'],
      resources: ['*'],
    });
    certificateFunction.addToRolePolicy(cloudWatchPolicy);
    certmetricsFunction.addToRolePolicy(cloudWatchPolicy);

    // Grant the three request lambdas permission to publish CloudWatch metrics (certificate binding check)
    const requestLambdaCloudWatchPolicy = new PolicyStatement({
      actions: ['cloudwatch:PutMetricData'],
      resources: ['*'],
    });
    personenFunction.addToRolePolicy(requestLambdaCloudWatchPolicy);
    subsetPersonenFunction.addToRolePolicy(requestLambdaCloudWatchPolicy);
    partnerFilterPersonenFunction.addToRolePolicy(requestLambdaCloudWatchPolicy);

    // Certificate binding mode (off / log-only / enforce), default log-only
    for (const fn of [personenFunction, subsetPersonenFunction, partnerFilterPersonenFunction]) {
      fn.addEnvironment('CERT_BINDING_MODE', this.configuration.certBindingCheck ?? 'log-only');
    }

    // Certificate revocation check (CRL), behind the revocationCheck feature flag (off by default)
    this.revocationCheck(
      [personenFunction, subsetPersonenFunction, partnerFilterPersonenFunction],
      revocationTable,
      certificateStorage,
    );

    // Create daily schedule for certificate metrics
    const dailyRule = new Rule(this, 'certificate-metrics-daily-rule', {
      description: 'Trigger certificate metrics lambda daily at 8 AM UTC / 9:00 CET',
      schedule: Schedule.cron({
        minute: '0',
        hour: '8',
        day: '*',
        month: '*',
        year: '*',
      }),
    });
    dailyRule.addTarget(new LambdaFunction(certmetricsFunction));

    this.createCloudWatchAlarms(personenFunction, certificateFunction, certmetricsFunction);
    new ErrorMonitoringAlarm(this, 'subset-personen-function-error-monitoring-alarm', {
      lambda: subsetPersonenFunction,
      criticality: 'high',
    });
    new ErrorMonitoringAlarm(this, 'partner-filter-personen-function-error-monitoring-alarm', {
      lambda: partnerFilterPersonenFunction,
      criticality: 'high',
    });

  }

  /**
   * Table with the revocation status per leaf certificate (key: issuer hash + serial number).
   * Filled by the CRL fetch lambda, read by the request lambdas. It is a rebuildable cache.
   * @returns Revocation status table
   */
  private revocationStorage() {
    return new Table(this, 'revocation-storage', {
      partitionKey: { name: 'id', type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      removalPolicy: RemovalPolicy.DESTROY,
    });
  }

  /**
   * Wires the certificate revocation check. The feature flag (configuration.revocationCheck, default 'off')
   * is passed to all lambdas; with 'off' the request lambdas skip the check entirely, the fetch lambda is a
   * no-op and the daily schedule is disabled.
   * @param requestFunctions lambdas that handle API requests and perform the check
   * @param revocationTable revocation status table
   * @param certificateStorage bucket with the (leaf) certificates
   */
  private revocationCheck(requestFunctions: LambdaFunctionBase[], revocationTable: Table, certificateStorage: Bucket) {
    const mode = this.configuration.revocationCheck ?? 'off';

    for (const requestFunction of requestFunctions) {
      requestFunction.addEnvironment('REVOCATION_MODE', mode);
      requestFunction.addEnvironment('REVOCATION_TABLE_NAME', revocationTable.tableName);
      revocationTable.grantReadData(requestFunction);
    }

    const crlFetchFunction = new CrlfetchFunction(this, 'crlfetch-function', {
      memorySize: 512,
      timeout: Duration.seconds(120),
      description: 'Fetches CRLs and stores the revocation status of the leaf certificates',
      environment: {
        CERT_BUCKET_NAME: certificateStorage.bucketName,
        REVOCATION_TABLE_NAME: revocationTable.tableName,
        REVOCATION_MODE: mode,
      },
      tracing: this.configuration.tracing ? Tracing.ACTIVE : Tracing.DISABLED,
      loggingFormat: LoggingFormat.JSON,
      systemLogLevelV2: this.configuration.devMode ? SystemLogLevel.DEBUG : SystemLogLevel.INFO,
      applicationLogLevelV2: this.configuration.devMode ? ApplicationLogLevel.DEBUG : ApplicationLogLevel.INFO,
    });
    if (this.configuration.tracing) {
      crlFetchFunction.role?.addManagedPolicy(ManagedPolicy.fromAwsManagedPolicyName('AWSXRayDaemonWriteAccess'));
    }
    certificateStorage.grantRead(crlFetchFunction);
    revocationTable.grantWriteData(crlFetchFunction);
    const metricsPolicy = new PolicyStatement({ actions: ['cloudwatch:PutMetricData'], resources: ['*'] });
    crlFetchFunction.addToRolePolicy(metricsPolicy);
    requestFunctions.forEach(requestFunction => requestFunction.addToRolePolicy(metricsPolicy));

    // Refresh when certificates are added/removed, so a new certificate does not have to wait for the daily run.
    const bucketChangeRule = new Rule(this, 'crl-fetch-on-certificate-change-rule', {
      description: 'Trigger the CRL fetch lambda when a certificate is added to or removed from the certificate bucket',
      enabled: mode !== 'off',
      eventPattern: {
        source: ['aws.s3'],
        detailType: ['Object Created', 'Object Deleted'],
        detail: { bucket: { name: [certificateStorage.bucketName] } },
      },
    });
    bucketChangeRule.addTarget(new LambdaFunction(crlFetchFunction));

    // Daily refresh (only enabled when the feature flag is on)
    const dailyRule = new Rule(this, 'crl-fetch-daily-rule', {
      description: 'Trigger the CRL fetch lambda daily at 5 AM UTC',
      enabled: mode !== 'off',
      schedule: Schedule.cron({ minute: '0', hour: '5', day: '*', month: '*', year: '*' }),
    });
    dailyRule.addTarget(new LambdaFunction(crlFetchFunction));

    new ErrorMonitoringAlarm(this, 'crl-fetch-function-error-monitoring-alarm', {
      lambda: crlFetchFunction,
      criticality: 'medium',
    });

    new Alarm(this, 'revoked-certificate-presented-alarm', {
      alarmDescription: 'A revoked client certificate was presented to the API',
      metric: new Metric({
        namespace: 'CertificateRevocation',
        metricName: 'RevokedCertificatePresented',
        statistic: 'Sum',
        period: Duration.minutes(5),
      }),
      threshold: 1,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });

    new Alarm(this, 'revocation-check-unavailable-alarm', {
      alarmDescription: 'The certificate revocation status could not be determined (CRL unreachable, expired or unverifiable)',
      metric: new Metric({
        namespace: 'CertificateRevocation',
        metricName: 'RevocationCheckUnavailable',
        statistic: 'Sum',
        period: Duration.hours(1),
      }),
      threshold: 1,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 3,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
  }

  private addDnsRecords(api: RestApi) {
    new ARecord(this, 'a-record', {
      zone: this.subdomain.hostedzone,
      target: RecordTarget.fromAlias(new ApiGateway(api)),
    });
  }

  private environmentVariables() {
    const env = {
      brpHaalCentraalApiKeySecret: Secret.fromSecretNameV2(this, 'brp-haal-centraal-api-key-auth-secret', Statics.haalCentraalApiKeySecret),
      layer7Endpoint: StringParameter.fromStringParameterName(this, 'brp-haal-centraal-layer7-eindpoint-param', Statics.layer7EndpointName),
      certificate: Secret.fromSecretNameV2(this, 'brp-haal-centraal-certificate-secret', Statics.certificate),
      certificateKey: Secret.fromSecretNameV2(this, 'brp-haal-centraal-certificate-key-secret', Statics.certificateKey),
      certificateCa: Secret.fromSecretNameV2(this, 'brp-haal-centraal-certificate-ca-secret', Statics.certificateCa),
      bsnHashSalt: Secret.fromSecretNameV2(this, 'brp-haal-centraal-bsn-hash-salt-secret', Statics.bsnHashSalt),
    };

    return env;
  }

  /**
   * Function that validates the incoming profile, checks for partner fields and filters dissolved partnerships.
   * @param idTable Table containing the relevant application-ids (api keys) related to a specific set of fields.
   * @param devMode Wether or not devmode is enabled.
   * @returns The partner filter personen lambda
   */
  private partnerFilterPersonenFunction(idTable: Table, environmentVariables: any, devMode: boolean) {

    const partnerFilterPersonenLambda = new PartnerFilterFunction(this, 'partnerfilterpersonenfunction', {
      timeout: Duration.seconds(30),
      memorySize: 1024,
      environment: {
        BRP_API_KEY_ARN: environmentVariables.brpHaalCentraalApiKeySecret.secretArn,
        LAYER7_ENDPOINT: Statics.layer7EndpointName,
        CERTIFICATE: environmentVariables.certificate.secretArn,
        CERTIFICATE_KEY: environmentVariables.certificateKey.secretArn,
        CERTIFICATE_CA: environmentVariables.certificateCa.secretArn,
        ID_TABLE_NAME: idTable.tableName,
        DEV_MODE: devMode ? 'true' : 'false',
        TRACING_ENABLED: this.configuration.tracing ? 'true' : 'false',
        AWS_XRAY_DEBUG_MODE: this.configuration.branch == 'development' ? 'TRUE' : 'FALSE',
        AWS_XRAY_LOG_LEVEL: this.configuration.branch == 'development' ? SystemLogLevel.DEBUG : SystemLogLevel.INFO,
        AWS_XRAY_CONTEXT_MISSING: 'IGNORE_ERROR',
        DEBUG: this.configuration.devMode ? 'true' : 'false',
      },
      tracing: this.configuration.tracing ? Tracing.ACTIVE : Tracing.DISABLED,
      loggingFormat: LoggingFormat.JSON,
      systemLogLevelV2: this.configuration.devMode ? SystemLogLevel.DEBUG : SystemLogLevel.INFO,
      applicationLogLevelV2: this.configuration.devMode ? ApplicationLogLevel.DEBUG : ApplicationLogLevel.INFO,
    });

    if (this.configuration.tracing) {
      partnerFilterPersonenLambda.role?.addManagedPolicy(ManagedPolicy.fromAwsManagedPolicyName('AWSXRayDaemonWriteAccess'));
    }

    environmentVariables.brpHaalCentraalApiKeySecret.grantRead(partnerFilterPersonenLambda);
    environmentVariables.certificate.grantRead(partnerFilterPersonenLambda);
    environmentVariables.certificateKey.grantRead(partnerFilterPersonenLambda);
    environmentVariables.certificateCa.grantRead(partnerFilterPersonenLambda);
    environmentVariables.layer7Endpoint.grantRead(partnerFilterPersonenLambda);
    idTable.grantReadWriteData(partnerFilterPersonenLambda);

    return partnerFilterPersonenLambda;
  }


  /**
   * Function that validates the incoming profile and forwards (and returns) the request for a subset of fields.
   * @param idTable Table containing the relevant application-ids (api keys) related to a specific set of fields.
   * @param devMode Wether or not devmode is enabled.
   * @returns The subset personen lambda
   */
  private subsetPersonenFunction(idTable: Table, environmentVariables: any, devMode: boolean) {

    const subsetPersonenLambda = new SubsetFunction(this, 'subsetpersonenfunction', {
      timeout: Duration.seconds(30),
      memorySize: 1024,
      environment: {
        BRP_API_KEY_ARN: environmentVariables.brpHaalCentraalApiKeySecret.secretArn,
        LAYER7_ENDPOINT: Statics.layer7EndpointName,
        CERTIFICATE: environmentVariables.certificate.secretArn,
        CERTIFICATE_KEY: environmentVariables.certificateKey.secretArn,
        CERTIFICATE_CA: environmentVariables.certificateCa.secretArn,
        ID_TABLE_NAME: idTable.tableName,
        DEV_MODE: devMode ? 'true' : 'false',
        TRACING_ENABLED: this.configuration.tracing ? 'true' : 'false',
        AWS_XRAY_DEBUG_MODE: this.configuration.branch == 'development' ? 'TRUE' : 'FALSE',
        AWS_XRAY_LOG_LEVEL: this.configuration.branch == 'development' ? SystemLogLevel.DEBUG : SystemLogLevel.INFO,
        AWS_XRAY_CONTEXT_MISSING: 'IGNORE_ERROR',
        DEBUG: this.configuration.devMode ? 'true' : 'false',
      },
      tracing: this.configuration.tracing ? Tracing.ACTIVE : Tracing.DISABLED,
      loggingFormat: LoggingFormat.JSON,
      systemLogLevelV2: this.configuration.devMode ? SystemLogLevel.DEBUG : SystemLogLevel.INFO,
      applicationLogLevelV2: this.configuration.devMode ? ApplicationLogLevel.DEBUG : ApplicationLogLevel.INFO,
    });

    if (this.configuration.tracing) {
      subsetPersonenLambda.role?.addManagedPolicy(ManagedPolicy.fromAwsManagedPolicyName('AWSXRayDaemonWriteAccess'));
    }

    environmentVariables.brpHaalCentraalApiKeySecret.grantRead(subsetPersonenLambda);
    environmentVariables.certificate.grantRead(subsetPersonenLambda);
    environmentVariables.certificateKey.grantRead(subsetPersonenLambda);
    environmentVariables.certificateCa.grantRead(subsetPersonenLambda);
    environmentVariables.layer7Endpoint.grantRead(subsetPersonenLambda);
    idTable.grantReadWriteData(subsetPersonenLambda);

    return subsetPersonenLambda;
  }

  /**
   * Function that validates the incoming profile and forwards the request.
   * @param idTable Table containing the relevant application-ids (api keys) related to a specific set of fields.
   * @param devMode Wether or not devmode is enabled.
   * @returns The personen lambda
   */
  private personenFunction(idTable: Table, environmentVariables: any, devMode: boolean) {

    const personenLambda = new PersonenFunction(this, 'personenfunction', {
      timeout: Duration.seconds(30),
      memorySize: 1024,
      description: 'HAAL CENTRAAL Persoonen endpoint function',
      environment: {
        BRP_API_KEY_ARN: environmentVariables.brpHaalCentraalApiKeySecret.secretArn,
        LAYER7_ENDPOINT: Statics.layer7EndpointName,
        CERTIFICATE: environmentVariables.certificate.secretArn,
        CERTIFICATE_KEY: environmentVariables.certificateKey.secretArn,
        CERTIFICATE_CA: environmentVariables.certificateCa.secretArn,
        ID_TABLE_NAME: idTable.tableName,
        DEV_MODE: devMode ? 'true' : 'false',
        TRACING_ENABLED: this.configuration.tracing ? 'true' : 'false',
        AWS_XRAY_DEBUG_MODE: this.configuration.branch == 'development' ? 'TRUE' : 'FALSE',
        AWS_XRAY_LOG_LEVEL: this.configuration.branch == 'development' ? SystemLogLevel.DEBUG : SystemLogLevel.INFO,
        AWS_XRAY_CONTEXT_MISSING: 'IGNORE_ERROR',
        DEBUG: this.configuration.devMode ? 'true' : 'false',
      },
      tracing: this.configuration.tracing ? Tracing.ACTIVE : Tracing.DISABLED,
      loggingFormat: LoggingFormat.JSON,
      systemLogLevelV2: this.configuration.devMode ? SystemLogLevel.DEBUG : SystemLogLevel.INFO,
      applicationLogLevelV2: this.configuration.devMode ? ApplicationLogLevel.DEBUG : ApplicationLogLevel.INFO,
    });

    if (this.configuration.tracing) {
      personenLambda.role?.addManagedPolicy(ManagedPolicy.fromAwsManagedPolicyName('AWSXRayDaemonWriteAccess'));
    }

    environmentVariables.brpHaalCentraalApiKeySecret.grantRead(personenLambda);
    environmentVariables.certificate.grantRead(personenLambda);
    environmentVariables.certificateKey.grantRead(personenLambda);
    environmentVariables.certificateCa.grantRead(personenLambda);
    environmentVariables.layer7Endpoint.grantRead(personenLambda);
    idTable.grantReadWriteData(personenLambda);

    return personenLambda;
  }

  /**
   * Creates a bucket to store the truststore certificates (.pem file).
   * @returns Truststore bucket and deployment
   */
  private trustStore() {
    // Truststore bucket that contains a .pem file.
    const bucket = new Bucket(this, 'truststore-certs-bucket-api', {
      versioned: true,
    });

    // The .pem contains all certificates (including the relevant trust chain) that are allowed to make a request to the gateway.
    const deployment = new BucketDeployment(this, 'bucket-deployment-truststore-certs-api', {
      sources: [Source.asset('./src/certs/deploy')],
      destinationBucket: bucket,
    });

    return { bucket, deployment };
  }

  /**
   * API Gateway for Haal Centraal BRP.
   * @param cert Certificate linked to custom domain
   * @returns The gateway api.
   */
  private api(cert: Certificate, truststore: Bucket, deployment: BucketDeployment, devmode: boolean) {
    // Rest API with custom domain.
    const api = new RestApi(this, 'api', {
      description: 'API Gateway for Haal Centraal BRP',
      domainName: {
        certificate: cert,
        domainName: this.subdomain.hostedzone.zoneName,
        securityPolicy: SecurityPolicy.TLS_1_2,
        mtls: {
          bucket: truststore,
          key: 'truststore.pem',
        },
      },
      disableExecuteApiEndpoint: !devmode, // Enable execute-api endpoint in devmode
      deployOptions: {
        tracingEnabled: this.configuration.tracing,
      },
    });

    // Wait for deployment to be finished before creating/updating api.
    api.node.addDependency(deployment);

    // Usage plan attached to the api gateway.
    const usagePlan = api.addUsagePlan('plan', {
      description: 'internal use',
    });

    // Api key attached to the usage plan
    const key = new ApiKey(this, 'apikey', {
      description: 'Haal Centraal BRP Api Key',
    });
    usagePlan.addApiKey(key);
    usagePlan.node.addDependency(key);
    usagePlan.addApiStage({
      stage: api.deploymentStage,
    });

    return api;
  }

  private cert() {
    const cert = new Certificate(this, 'api-cert', {
      domainName: this.subdomain.hostedzone.zoneName,
      validation: CertificateValidation.fromDns(this.subdomain.hostedzone),
    });

    return cert;
  }

  /**
   * Stores information about different applications that make use of this API.
   * This includes information like the allowd Haal Centraal BRP Fields.
   * @returns Application ID Table
   */
  private appIdStorage() {
    const appIdStorage = new Table(this, 'app-id-storage', {
      partitionKey: { name: 'id', type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    return appIdStorage;
  }

  /**
   * Audit log of every request for person data, kept for accountability (AVG).
   * One record per person per request, keyed by the hashed BSN and sorted by time.
   * Records are kept indefinitely.
   * @returns Audit log table
   */
  private auditLogStorage() {
    return new Table(this, 'audit-log', {
      partitionKey: { name: 'bsnHash', type: AttributeType.STRING },
      sortKey: { name: 'requestedAt', type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
  }

  /**
   * Give a request lambda what it needs to write the audit log.
   * @param requestFunction Lambda handling person requests
   * @param auditLogTable Audit log table
   * @param bsnHashSalt Secret containing the BSN hash salt
   */
  private addAuditLog(requestFunction: Function, auditLogTable: Table, bsnHashSalt: ISecret) {
    requestFunction.addEnvironment('AUDIT_LOG_TABLE_NAME', auditLogTable.tableName);
    requestFunction.addEnvironment('BSN_HASH_SALT_ARN', bsnHashSalt.secretArn);
    requestFunction.addEnvironment('ENFORCE_AUDIT_LOG_HEADERS', this.configuration.enforceAuditLogHeaders ? 'true' : 'false');
    auditLogTable.grant(requestFunction, 'dynamodb:BatchWriteItem');
    bsnHashSalt.grantRead(requestFunction);
  }

  /**
   * Creates a bucket to store the certificates.
   * @returns Certificate storage bucket
   */
  private certificateStorage() {
    const certificateStorage = new Bucket(this, 'certificate-storage', {
      // Also publish object events to EventBridge (used by the CRL fetch lambda). This does not overlap with the
      // regular S3 notification to the certificate function.
      eventBridgeEnabled: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    return certificateStorage;
  }

  /**
   * On object change (created or removed) in certificate storage,
   * the lambda updates the truststore in the api s3 bucket.
   * @param api rest api
   * @param bucketName bucket name
   * @returns Function that updates the truststore in the api s3 bucket
   */
  private certificateFunction(api: RestApi, bucketName: string, truststoreBucketName: string) {
    const certificateFunction = new CertificatesFunction(this, 'certificate-function', {
      memorySize: 512,
      timeout: Duration.seconds(30),
      environment: {
        CERT_BUCKET_NAME: bucketName,
        CUSTOM_DOMAIN_NAME: api.domainName?.domainName ?? '',
        TRUSTSTORE_BUCKET_NAME: truststoreBucketName,
      },
    });

    return certificateFunction;
  }

  /**
   * Function that runs daily to monitor certificate expiration and send metrics to CloudWatch.
   * @param bucketName certificate storage bucket name
   * @returns Function that monitors certificate expiration
   */
  private certmetricsFunction(bucketName: string) {
    const certmetricsFunction = new CertmetricsFunction(this, 'certmetrics-function', {
      memorySize: 512,
      timeout: Duration.seconds(60),
      description: 'Daily certificate expiration monitoring and metrics',
      environment: {
        CERT_BUCKET_NAME: bucketName,
      },
      tracing: this.configuration.tracing ? Tracing.ACTIVE : Tracing.DISABLED,
      loggingFormat: LoggingFormat.JSON,
      systemLogLevelV2: this.configuration.devMode ? SystemLogLevel.DEBUG : SystemLogLevel.INFO,
      applicationLogLevelV2: this.configuration.devMode ? ApplicationLogLevel.DEBUG : ApplicationLogLevel.INFO,
    });

    if (this.configuration.tracing) {
      certmetricsFunction.role?.addManagedPolicy(ManagedPolicy.fromAwsManagedPolicyName('AWSXRayDaemonWriteAccess'));
    }

    return certmetricsFunction;
  }

  /**
   * Creates a CloudWatch alarm for errors in the PersonenFunction Lambda.
   * @param personenFunction personen function
   * @param certificateFunction certificate function
   * @param certmetricsFunction certificate metrics function
   */
  private createCloudWatchAlarms(
    personenFunction: PersonenFunction,
    certificateFunction: CertificatesFunction,
    certmetricsFunction: CertmetricsFunction,
  ) {
    new ErrorMonitoringAlarm(this, 'personen-function-error-monitoring-alarm', {
      lambda: personenFunction,
      criticality: 'high',
    });
    new ErrorMonitoringAlarm(this, 'certificate-function-error-monitoring-alarm', {
      lambda: certificateFunction,
      criticality: 'high',
    });
    new ErrorMonitoringAlarm(this, 'certmetrics-function-error-monitoring-alarm', {
      lambda: certmetricsFunction,
      criticality: 'medium',
    });

    // Create alarm for certificates expiring within 30 days
    new Alarm(this, 'certificate-expiration-alarm', {
      alarmDescription: 'Alert when certificates are expiring within 30 days',
      metric: new Metric({
        namespace: 'CertificateMonitoring',
        metricName: 'CertificateDaysUntilExpiration',
        statistic: 'Minimum', // Use minimum to catch the certificate that expires soonest
      }),
      threshold: 30,
      comparisonOperator: ComparisonOperator.LESS_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });

    // Create alarm for invalid certificates
    new Alarm(this, 'invalid-certificate-alarm', {
      alarmDescription: 'Alert when invalid certificates are detected',
      metric: new Metric({
        namespace: 'CertificateMonitoring',
        metricName: 'CertificateValidity',
        statistic: 'Minimum', // Use minimum to detect any invalid certificate (value 0)
      }),
      threshold: 1,
      comparisonOperator: ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
  }
}
