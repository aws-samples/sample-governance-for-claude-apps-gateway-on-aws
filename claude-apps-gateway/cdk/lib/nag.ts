// cdk-nag (AwsSolutions pack): why each finding the stack still raises is accepted. Applied by
// bin/app.ts when you synth with `-c nag=true`, and by test/nag.test.ts, which fails on any finding without a reason
// here. Deployed templates don't carry these: a normal deploy neither runs the checks nor adds their metadata.
import type { Stack } from 'aws-cdk-lib';
import { NagSuppressions, type NagPackSuppression } from 'cdk-nag';
/** cdk-nag's regex form for appliesTo: an ECMA-262 regex literal as a string. */
const re = (body: string) => ({ regex: `/^${body}$/g` });

export function addNagSuppressions(stack: Stack): void {
  // Suppress on a resource only where it exists (pass 1 has only the repository; Multi-AZ and the flow log are options).
  const at = (path: string, suppressions: NagPackSuppression[]) => {
    const full = `/${stack.node.path}/${path}`;
    if (stack.node.findAll().some((c) => `/${c.node.path}` === full)) NagSuppressions.addResourceSuppressionsByPath(stack, full, suppressions);
  };
  at('Gateway/TaskDef/Resource', [{ id: 'AwsSolutions-ECS2', reason:
    'The plain environment variables hold no secret: the log level, the config directory, the database host name, the ' +
    'loopback switch for the collector sidecar, and the collector\'s configuration. Every secret (JWT signing secret, OIDC ' +
    'client secret, database user and password, admin keys, TLS key) is injected from Secrets Manager.' }]);
  at('Cluster/Resource', [{ id: 'AwsSolutions-ECS4', reason:
    'Risk: without Container Insights there are no per-task CPU, memory or network metrics, so a single misbehaving task is ' +
    'harder to spot. It is limited: the service still reports CPU and memory in AWS/ECS, the gateway sends its own request ' +
    'metrics over OTLP, and the load balancer health check replaces unhealthy tasks. Turn it on with -c containerInsights=true ' +
    '(CONTAINER_INSIGHTS=true); it is billed as custom metrics.' }]);
  at('Db/Resource', [
    { id: 'AwsSolutions-RDS3', reason:
      'Risk: an Availability Zone outage, or an instance failure, takes the database down until RDS replaces the instance or you ' +
      'restore it; sign-ins and spend checks fail meanwhile. It is limited: the database holds short-lived sign-in state and ' +
      'spend counters, with 7 days of automated backups, deletion protection and a final snapshot. Turn on Multi-AZ with ' +
      '-c dbMultiAz=true (DB_MULTI_AZ=true) for a deployment people depend on; it runs a standby instance.' },
    { id: 'AwsSolutions-RDS11', reason:
      'The database is in private subnets and not publicly accessible, and its security group admits only the gateway ' +
      'tasks\' security group on 5432. A different port adds no protection those controls don\'t already give.' },
  ]);
  at('Db/Secret/Resource', [{ id: 'AwsSolutions-SMG4', reason:
    'The gateway reads the database password when a task starts. Automatic rotation would change it under running tasks, ' +
    'whose new connections would then fail until they restart. Rotate it with a planned redeploy instead.' }]);
  at('JwtSecret/Resource', [{ id: 'AwsSolutions-SMG4', reason:
    'This key signs the gateway\'s session tokens. Rotating it signs every person out, so it is rotated on purpose (new ' +
    'value, then a redeploy), not on a schedule.' }]);
  at('OidcClientSecret/Resource', [{ id: 'AwsSolutions-SMG4', reason:
    'The value is the identity provider\'s app client secret, issued by the identity provider (Amazon Cognito by default). ' +
    'Secrets Manager can\'t rotate it; rotate it at the identity provider and store the new value here.' }]);
  at('TaskRole/DefaultPolicy/Resource', [
    { id: 'AwsSolutions-IAM5', appliesTo: ['Resource::*'], reason:
      'Resource "*" carries only cloudwatch:PutMetricData. Its one resource type, dataset, is optional, and an account has one ' +
      'dataset per Region (default), so "*" grants no more. A cloudwatch:namespace condition (StringEqualsIfExists) limits an ' +
      'API call to the gateway\'s namespace; the collector\'s OTLP ingest carries no namespace.' },
    { id: 'AwsSolutions-IAM5', appliesTo: [re('Resource::arn:aws:bedrock:(us-east-1|us-east-2|us-west-2)::foundation-model\\/anthropic\\.\\*')], reason:
      'bedrock:InvokeModel, InvokeModelWithResponseStream and CountTokens on the Anthropic foundation models in the three Regions ' +
      'US geo inference profiles route among (us-east-1, us-east-2, us-west-2), so a model added to the catalog works without a ' +
      'policy change.' },
    { id: 'AwsSolutions-IAM5', appliesTo: [re('Resource::arn:aws:bedrock:[a-z0-9-]+:[^:]*:inference-profile\\/us\\.anthropic\\.\\*')], reason:
      'The same Bedrock actions on this account\'s us.anthropic.* inference profiles in the gateway\'s Region, the profiles ' +
      'gateway.yaml routes to.' },
  ]);
  at('Gateway/TaskDef/ExecutionRole/DefaultPolicy/Resource', [{ id: 'AwsSolutions-IAM5', reason:
    'ecr:GetAuthorizationToken supports no resource-level permissions; AWS requires Resource "*". The image pulls ' +
    '(ecr:BatchGetImage, GetDownloadUrlForLayer) are limited to the gateway\'s repository.', appliesTo: ['Resource::*'] }]);
  at('AlbAccessLogs/Resource', [{ id: 'AwsSolutions-S1', reason:
    'Risk: no record of each read of the load balancer\'s access logs in this bucket. It is limited: the bucket is the log ' +
    'destination itself, private (public access blocked), encrypted, TLS-only, and its objects expire after 90 days; ' +
    'CloudTrail management events still record changes to the bucket. Turn on CloudTrail data events for it if your policy ' +
    'requires an object-level record.' }]);
  // The endpoints' security group admits the VPC's own range on 443; that range is a token at synth, which EC23 can't read.
  at('VpceSg/Resource', [{ id: 'CdkNagValidationFailure', reason:
    'The only ingress rule is the VPC\'s own CIDR on 443 (the interface endpoints), a CloudFormation reference that ' +
    'AwsSolutions-EC23 can\'t evaluate at synth. It is never 0.0.0.0/0.', appliesTo: ['AwsSolutions-EC23'] }]);
  // A public gateway may admit 0.0.0.0/0 on 443 (Claude Desktop from anywhere) by choice; see the reason.
  at('Gateway/LB/SecurityGroup/Resource', [{ id: 'AwsSolutions-EC23', reason:
    'Only with connectivity=public and ingressCidr 0.0.0.0/0, chosen so Claude Desktop works without a VPN. 443 is ' +
    'behind the WAF (IP reputation, known bad inputs, unknown paths, rate limits), and every gateway route except the ' +
    'sign-in pages and health checks needs a session. 8443 is opened to 0.0.0.0/0 only when adminIngressCidrs says so, ' +
    'and then requires a client certificate from the admin CA and an admin key.' }]);
}
