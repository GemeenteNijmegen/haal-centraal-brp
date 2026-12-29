import { CertBindingMode } from './personen/bindingMode';
import { RevocationMode } from './revocation/mode';
import { Statics } from './Statics';

/**
 * Adds a configuration field to another interface
 */
export interface Configurable {
  configuration: Configuration;
}

/**
 * Environment object (required fields)
 */
export interface Environment {
  account: string;
  region: string;
}

/**
 * Basic configuration options per environment
 */
export interface Configuration {
  /**
   * Branch name for the applicible branch (this branch)
   */
  branch: string;

  /**
   * The pipeline will run from this environment
   *
   * Use this environment for your initial manual deploy
   */
  buildEnvironment: Environment;

  /**
   * Environment to deploy the application to
   *
   * The pipeline (which usually runs in the build account) will
   * deploy the application to this environment. This is usually
   * the workload AWS account in our default region.
   */
  deploymentEnvironment: Environment;

  /**
   * Dev-mode
   *
   * In dev-mode, we accept self-signed certificates, so this can never be active in prod!
   */
  devMode: boolean;

  /**
   * Tracing
   *
   * Use AWS X-ray tracing functionality
   */
  tracing?: boolean;

  /**
   * Feature flag for the client certificate revocation check (CRL).
   *
   * - off (default): nothing changes, no checks and no schedule
   * - log-only: statuses are fetched and checked, mismatches are logged and measured, requests are never blocked
   * - enforce: revoked (or unverifiable) certificates are rejected with a 403
   */
  revocationCheck?: RevocationMode;

  /**
   * Feature flag for the certificate-to-API-key binding check.
   *
   * - off: the check is skipped
   * - log-only (default): mismatches are logged and measured, requests are never blocked
   * - enforce: a mismatch is rejected with a 403
   */
  certBindingCheck?: CertBindingMode;

  /**
   * Reject requests without a gebruiker or doelbinding header
   *
   * When false, missing values are logged as 'onbekend' and reported
   * with the MissingAuditLogHeaders metric.
   */
  enforceAuditLogHeaders?: boolean;

}


const EnvironmentConfigurations: { [key: string]: Configuration } = {
  development: {
    branch: 'development',
    buildEnvironment: Statics.gnBuildEnvironment,
    deploymentEnvironment: Statics.gnHaalCentraalBrpDevEnvironment,
    devMode: true,
    tracing: true,
    revocationCheck: 'log-only',
    certBindingCheck: 'log-only',
    enforceAuditLogHeaders: false,
  },
  acceptance: {
    branch: 'acceptance',
    buildEnvironment: Statics.gnBuildEnvironment,
    deploymentEnvironment: Statics.gnHaalCentraalBrpAccpEnvironment,
    devMode: false,
    tracing: true,
    certBindingCheck: 'log-only',
    enforceAuditLogHeaders: false,
  },
  main: {
    branch: 'main',
    buildEnvironment: Statics.gnBuildEnvironment,
    deploymentEnvironment: Statics.gnHaalCentraalBrpProdEnvironment,
    devMode: false,
    tracing: true,
    certBindingCheck: 'log-only',
    enforceAuditLogHeaders: false,
  },
};

/**
 * Retrieve a configuration object by passing a branch string
 *
 * **NB**: This retrieves the subobject with key `branchName`, not
 * the subobject containing the `branchName` as the value of the `branch` key
 *
 * @param branchName the branch for which to retrieve the environment
 * @returns the configuration object for this branch
 */
export function getEnvironmentConfiguration(branchName: string): Configuration {
  const conf = EnvironmentConfigurations[branchName];
  if (!conf) {
    throw Error(`No configuration found for branch ${branchName}`);
  }
  validateConfig(conf);
  return conf;
}

function validateConfig(config: Configuration) {
  if (config.devMode) {
    if (config.branch != 'development') {
      throw Error('Dev mode is not allowed for environments other than dev');
    }
  }
}
