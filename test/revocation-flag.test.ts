import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { ApiStack } from '../src/ApiStack';
import { Configuration } from '../src/Configuration';
import { RevocationMode } from '../src/revocation/mode';

const mockEnv = {
  account: '123456789012',
  region: 'eu-central-1',
};

function synth(revocationCheck?: RevocationMode): Template {
  const config: Configuration = {
    branch: 'test',
    buildEnvironment: mockEnv,
    deploymentEnvironment: mockEnv,
    devMode: true,
    revocationCheck,
  };
  const app = new App();
  const stack = new ApiStack(app, 'api-stack', { env: mockEnv, configuration: config });
  return Template.fromStack(stack);
}

function lambdaEnvironments(template: Template): Array<Record<string, any>> {
  return Object.values(template.findResources('AWS::Lambda::Function'))
    .map((resource: any) => resource.Properties.Environment?.Variables ?? {});
}

describe('revocation check feature flag', () => {
  it.each([undefined, 'off'] as const)('is off (%s): lambdas get REVOCATION_MODE=off and the daily rule is disabled', (flag) => {
    const template = synth(flag);

    template.hasResourceProperties('AWS::Events::Rule', {
      Description: Match.stringLikeRegexp('CRL fetch'),
      State: 'DISABLED',
    });
    const withMode = lambdaEnvironments(template).filter(env => 'REVOCATION_MODE' in env);
    expect(withMode).toHaveLength(4); // 3 request lambdas + crl fetch lambda
    expect(withMode.every(env => env.REVOCATION_MODE === 'off')).toBe(true);
  });

  it('log-only: passes the mode to all lambdas and enables the daily rule', () => {
    const template = synth('log-only');

    template.hasResourceProperties('AWS::Events::Rule', {
      Description: Match.stringLikeRegexp('CRL fetch'),
      State: 'ENABLED',
    });
    const withMode = lambdaEnvironments(template).filter(env => 'REVOCATION_MODE' in env);
    expect(withMode).toHaveLength(4);
    expect(withMode.every(env => env.REVOCATION_MODE === 'log-only')).toBe(true);
  });

  it('never configures overlapping S3 notifications on a bucket (S3 rejects this at deploy time)', () => {
    const template = synth('log-only');

    const notifications = Object.values(template.findResources('Custom::S3BucketNotifications'));
    expect(notifications.length).toBeGreaterThan(0);
    for (const notification of notifications as any[]) {
      const lambdaConfigs = notification.Properties.NotificationConfiguration.LambdaFunctionConfigurations ?? [];
      const events = lambdaConfigs.flatMap((config: any) => config.Events);
      expect(new Set(events).size).toBe(events.length);
    }
  });

  it('triggers the CRL fetch lambda on certificate changes via EventBridge, disabled when the flag is off', () => {
    const pattern = {
      EventPattern: {
        'source': ['aws.s3'],
        'detail-type': ['Object Created', 'Object Deleted'],
      },
    };

    synth('log-only').hasResourceProperties('AWS::Events::Rule', { ...pattern, State: 'ENABLED' });
    synth('off').hasResourceProperties('AWS::Events::Rule', { ...pattern, State: 'DISABLED' });
    synth('off').hasResourceProperties('Custom::S3BucketNotifications', {
      NotificationConfiguration: Match.objectLike({ EventBridgeConfiguration: {} }),
    });
  });

  it('creates the revocation table with TTL and the alarms', () => {
    const template = synth();

    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { MetricName: 'RevokedCertificatePresented', Namespace: 'CertificateRevocation' });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { MetricName: 'RevocationCheckUnavailable', Namespace: 'CertificateRevocation' });
  });
});
