const { GemeenteNijmegenCdkApp } = require('@gemeentenijmegen/projen-project-type');
const project = new GemeenteNijmegenCdkApp({
  cdkVersion: '2.1.0',
  defaultReleaseBranch: 'main',
  name: 'haal-centraal-brp',
  deps: [
    '@gemeentenijmegen/aws-constructs',
    '@gemeentenijmegen/utils',
    '@aws-sdk/client-s3',
    '@aws-sdk/client-apigatewayv2',
    '@aws-sdk/client-cloudwatch',
    '@aws-sdk/lib-dynamodb',
    '@aws-sdk/client-dynamodb',
    '@peculiar/x509@1.14.3',
    'reflect-metadata@0.2.2',
    'https',
    'node-fetch',
    'dotenv',
    '@aws-lambda-powertools/tracer',
    '@aws-lambda-powertools/logger',
    '@types/aws-lambda',
    '@gemeentenijmegen/projen-project-type',
  ],
  devDeps: [
    'aws-sdk-client-mock',
    'jest-aws-client-mock',
  ],
  depsUpgradeOptions: {
    workflowOptions: {
      branches: ['development'],
      labels: ['auto-merge'],
    },
  },
  // @peculiar/x509 ships type definitions that reference DOM WebCrypto types (not part of the node lib)
  tsconfigDev: {
    compilerOptions: {
      skipLibCheck: true,
    },
  },
  tsconfig: {
    compilerOptions: {
      skipLibCheck: true,
    },
  },
  jestOptions: {
    jestConfig: {
      setupFiles: ['dotenv/config'],
    },
  },
});
project.synth();
