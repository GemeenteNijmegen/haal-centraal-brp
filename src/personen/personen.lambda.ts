import { Logger } from '@aws-lambda-powertools/logger';
import { Tracer } from '@aws-lambda-powertools/tracer';
import type { Subsegment } from 'aws-xray-sdk-core';
import { AuditLog } from './auditLog';
import { callHaalCentraal } from './callHaalCentraal';
import { checkCertificateBinding, computeClientCertFingerprint, extractClientCertPem, isBindingRejected } from './certBinding';
import { checkCertificateRevocation } from './certRevocation';
import { initSecrets, PersonenSecrets } from './initSecrets';
import { createErrorResponse } from './subset/errors/error-response';
import { SubsetError } from './subset/errors/subset-errors';
import { getApplicationProfile, validateFields } from './validateFields';

let secrets: PersonenSecrets;
let init = initSecrets();
let tracer: Tracer | undefined;

const logger = new Logger({ serviceName: 'HaalCentraal' });

if (process.env.TRACING_ENABLED) {
  tracer = new Tracer({ serviceName: 'haalcentraal-personen', captureHTTPsRequests: true });
}

export async function handler(event: any): Promise<any> {
  const segment = tracer?.getSegment(); // This is the facade segment (the one that is created by AWS Lambda)
  let subsegment: Subsegment | undefined;
  if (tracer && segment) {
    // Create subsegment for the function & set it as active
    subsegment = segment.addNewSubsegment(`## ${process.env._HANDLER}`);
    tracer.setSegment(subsegment);
  }
  tracer?.annotateColdStart();
  tracer?.addServiceNameAnnotation();

  // Add the API key as an annotation
  const apiKeyId = event.requestContext.identity.apiKeyId;
  tracer?.putAnnotation('API Key ID', apiKeyId);

  try {
    if (!secrets) {
      secrets = await init;
    }

    const request = JSON.parse(event.body);
    const apiKey = event.requestContext.identity.apiKey;

    const profile = await getApplicationProfile(apiKey);

    logger.info('Request info', {
      application: profile.name,
      type: request.type,
    });

    // Certificate-to-API-key binding check, controlled by CERT_BINDING_MODE (off / log-only / enforce).
    const clientCertPem = extractClientCertPem(event);
    const fingerprint = computeClientCertFingerprint(clientCertPem);
    const bindingMatched = await checkCertificateBinding({
      fingerprint,
      allowedFingerprints: profile.fingerprints,
      profileName: profile.name,
      apiKeyId,
    });
    if (isBindingRejected(bindingMatched)) {
      return {
        statusCode: '403', //Forbidden
        body: 'Client certificate not accepted',
        headers: { 'Content-Type': 'text/plain' },
      };
    }

    // Certificate revocation check (CRL), controlled by the REVOCATION_MODE feature flag (off / log-only / enforce).
    const revocation = await checkCertificateRevocation({ clientCertPem, profileName: profile.name, apiKeyId });
    if (!revocation.allowed) {
      return {
        statusCode: '403', //Forbidden
        body: 'Client certificate not accepted',
        headers: { 'Content-Type': 'text/plain' },
      };
    }

    const validProfile = validateFields(request.fields, profile.fields);

    if (validProfile) {
      const auditLog = await AuditLog.start(event, {
        application: profile.name,
        requestType: request.type ?? 'unknown',
        fields: request.fields,
        salt: secrets.bsnHashSalt,
        requestBsns: AuditLog.requestedBsns(request),
      });

      const result = await callHaalCentraal(event.body, secrets);

      if (result.statusCode >= 200 && result.statusCode < 300) {
        await auditLog.write(parseJson(result.body));
      }
      return result;
    } else {
      return {
        statusCode: '403', //Forbidden
        body: 'Mismatch in application/profile',
        headers: { 'Content-Type': 'text/plain' },
      };
    }
  } catch (error) {
    if (error instanceof SubsetError) {
      return createErrorResponse(error, logger);
    }
    console.error(error);
    return {
      statusCode: 500,
      body: 'Internal Server Error',
      headers: { 'Content-Type': 'text/plain' },
    };
  } finally {
    if (tracer && segment && subsegment) {
      // Close subsegment (the AWS Lambda one is closed automatically)
      subsegment.close();
      // Set back the facade segment as active again
      tracer?.setSegment(segment);
    }
  }
}

function parseJson(body: string): any {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}
