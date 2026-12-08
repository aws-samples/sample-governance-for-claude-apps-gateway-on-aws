// cdk-nag (AwsSolutions pack): why each finding the stack still raises is accepted. Applied by bin/app.ts when you
// synth with `-c nag=true`, and by test/nag.test.ts, which fails on any finding without a reason here. Deployed
// templates don't carry these: a normal deploy neither runs the checks nor adds their metadata.
import { AspectPriority, Aspects, type Stack } from 'aws-cdk-lib';
import { NagSuppressions, type NagPackSuppression } from 'cdk-nag';

/** cdk-nag's regex form for appliesTo: an ECMA-262 regex literal as a string. */
const re = (body: string) => ({ regex: `/^${body}$/g` });
const ARN = '[^:]*:[^:]*'; // region:account (either may be empty, e.g. IAM or budgets)
const LAMBDA_LOGS = [
  'Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole',
  'Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole',
];

/** One IAM5 suppression: the wildcard resources or actions it covers, and why, naming the exact actions. */
const iam5 = (appliesTo: NagPackSuppression['appliesTo'], reason: string): NagPackSuppression => ({ id: 'AwsSolutions-IAM5', appliesTo, reason });

/** The API Lambda's role: one entry per wildcard, each naming the actions it carries (which appear depends on the
 *  configuration: people management, managed editing, mTLS). Resource types are as the Service Authorization Reference lists them. */
const API_WILDCARDS: NagPackSuppression[] = [
  iam5(['Resource::*'], 'Resource "*" carries only these actions. With no resource type, so IAM accepts only "*": ec2:DescribeNatGateways, ' +
    'DescribeSecurityGroups, DescribeSubnets, DescribeVpcBlockPublicAccessExclusions, DescribeVpcBlockPublicAccessOptions, ' +
    'DescribeVpcEndpoints, DescribeVpcs; elasticloadbalancing:DescribeListeners, DescribeLoadBalancers, DescribeTargetGroups, ' +
    'DescribeTargetHealth; ecs:DescribeTaskDefinition, ListTaskDefinitions; wafv2:ListWebACLs; secretsmanager:ListSecrets (metadata, ' +
    'no values); pricing:GetProducts; servicequotas:ListServiceQuotas; bedrock:GetAccountDataRetention, ' +
    'GetModelInvocationLoggingConfiguration, ListEnforcedGuardrailsConfiguration, ListInferenceProfiles. ' +
    'With only an optional resource type, and reading the whole account: bedrock:ListGuardrails ' +
    '(guardrail), ce:GetCostAndUsage (billingview), cloudwatch:GetMetricData and ListMetrics (dataset; an account has one per Region). ' +
    'ecs:ListTasks takes only a container instance, which Fargate has none of; an ecs:cluster condition limits it to the gateway cluster. ' +
    'All are reads.'),
  iam5([re(`Resource::arn:aws:logs:${ARN}:log-group:[A-Za-z0-9/_.-]+:\\*`)], 'logs:StartQuery, GetQueryResults and FilterLogEvents on the ' +
    'gateway\'s audit log group and its WAF log group (StartQuery and GetQueryResults also on the gateway\'s client-events log group, and on ' +
    'the Bedrock invocation log group with CONSOLE_INVOCATION_LOGS), and logs:DescribeLogStreams on the WAF log group. The :* suffix is the log ' +
    'streams inside each named group.'),
  iam5([re('Resource::<BuildLogs[A-Za-z0-9]*\\.Arn>:\\*')], 'logs:GetLogEvents on the log streams of this stack\'s CodeBuild log group ' +
    '(build and check progress).'),
  iam5([re('Resource::<QuotaDbSettingsFn[A-Za-z0-9]*\\.Arn>:\\*')], 'lambda:InvokeFunction on this stack\'s ' +
    'quota database settings function, including its versions (the :* suffix); the function alone may change the pause window.'),
  iam5([re('Resource::<DeployFn[A-Za-z0-9]*\\.Arn>:\\*')], 'lambda:InvokeFunction on this stack\'s deploy function, including its ' +
    'versions (the :* suffix).'),
  iam5([re('Resource::<DirectoryBucket[A-Za-z0-9]*\\.Arn>\\/(queries|telemetry)\\/\\*')], 's3:GetObject and PutObject on two object ' +
    'prefixes of this stack\'s directory bucket: queries/ (recorded query results) and telemetry/ (cached telemetry lists).'),
  iam5([re('Resource::arn:<AWS::Partition>:s3:::[a-z0-9.-]+\\/console\\/(people|drafts|checks|deploys)\\/\\*'),
    re('Resource::<ConfigBucket[A-Za-z0-9]*\\.Arn>\\/console\\/(people|drafts|checks|deploys)\\/\\*')],
  'Object prefixes in the Admin Center\'s config bucket: s3:GetObject and PutObject on console/people/ (offboarding records) and ' +
    'console/deploys/ (deploy records), plus DeleteObject on console/drafts/ (drafts), and PutObject only on console/checks/ ' +
    '(check requests). The bucket\'s other objects, gateway.yaml among them, aren\'t written here.'),
  iam5([re(`Resource::arn:aws:secretsmanager:${ARN}:secret:[A-Za-z0-9-]+-admin-(read-key|write-key|mtls-client)-\\*`)],
    'secretsmanager:GetSecretValue on three named secrets: the gateway admin API\'s read key, its write key (people management only) ' +
    'and the admin mTLS client certificate. The -* is the six-character suffix Secrets Manager adds to every secret\'s ARN.'),
  iam5([re(`Resource::arn:aws:secretsmanager:${ARN}:secret:(?![A-Za-z0-9-]+-admin-(read-key|write-key|mtls-client)-\\*$)[A-Za-z0-9-]+-\\*`)], 'secretsmanager:ListSecretVersionIds on the ' +
    'gateway\'s secrets (names starting with the gateway name): version dates for the Security page, never values.'),
  iam5([re(`Resource::arn:aws:cloudformation:${ARN}:stack\\/[A-Za-z0-9-]+\\/\\*`)], 'cloudformation:DescribeStacks and DescribeStackEvents ' +
    'on the gateway stack. The /* is the stack ID AWS generates.'),
  iam5([re('Resource::arn:aws:iam::[^:]*:role\\/[A-Za-z0-9-]+-TaskRole\\*')], 'iam:SimulatePrincipalPolicy on the gateway\'s task role, ' +
    'whose name CloudFormation completes with a generated suffix: the Models page checks which models the role may call.'),
  iam5([re(`Resource::arn:aws:bedrock:${ARN}:(foundation-model\\/anthropic\\.\\*|inference-profile\\/\\*anthropic\\.\\*)`)],
    'bedrock:InvokeModel for the Models page\'s reachability probe, a 5-token request: this account\'s inference profiles for the ' +
    'Anthropic model family, and the Anthropic foundation models in any Region, because an inference profile routes a request to a ' +
    'Region of its geography. New models work without a policy change.'),
  iam5([re(`Resource::arn:aws:bedrock:${ARN}:guardrail\\/\\*`)], 'bedrock:GetGuardrail on guardrails in this Region of any account: an ' +
    'organization-enforced guardrail lives in the management account, and its ID is known only at run time ' +
    '(ListEnforcedGuardrailsConfiguration). Read-only.'),
  iam5([re(`Resource::arn:aws:acm:${ARN}:certificate\\/\\*`)], 'acm:DescribeCertificate in this account and Region: the Security page ' +
    'finds the gateway\'s certificate at run time, from the gateway stack\'s output or its load balancer\'s HTTPS listener.'),
  iam5([re(`Resource::arn:aws:cloudwatch:${ARN}:alarm:\\*`)], 'cloudwatch:DescribeAlarms, which requires the alarm resource type, on ' +
    'this Region\'s alarms in this account (the /monitoring/alarms route).'),
  iam5([re(`Resource::arn:aws:rds:${ARN}:db:\\*`)], 'rds:DescribeDBInstances in this account and Region: the Network page finds the ' +
    'gateway\'s database by its VPC; CloudFormation generates its identifier.'),
  iam5([re('Resource::arn:aws:budgets::[^:]*:budget\\/\\*')], 'budgets:ViewBudget on this account\'s budgets, whose names the account\'s ' +
    'owners choose: the Cost page. Read-only.'),
  iam5([re(`Resource::arn:aws:wafv2:${ARN}:regional\\/webacl\\/[A-Za-z0-9-]+\\/\\*`)], 'wafv2:GetWebACL on the gateway\'s web ACL. The /* ' +
    'is the ID AWS generates.'),
];

/** Suppressions for one resource, added only when that resource exists in this configuration. */
function at(stack: Stack, path: string, suppressions: NagPackSuppression[]): void {
  const full = `/${stack.node.path}/${path}`;
  if (stack.node.findAll().some((c) => `/${c.node.path}` === full)) NagSuppressions.addResourceSuppressionsByPath(stack, full, suppressions);
}

export function addNagSuppressions(stack: Stack, opts: { customDomain: boolean }): void {
  const logsPolicy = (fn: string): NagPackSuppression => ({ id: 'AwsSolutions-IAM4', appliesTo: LAMBDA_LOGS,
    reason: `${fn} writes its own logs with AWS's standard Lambda logging policy (logs:CreateLogStream and PutLogEvents; with ` +
      'the API in a VPC, also its network interfaces). Its log group is created by this stack with a set retention.' });
  for (const fn of ['ApiFn', 'AdminSeatFn', 'DirectoryRefreshFn', 'DeployFn', 'CustomMessageFn', 'QuotaDb/MigrateFn', 'QuotaDb/SettingsFn', 'InvocationLogs/Fn']) {
    at(stack, `${fn}/ServiceRole/Resource`, [logsPolicy(fn)]);
  }
  at(stack, 'ApiFn/ServiceRole/DefaultPolicy/Resource', API_WILDCARDS);
  // CDK moves the statements past IAM's inline policy size limit into managed OverflowPolicyN policies, in a mutating
  // aspect at synth time. They carry the same grants, so they get the same reasons, after that aspect and before the checks.
  Aspects.of(stack).add({ visit: (c) => {
    if (/\/ApiFn\/ServiceRole\/OverflowPolicy\d+$/.test(c.node.path)) NagSuppressions.addResourceSuppressions(c, API_WILDCARDS, true);
  } }, { priority: AspectPriority.MUTATING + 100 });
  at(stack, 'DirectoryRefreshFn/ServiceRole/DefaultPolicy/Resource', [
    iam5(['Resource::*'], 'Resource "*" carries only cloudwatch:GetMetricData and ListMetrics (reads). Their one resource type, dataset, ' +
      'is optional, and an account has one dataset per Region (default), so "*" grants no more.'),
    iam5([re('Resource::<DirectoryBucket[A-Za-z0-9]*\\.Arn>\\/telemetry\\/\\*')], 's3:GetObject and PutObject on the telemetry/ ' +
      'prefix of this stack\'s directory bucket.'),
    iam5([re(`Resource::arn:aws:secretsmanager:${ARN}:secret:[A-Za-z0-9-]+-admin-(read-key|write-key|mtls-client)-\\*`)],
      'secretsmanager:GetSecretValue on the gateway admin API\'s read key, write key and mTLS client ' +
      'certificate, with spend cap requests and people management on: at the start of a month the refresher puts back the caps of ' +
      '"this month only" approvals. The -* is the six-character suffix Secrets Manager adds to every secret\'s ARN.'),
  ]);
  at(stack, 'DeployFn/ServiceRole/DefaultPolicy/Resource', [
    iam5([re(`Resource::arn:aws:cloudformation:${ARN}:stack\\/[A-Za-z0-9-]+\\/\\*`)], 'cloudformation:UpdateStack and DescribeStacks on ' +
      'the gateway stack; the /* is the stack ID AWS generates. A Deny statement stops it from passing a role to CloudFormation.'),
    iam5([re(`Resource::arn:aws:ssm:${ARN}:parameter\\/cdk-bootstrap\\/\\*`)], 'ssm:GetParameters on the CDK bootstrap version ' +
      'parameters, which CloudFormation resolves on every update of a CDK stack. Read-only.'),
  ]);
  at(stack, 'GatewayBuild/Role/DefaultPolicy/Resource', [
    iam5(['Resource::*'], 'Resource "*" carries only ecr:GetAuthorizationToken, which has no resource type. Image pulls and pushes are ' +
      'granted on the gateway\'s ECR repository only.'),
    iam5(['Action::s3:GetBucket*', 'Action::s3:GetObject*', 'Action::s3:List*',
      re('Resource::arn:<AWS::Partition>:s3:::[a-z0-9.-]+\\/console\\/(build|checks)\\/\\*')], 'CDK\'s grantRead on two prefixes of ' +
      'the config bucket, console/build/ (build requests) and console/checks/ (check requests): s3:GetObject*, GetBucket* and List*, ' +
      'all reads.'),
    iam5([re(`Resource::arn:<AWS::Partition>:codebuild:${ARN}:report-group\\/<[A-Za-z0-9]+>-\\*`),
      re(`Resource::arn:<AWS::Partition>:logs:${ARN}:log-group:\\/aws\\/codebuild\\/<[A-Za-z0-9]+>:\\*`)], 'The grants CDK gives every ' +
      'CodeBuild project for its own report groups and the log streams of its own log group.'),
  ]);
  at(stack, 'GatewayBuild/Resource', [{ id: 'AwsSolutions-CB4',
    reason: 'Risk: the project encrypts with AWS managed keys, so no key policy of your own limits who can decrypt; IAM is the only ' +
      'check. It is limited: the project produces no artifacts (it pushes an image to the gateway\'s ECR repository), its logs hold ' +
      'build steps and the config check\'s output, which runs on dummy secret values, and it reads only two prefixes of the config ' +
      'bucket. Set an encryptionKey on the project if your policy requires a customer managed key.' }]);
  // The quota database (lib/quota-db.ts).
  at(stack, 'QuotaDb/Cluster/Resource', [{ id: 'AwsSolutions-RDS6',
    reason: 'IAM database authentication governs direct connections, and nothing connects directly: the security group admits no ' +
      'traffic, and the only client is the RDS Data API, which the functions call with IAM (rds-data actions on this cluster only) and ' +
      'which signs in with the master secret RDS manages and rotates in Secrets Manager.' }]);
  at(stack, 'QuotaDb/MigrateProvider/framework-onEvent/ServiceRole/Resource', [{ id: 'AwsSolutions-IAM4', appliesTo: LAMBDA_LOGS,
    reason: 'CDK\'s custom resource provider framework function; its role and logging policy are created by CDK.' }]);
  at(stack, 'QuotaDb/MigrateProvider/framework-onEvent/ServiceRole/DefaultPolicy/Resource', [{ id: 'AwsSolutions-IAM5',
    reason: 'CDK\'s provider framework invokes the schema migration function, including its versions (the :* suffix).',
    appliesTo: [re('Resource::<[A-Za-z0-9]+\\.Arn>:\\*')] }]);
  // Bedrock model invocation logging, metadata only (lib/invocation-logs.ts).
  at(stack, 'InvocationLogs/Fn/ServiceRole/DefaultPolicy/Resource', [
    iam5(['Resource::*'], 'Resource "*" carries only bedrock:GetModelInvocationLoggingConfiguration, PutModelInvocationLoggingConfiguration ' +
      'and DeleteModelInvocationLoggingConfiguration, which have no resource type (Service Authorization Reference), so IAM accepts only ' +
      '"*". The function changes the setting only when it is off or already this stack\'s, and passes only the stack\'s own logging role ' +
      '(iam:PassRole on that role, to bedrock.amazonaws.com only).'),
  ]);
  at(stack, 'InvocationLogs/Provider/framework-onEvent/ServiceRole/Resource', [{ id: 'AwsSolutions-IAM4', appliesTo: LAMBDA_LOGS,
    reason: 'CDK\'s custom resource provider framework function; its role and logging policy are created by CDK.' }]);
  at(stack, 'InvocationLogs/Provider/framework-onEvent/ServiceRole/DefaultPolicy/Resource', [{ id: 'AwsSolutions-IAM5',
    reason: 'CDK\'s provider framework invokes the invocation logging function, including its versions (the :* suffix).',
    appliesTo: [re('Resource::<[A-Za-z0-9]+\\.Arn>:\\*')] }]);
  at(stack, 'AdminSeatProvider/framework-onEvent/ServiceRole/Resource', [{ id: 'AwsSolutions-IAM4', appliesTo: LAMBDA_LOGS,
    reason: 'CDK\'s custom resource provider framework function; its role and logging policy are created by CDK.' }]);
  at(stack, 'AdminSeatProvider/framework-onEvent/ServiceRole/DefaultPolicy/Resource', [{ id: 'AwsSolutions-IAM5',
    reason: 'CDK\'s provider framework invokes the admin seat function, including its versions (the :* suffix).',
    appliesTo: [re('Resource::<[A-Za-z0-9]+\\.Arn>:\\*')] }]);
  // CDK's BucketDeployment custom resource: its function, runtime and grants are CDK's.
  const deploy = stack.node.findAll().find((c) => /^Custom::CDKBucketDeployment[0-9A-F]+256MiB$/.test(c.node.id));
  if (deploy) {
    NagSuppressions.addResourceSuppressions(deploy, [
      { id: 'AwsSolutions-IAM4', appliesTo: LAMBDA_LOGS, reason: 'CDK\'s BucketDeployment function, which copies the web app into the site bucket; CDK creates its role.' },
      iam5(['Resource::*'], 'Resource "*" carries only cloudfront:CreateInvalidation and GetInvalidation, which CDK\'s BucketDeployment ' +
        'grants this way; the function invalidates only this stack\'s distribution after a deploy.'),
      iam5(['Action::s3:GetBucket*', 'Action::s3:GetObject*', 'Action::s3:List*', re('Resource::arn:<AWS::Partition>:s3:::cdk-[a-z0-9]+-assets-[0-9]+-[a-z0-9-]+\\/\\*')],
        'CDK\'s BucketDeployment reads the web app\'s asset from the CDK bootstrap asset bucket (s3:GetObject*, GetBucket*, List*).'),
      iam5(['Action::s3:Abort*', 'Action::s3:DeleteObject*', re('Resource::<SiteBucket[A-Za-z0-9]*\\.Arn>\\/\\*')],
        'CDK\'s BucketDeployment replaces the web app in this stack\'s site bucket: it writes and deletes objects there (s3:PutObject, ' +
        'DeleteObject*, Abort* for multipart uploads, and the reads above).'),
      { id: 'AwsSolutions-L1', reason: 'CDK\'s BucketDeployment function runtime is chosen by CDK, not by this stack.' },
    ], true);
  }
  const bucketLogs = (b: string, what: string): NagPackSuppression[] => [{ id: 'AwsSolutions-S1',
    reason: `Risk: no record of each read and write of ${b}'s objects. It is limited: the bucket blocks public access, requires TLS ` +
      `and encrypts at rest, and ${what}. CloudTrail management events still record changes to the bucket itself. Turn on S3 server ` +
      'access logs or CloudTrail data events if your policy requires an object-level record.' }];
  at(stack, 'SiteBucket/Resource', bucketLogs('the site bucket', 'only CloudFront reads it, through origin access control; it holds the ' +
    'public web app, no data'));
  at(stack, 'DirectoryBucket/Resource', bucketLogs('the directory bucket', 'only this stack\'s functions use it, for a cached copy of the ' +
    'Cognito directory and query results'));
  at(stack, 'ConfigBucket/Resource', bucketLogs('the config bucket', 'only this stack\'s functions and build use it; it is versioned, so ' +
    'every saved config can be compared and restored, and each publish records who made it'));
  at(stack, 'Dist/Resource', [
    { id: 'AwsSolutions-CFR1', reason: 'Administrators may sign in from anywhere; every API call needs a Cognito token from the admin or viewer group.' },
    { id: 'AwsSolutions-CFR2', reason: 'Risk: no web ACL filters or rate-limits requests at the edge. It is limited: the distribution ' +
      'serves a public static web app, which holds no data, and /api/*, where every route requires a Cognito token for this app ' +
      '(the HTTP API\'s JWT authorizer rejects others before the Lambda runs) and the stage throttles to 20 requests a second, ' +
      'bursts of 50. Associate a web ACL if your policy requires one at the edge.' },
    { id: 'AwsSolutions-CFR3', reason: 'Risk: no record of the requests CloudFront serves. It is limited: those are the public web ' +
      'app\'s files; every API request is recorded by the HTTP API access log (time, source IP, route, status, the caller\'s ' +
      'Cognito sub), kept as long as the audit log. Turn on CloudFront standard logs if your policy requires them.' },
    ...(opts.customDomain ? [] : [{ id: 'AwsSolutions-CFR4', reason: 'Without a custom domain the distribution uses the *.cloudfront.net certificate, whose minimum TLS version CloudFront fixes. With domainName and certArn the stack requires TLS 1.2 (TLS_V1_2_2021).' }]),
  ]);
}
