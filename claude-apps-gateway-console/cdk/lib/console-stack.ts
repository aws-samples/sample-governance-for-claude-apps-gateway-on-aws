import * as path from 'node:path';
import { createHash } from 'node:crypto';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import * as apigwInt from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as apigwAuth from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import * as cr from 'aws-cdk-lib/custom-resources';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as events from 'aws-cdk-lib/aws-events';
import * as eventTargets from 'aws-cdk-lib/aws-events-targets';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import { copyFileSync, existsSync } from 'node:fs';
import { CONNECT_FILES, linuxJson, macProfile, uuidFromHex, windowsReg } from './desktop-config';
import { QuotaDatabase } from './quota-db';
import { InvocationLogs } from './invocation-logs';

export interface ConsoleStackProps extends cdk.StackProps {
  /** Name of the deployed ClaudeGatewayStack (read via its CloudFormation outputs). */
  readonly gatewayStackName: string;
  /** claude-apps-gateway gatewayName (ECS cluster/service, log group, secret prefix). */
  readonly gatewayName: string;
  readonly gatewayPublicUrl: string;
  /**
   * Origin of the gateway's admin API (/v1/organizations/*), served on its mutual-TLS listener: <gatewayPublicUrl>:8443.
   * The console presents the client certificate in Secrets Manager <gatewayName>-admin-mtls-client ({cert, key}, PEM,
   * created by the gateway's deploy.sh Step 0 or setup.sh Phase 4, see its cdk/README "Admin API over mutual TLS"); the Lambda is
   * granted GetSecretValue on it.
   * Default: on. Set false only for a gateway deployed before 2026-10-14, which still answers the admin API on 443.
   */
  readonly adminMtls?: boolean;
  readonly gatewayVersion?: string;
  /** The gateway's Cognito user pool. The console adds an app client and an admin group to it. */
  readonly cognitoUserPoolId: string;
  /** Hosted UI domain prefix of that pool (e.g. claude-gateway-abc123). */
  readonly cognitoDomainPrefix: string;
  readonly adminGroupName: string;
  /** Members may open the console read-only; the admin grants and removes this from the console. */
  readonly viewerGroupName: string;
  /**
   * The one console admin. The deploy makes this person the only member of the admin group (creating and
   * inviting them if they aren't in the pool yet); the console can't make anyone else admin.
   */
  readonly adminEmail: string;
  /**
   * Name of an existing, versioned S3 bucket that holds every stamped gateway.yaml (config history).
   * When set, the stack imports it instead of creating one, so history survives console redeploys.
   */
  readonly configBucketName?: string;
  /** Optional custom hostname for the console (cert must be in us-east-1). */
  readonly domainName?: string;
  readonly certArn?: string;
  readonly zoneId?: string;
  readonly zoneName?: string;
  /**
   * Let console admins invite people into the gateway's Cognito pool (AdminCreateUser + AdminAddUserToGroup on
   * this pool only). Adds the two POST routes below; every other route stays GET-only.
   */
  readonly onboarding?: boolean;
  /**
   * Managed editing: drafts in the config bucket (console/drafts/*), publish as a new S3 version of gateway.yaml, and
   * one CodeBuild project that checks a config with the real gateway and builds + pushes its image (build/build.sh).
   * Off by default. Additive: a new project, role and log group; IAM grants on the imported config bucket and the
   * gateway's ECR repo. No ECS, CloudFormation or IAM rights for the build.
   */
  readonly managedEditing?: boolean;
  /**
   * The tokens of each request on a person's page: Bedrock model invocation logging, metadata
   * only, into `/<gatewayName>/bedrock-invocations` (lib/invocation-logs.ts). The setting is one per account and Region:
   * one that is already there is kept, never replaced (the InvocationLogging output says so). On by default; false
   * leaves the account's setting alone.
   */
  readonly invocationLogs?: boolean;
  /** Changes on every deploy (deploy.sh), so each deploy checks the invocation logging setting again. */
  readonly invocationLogsCheck?: string;
  /**
   * Give the API Lambda one fixed public IP, so the gateway's WAF can allow the admin API (/v1/organizations/*) from the
   * console only (gateway -c adminApiAllowCidrs=<ip>/32). The console and gateway always run together, so this lives in
   * the gateway's VPC: two small subnets of the console's own, routed through one NAT gateway (in a gateway public
   * subnet) on an Elastic IP. The gateway's own subnets and routes are not touched. Costs a NAT gateway (~$32/month).
   */
  readonly fixedEgress?: boolean;
  /** The gateway's VPC (default: looked up by the gateway stack's CloudFormation tag). */
  readonly gatewayVpcId?: string;
  /** The console subnets' CIDRs, one per AZ (default: the top two /26 blocks of the VPC range). */
  readonly egressSubnetCidrs?: [string, string];
  /**
   * The gateway is internal (CONNECTIVITY=internal), so its admin API answers only inside its
   * VPC. The API Lambda then runs in the gateway's private subnets with the security group the gateway admits on
   * 8443: the gateway stack's outputs VpcId, PrivateSubnetIds and ConsoleSecurityGroupId, which scripts/deploy.sh
   * reads. Those subnets reach Cognito, Cost Explorer and the other AWS APIs through the gateway's NAT gateway, and
   * S3, Logs, CloudWatch and Secrets Manager through its VPC endpoints. Only the API Lambda moves: no other function
   * calls the gateway. Not with fixedEgress, which is for an internet-facing gateway.
   */
  readonly gatewayNetwork?: GatewayNetwork;
  /**
   * Spend cap requests, approvals and notifications (docs/user-guide/spend-requests.md): an Aurora
   * Serverless v2 PostgreSQL cluster in the gateway's VPC, reached through the RDS Data API, and a `member` tier so
   * every person in the pool can see their own cap and ask for more. Off: no database, today's console.
   */
  readonly quotaRequests?: boolean;
  /** Highest capacity of the quota database (ACU, 1 to 256). Default 2. */
  readonly quotaDbMaxAcu?: number;
  /** The gateway's Dockerfile, copied into the build source (default: ../claude-apps-gateway/cdk/Dockerfile). */
  readonly gatewayDockerfile?: string;
  /** Monthly spend cap (USD) the console gives each person it invites, until an admin changes it in the console. */
  readonly defaultMonthlyCapUsd?: number | null;
  /** Days a temporary password stays valid (the pool's AdminCreateUserConfig); quoted in the invitation email. */
  readonly inviteValidDays?: number;
  /**
   * How long the console's audit log is kept (who invited, changed access or caps, suspended or removed whom): the API
   * and admin-seat log groups. A CloudWatch retention value in days (1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365,
   * 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653) or 'never' to keep it forever. Default 365.
   */
  readonly auditLogRetentionDays?: number | 'never';
  /** Console sign-in: minutes without activity before the console signs you out (5–1440). Default 60. */
  readonly sessionIdleMinutes?: number;
  /** Console sign-in: hours a session can last however active you are, then sign in again (1–168). Default 12. */
  readonly sessionMaxHours?: number;
}

/**
 * Console session limits, validated at synth. The idle limit is enforced by the console (it signs out); the maximum by
 * Cognito (refresh token lifetime). ID/access tokens live min(idle, 60) minutes, so a copied token is short-lived too.
 */
export function consoleSession(idle: number | undefined, max: number | undefined): { idleMinutes: number; maxHours: number; tokenMinutes: number } {
  const idleMinutes = idle ?? 60, maxHours = max ?? 12;
  if (!Number.isInteger(idleMinutes) || idleMinutes < 5 || idleMinutes > 1440) throw new Error(`sessionIdleMinutes must be a whole number of minutes from 5 to 1440 (got ${idle}).`);
  if (!Number.isInteger(maxHours) || maxHours < 1 || maxHours > 168) throw new Error(`sessionMaxHours must be a whole number of hours from 1 to 168 (got ${max}).`);
  if (idleMinutes > maxHours * 60) throw new Error(`sessionIdleMinutes (${idleMinutes}) can't be longer than sessionMaxHours (${maxHours} h).`);
  return { idleMinutes, maxHours, tokenMinutes: Math.min(idleMinutes, 60) };
}

/** CloudWatch's allowed retention values (RetentionDays), for validating setup input. */
export const RETENTION_CHOICES = [1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653] as const;
export function auditRetention(v: number | 'never' | undefined): logs.RetentionDays {
  if (v === undefined) return logs.RetentionDays.ONE_YEAR;
  if (v === 'never') return logs.RetentionDays.INFINITE;
  if (!(RETENTION_CHOICES as readonly number[]).includes(v)) throw new Error(`auditLogRetentionDays must be one of ${RETENTION_CHOICES.join(', ')} or 'never' (got ${v}).`);
  return v as logs.RetentionDays;
}

/**
 * Admin Center for the Claude apps gateway:
 *   CloudFront ─┬─ /*      → private S3 (SPA, OAC)
 *               └─ /api/*  → HTTP API (Cognito JWT authorizer) → Lambda
 * The Lambda's IAM is read-only unless the stack turns writes on: `onboarding` (people, groups, caps, offboarding)
 * and `managedEditing` (config drafts and publish). The CloudFront comment and API description still say
 * "read-only" from the first release; they're left as is to keep deploys free of unrelated resource changes.
 * The stamped gateway.yaml lives in a private, versioned config bucket.
 * Nothing in ClaudeGatewayStack is modified; two additive resources are created on the gateway's
 * Cognito pool (an app client for the console and the admin group).
 */
export class ConsoleStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ConsoleStackProps) {
    super(scope, id, props);
    const { gatewayName } = props;
    const acct = this.account, region = this.region;

    // ── Storage ───────────────────────────────────────────────────────────────
    const siteBucket = new s3.Bucket(this, 'SiteBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true, removalPolicy: cdk.RemovalPolicy.DESTROY, autoDeleteObjects: true,
    });
    // Config history lives in a versioned bucket. Import an existing one when given (keeps history
    // across console redeploys); otherwise create one that is RETAINED on stack deletion.
    const configBucket: s3.IBucket = props.configBucketName
      ? s3.Bucket.fromBucketName(this, 'ConfigBucket', props.configBucketName)
      : new s3.Bucket(this, 'ConfigBucket', {
          blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, encryption: s3.BucketEncryption.S3_MANAGED,
          enforceSSL: true, versioned: true, removalPolicy: cdk.RemovalPolicy.RETAIN,
        });
    const configKey = 'gateway.yaml';

    // ── Identity: console app client + admin group on the gateway's pool ─────
    const pool = cognito.UserPool.fromUserPoolId(this, 'GatewayPool', props.cognitoUserPoolId);
    const adminGroup = new cognito.CfnUserPoolGroup(this, 'AdminGroup', {
      userPoolId: props.cognitoUserPoolId, groupName: props.adminGroupName,
      description: 'Admin (one person, set at deploy by CONSOLE_ADMIN_EMAIL)',
    });
    new cognito.CfnUserPoolGroup(this, 'ViewerGroup', {
      userPoolId: props.cognitoUserPoolId, groupName: props.viewerGroupName,
      description: 'View-only Admin Center access, granted from the Admin Center by the admin',
    });
    // The admin seat: the deploy's admin email becomes the only member of the admin group.
    // Audit logs (admin seat changes here; console.* events in ApiLogs) are kept as long as the setup asks.
    const auditDays = auditRetention(props.auditLogRetentionDays);
    const session = consoleSession(props.sessionIdleMinutes, props.sessionMaxHours);
    const seatLogs = new logs.LogGroup(this, 'AdminSeatLogs', { retention: auditDays, removalPolicy: cdk.RemovalPolicy.DESTROY });
    const seatFn = new nodejs.NodejsFunction(this, 'AdminSeatFn', {
      entry: path.join(__dirname, '../../api/src/cognito/admin-seat.ts'),
      handler: 'handler', runtime: lambda.Runtime.NODEJS_24_X, architecture: lambda.Architecture.ARM_64,
      memorySize: 256, timeout: cdk.Duration.seconds(60), logGroup: seatLogs,
      projectRoot: path.join(__dirname, '../../api'), depsLockFilePath: path.join(__dirname, '../../api/package-lock.json'),
      // bundleAwsSDK: see ApiFn below (the runtime's own SDK copy changes under the function).
      bundling: { format: nodejs.OutputFormat.ESM, target: 'node24', minify: true, sourceMap: false, mainFields: ['module', 'main'], bundleAwsSDK: true,
        banner: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" },
      description: 'Admin Center: sets the admin (custom resource)',
    });
    seatFn.addToRolePolicy(new iam.PolicyStatement({
      // DescribeUserPool: is the branded CustomMessage trigger attached yet (see admin-seat.ts, "The invitation").
      actions: ['cognito-idp:ListUsers', 'cognito-idp:ListUsersInGroup', 'cognito-idp:AdminCreateUser', 'cognito-idp:AdminAddUserToGroup', 'cognito-idp:AdminRemoveUserFromGroup', 'cognito-idp:DescribeUserPool'],
      resources: [pool.userPoolArn],
    }));
    // The ConsoleAdmin custom resource itself is created below, after CustomMessageFn, whose ARN it needs.

    // ── API (Lambda + HTTP API + JWT authorizer) ─────────────────────────────
    // Fixed egress (see fixedEgress): console subnets in the gateway VPC whose only way out is one NAT on our Elastic IP.
    // S3 goes through the console's own gateway endpoint; the gateway's interface endpoints (logs, secrets, monitoring,
    // bedrock-runtime, ecr) already accept the whole VPC range.
    const egress = props.fixedEgress ? fixedEgress(this, gatewayName, props) : null;
    if (egress && props.gatewayNetwork) throw new Error('fixedEgress is for an internet-facing gateway; with an internal gateway (gatewayNetwork) the API runs in its VPC already');
    const inGatewayVpc = props.gatewayNetwork ? gatewayVpc(this, props.gatewayNetwork) : null;
    const fnLogs = new logs.LogGroup(this, 'ApiLogs', { retention: auditDays, removalPolicy: cdk.RemovalPolicy.DESTROY });
    // The Cognito directory as one shared copy (api/src/core/directory.ts): rewritten every few minutes, so not in the
    // versioned config bucket. Unversioned, private, and rebuilt from Cognito if it's ever lost.
    const directoryBucket = new s3.Bucket(this, 'DirectoryBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, encryption: s3.BucketEncryption.S3_MANAGED, enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY, autoDeleteObjects: true,
      // queries/: which CloudWatch query answers a long audit-log view (api/src/core/query-registry.ts), reused for
      // 5 minutes, then never read again.
      // telemetry/: finished UTC days of the per-person telemetry lists (api/src/core/telemetry.ts). Ranges reach back
      // 60 days (a 30-day view and the 30 days before it), so days are kept 70 and then dropped.
      lifecycleRules: [
        { id: 'expire-query-records', prefix: 'queries/', expiration: cdk.Duration.days(1) },
        { id: 'expire-telemetry-days', prefix: 'telemetry/', expiration: cdk.Duration.days(70) },
      ],
    });
    // The quota database, in the gateway's VPC: the internal gateway's private subnets when the
    // API runs there, else the VPC found by lookup (its isolated subnets when it has them, as the gateway's own database).
    const quotaDb = props.quotaRequests ? (() => {
      const net = inGatewayVpc ?? (() => { const vpc = lookupGatewayVpc(this, props); return { vpc, subnets: vpc.isolatedSubnets.length >= 2 ? vpc.isolatedSubnets : vpc.privateSubnets }; })();
      return new QuotaDatabase(this, 'QuotaDb', { vpc: net.vpc, subnets: net.subnets, maxAcu: props.quotaDbMaxAcu, logRetention: auditDays, namePrefix: gatewayName });
    })() : null;
    const apiEnv: Record<string, string> = {
      GATEWAY_STACK_NAME: props.gatewayStackName, GATEWAY_NAME: gatewayName, WAF_LOG_GROUP: `aws-waf-logs-${gatewayName}`, GATEWAY_PUBLIC_URL: props.gatewayPublicUrl,
      ...(props.adminMtls === false ? {} : { GATEWAY_ADMIN_URL: `${props.gatewayPublicUrl.replace(/\/$/, '')}:8443`, GATEWAY_ADMIN_MTLS_SECRET: `${gatewayName}-admin-mtls-client` }),
      GATEWAY_VERSION: props.gatewayVersion ?? '', COGNITO_USER_POOL_ID: props.cognitoUserPoolId, COGNITO_ADMIN_GROUP: props.adminGroupName,
      COGNITO_VIEWER_GROUP: props.viewerGroupName, CONSOLE_ADMIN_EMAIL: props.adminEmail.trim().toLowerCase(),
      CONFIG_S3_URI: `s3://${configBucket.bucketName}/${configKey}`,
      DIRECTORY_S3_URI: `s3://${directoryBucket.bucketName}/`,
      ...(props.onboarding ? { CONSOLE_ONBOARDING: 'on' } : {}),
      ...(props.managedEditing ? { CONSOLE_EDIT_MODE: 'managed' } : {}),
      CONSOLE_DEFAULT_MONTHLY_CAP_USD: props.defaultMonthlyCapUsd == null ? 'none' : String(props.defaultMonthlyCapUsd),
      CONSOLE_AUDIT_LOG_RETENTION_DAYS: auditDays === logs.RetentionDays.INFINITE ? 'never' : String(auditDays),
      CONSOLE_SESSION_IDLE_MINUTES: String(session.idleMinutes), CONSOLE_SESSION_MAX_HOURS: String(session.maxHours),
      ...(quotaDb ? quotaDb.env() : {}),
    };
    const fn = new nodejs.NodejsFunction(this, 'ApiFn', {
      entry: path.join(__dirname, '../../api/src/handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      // 1,769 MB = one full vCPU (Lambda gives CPU in proportion to memory; 512 MB was ~0.29 of one). At 5,000 people
      // the heaviest pages spend 1–2.5 s of CPU on a fast laptop (parsing 2–4 MB of telemetry and directory JSON), which
      // a fraction of a vCPU stretched toward the 29 s limit (scale test 2026-11-05).
      memorySize: 1769,
      timeout: cdk.Duration.seconds(29),
      logGroup: fnLogs,
      ...(egress ? { vpc: egress.vpc, vpcSubnets: { subnets: egress.subnets } } : {}),
      ...(inGatewayVpc ? { vpc: inGatewayVpc.vpc, vpcSubnets: { subnets: inGatewayVpc.subnets }, securityGroups: [inGatewayVpc.securityGroup] } : {}),
      projectRoot: path.join(__dirname, '../../api'),
      depsLockFilePath: path.join(__dirname, '../../api/package-lock.json'),
      // bundleAwsSDK: ship the SDK versions api/package-lock.json pins instead of the copy inside the Lambda runtime.
      // That copy changes with the runtime version, which Lambda updates on its own (UpdateRuntimeOn: Auto):
      // nodejs:22.mainline.v154 dropped ListEnforcedGuardrailsConfigurationCommand from @aws-sdk/client-bedrock and the
      // function failed to start (2026-10-26). Same for every function below that imports the SDK.
      bundling: { format: nodejs.OutputFormat.ESM, target: 'node24', minify: true, sourceMap: false, mainFields: ['module', 'main'], bundleAwsSDK: true,
        banner: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" },
      // Copied, so DIRECTORY_REFRESH_FN (added below) is the API's alone.
      environment: { ...apiEnv },
    });

    // Read-only permissions, scoped where the API supports resource-level scoping.
    const logGroupArn = `arn:aws:logs:${region}:${acct}:log-group:/${gatewayName}/gateway`;
    const allow = (actions: string[], resources: string[]) => fn.addToRolePolicy(new iam.PolicyStatement({ actions, resources }));
    allow(['logs:StartQuery', 'logs:GetQueryResults', 'logs:FilterLogEvents'], [logGroupArn, `${logGroupArn}:*`]);
    // The WAF's request log (Logs → Edge requests): who reached the load balancer, from where, with which tool.
    // Created by ClaudeGatewayStack; credentials in it are redacted at the source (authorization, cookie, x-api-key).
    const wafLogArn = `arn:aws:logs:${region}:${acct}:log-group:aws-waf-logs-${gatewayName}`;
    allow(['logs:StartQuery', 'logs:GetQueryResults', 'logs:FilterLogEvents'], [wafLogArn, `${wafLogArn}:*`]);
    // Client events (Platform › Insights): what the gateway stack's collector stores when
    // telemetry.forward_to sets logs: true. Read-only queries; the group may not exist yet, which the API reports.
    const clientEventsArn = `arn:aws:logs:${region}:${acct}:log-group:/${gatewayName}/client-events`;
    fn.addEnvironment('CLIENT_EVENTS_LOG_GROUP', `/${gatewayName}/client-events`);
    allow(['logs:StartQuery', 'logs:GetQueryResults'], [clientEventsArn, `${clientEventsArn}:*`]);
    // Bedrock invocation records (tokens of each request): queried by request ID, read-only.
    if (props.invocationLogs ?? true) {
      const inv = new InvocationLogs(this, 'InvocationLogs', { gatewayName, fnLogRetention: auditDays, check: props.invocationLogsCheck });
      fn.addEnvironment('BEDROCK_INVOCATION_LOG_GROUP', inv.logGroupName);
      allow(['logs:StartQuery', 'logs:GetQueryResults'], [inv.logGroupArn, `${inv.logGroupArn}:*`]);
      new cdk.CfnOutput(this, 'InvocationLogging', { value: inv.status,
        description: 'Bedrock model invocation logging in this account and Region: "on" (metadata only, the Admin Center\'s), or "kept: ..." when another configuration was already there' });
    }
    // Network insights: when WAF logging started (first event of the log group's streams), so edge figures say so.
    allow(['logs:DescribeLogStreams'], [wafLogArn, `${wafLogArn}:*`]);
    // GetQueryResults requires the log-group resource type (Service Authorization Reference),
    // so it is granted above with StartQuery, on the same two log groups. No logs:StopQuery: the API never stops a
    // query (an unfinished one ends at the Logs Insights timeout), and that action takes only "*".
    allow(['cloudformation:DescribeStacks'], [`arn:aws:cloudformation:${region}:${acct}:stack/${props.gatewayStackName}/*`]);
    // The gateway's own ECS service only. ListTasks has no resource scope; the ecs:cluster condition limits it.
    allow(['ecs:DescribeServices'], [`arn:aws:ecs:${region}:${acct}:service/${gatewayName}/${gatewayName}`]);
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['ecs:ListTasks'], resources: ['*'],
      conditions: { ArnEquals: { 'ecs:cluster': `arn:aws:ecs:${region}:${acct}:cluster/${gatewayName}` } } }));
    // Config history: which task definition revisions carried each saved gateway.yaml (ListTaskDefinitions has no resource scope).
    allow(['ecs:DescribeTaskDefinition', 'ecs:ListTaskDefinitions'], ['*']);
    allow(['ecr:DescribeImages'], [`arn:aws:ecr:${region}:${acct}:repository/${gatewayName}`]);
    allow(['elasticloadbalancing:DescribeLoadBalancers', 'elasticloadbalancing:DescribeListeners', 'elasticloadbalancing:DescribeTargetGroups', 'elasticloadbalancing:DescribeTargetHealth'], ['*']);
    allow(['ec2:DescribeSecurityGroups', 'ec2:DescribeVpcs', 'ec2:DescribeNatGateways', 'ec2:DescribeVpcBlockPublicAccessOptions', 'ec2:DescribeVpcBlockPublicAccessExclusions', 'ec2:DescribeSubnets', 'ec2:DescribeVpcEndpoints'], ['*']);
    // Network page: the gateway's WAF web ACL (rule names and modes; read-only). ListWebACLs has no resource scope.
    allow(['wafv2:ListWebACLs'], ['*']);
    allow(['wafv2:GetWebACL'], [`arn:aws:wafv2:${region}:${acct}:regional/webacl/${gatewayName}-waf/*`]);
    allow(['acm:DescribeCertificate'], [`arn:aws:acm:${region}:${acct}:certificate/*`]);
    // The directory is read per group (ListUsersInGroup), ~300 calls for 5,000 people instead of one per person.
    allow(['cognito-idp:ListUsers', 'cognito-idp:ListUsersInGroup', 'cognito-idp:AdminListGroupsForUser', 'cognito-idp:ListGroups', 'cognito-idp:DescribeUserPool', 'cognito-idp:DescribeUserPoolClient'], [pool.userPoolArn]);
    // Its shared copy and the lease that keeps two instances from rebuilding it at once.
    allow(['s3:GetObject', 's3:PutObject'], [directoryBucket.arnForObjects('directory.json')]);
    allow(['s3:GetObject', 's3:PutObject', 's3:DeleteObject'], [directoryBucket.arnForObjects('directory.lock')]);
    // Reading a key that isn't there yet (the first directory.json, a released lock) is a 404 only with ListBucket;
    // without it S3 answers 403 AccessDenied and "no copy yet" reads as "not allowed" (first deploy, 2026-11-04:
    // People failed until this was added). The bucket holds nothing but those two objects.
    allow(['s3:ListBucket'], [directoryBucket.bucketArn]);
    // Long audit-log queries shared across requests and instances: the query id answering each view (no results).
    allow(['s3:GetObject', 's3:PutObject'], [directoryBucket.arnForObjects('queries/*')]);
    // Finished days of telemetry (per-person totals, written once, never overwritten), shared by every instance.
    allow(['s3:GetObject', 's3:PutObject'], [directoryBucket.arnForObjects('telemetry/*')]);

    // The directory refresher: the same code with 5 minutes instead of the API's 29 s (a build took ~18 s at 5,000
    // people). The 4-minute schedule invokes it, and the API asks it (without waiting) when its copy is old or missing.
    const refreshLogs = new logs.LogGroup(this, 'DirectoryRefreshLogs', { retention: auditDays, removalPolicy: cdk.RemovalPolicy.DESTROY });
    const refreshFn = new nodejs.NodejsFunction(this, 'DirectoryRefreshFn', {
      entry: path.join(__dirname, '../../api/src/directory-refresh.ts'),
      handler: 'handler', runtime: lambda.Runtime.NODEJS_24_X, architecture: lambda.Architecture.ARM_64,
      memorySize: 1024, timeout: cdk.Duration.minutes(5), logGroup: refreshLogs,
      // An async ask that fails isn't retried by Lambda: the next schedule run (or the next page) asks again.
      retryAttempts: 0,
      ...(egress ? { vpc: egress.vpc, vpcSubnets: { subnets: egress.subnets } } : {}),
      projectRoot: path.join(__dirname, '../../api'), depsLockFilePath: path.join(__dirname, '../../api/package-lock.json'),
      bundling: { format: nodejs.OutputFormat.ESM, target: 'node24', minify: true, sourceMap: false, mainFields: ['module', 'main'], bundleAwsSDK: true,
        banner: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" },
      environment: apiEnv,
    });
    const allowRefresh = (actions: string[], resources: string[]) => refreshFn.addToRolePolicy(new iam.PolicyStatement({ actions, resources }));
    allowRefresh(['cognito-idp:ListUsers', 'cognito-idp:ListUsersInGroup', 'cognito-idp:ListGroups'], [pool.userPoolArn]);
    allowRefresh(['s3:GetObject', 's3:PutObject'], [directoryBucket.arnForObjects('directory.json')]);
    allowRefresh(['s3:GetObject', 's3:PutObject', 's3:DeleteObject'], [directoryBucket.arnForObjects('directory.lock')]);
    allowRefresh(['s3:ListBucket'], [directoryBucket.bucketArn]);
    // It also keeps the last 61 finished days of the telemetry lists ready (CloudWatch PromQL reads; S3 telemetry/*).
    // GetMetricData + ListMetrics are what the PromQL API checks. Their one resource type, dataset, is optional, and an
    // account has a single dataset per Region (`default`), so naming it would grant the same.
    allowRefresh(['cloudwatch:GetMetricData', 'cloudwatch:ListMetrics'], ['*']);
    allowRefresh(['s3:GetObject', 's3:PutObject'], [directoryBucket.arnForObjects('telemetry/*')]);
    fn.addEnvironment('DIRECTORY_REFRESH_FN', refreshFn.functionName);
    if (quotaDb) {
      // Requests, decisions and notifications (API); reverts, expiry and the purge (refresher); the pause window (API → settings function).
      quotaDb.grantData(fn); quotaDb.grantData(refreshFn);
      // New code runs only once the schema it reads is there (migration 3: digests).
      fn.node.addDependency(quotaDb.migrations); refreshFn.node.addDependency(quotaDb.migrations);
      quotaDb.settingsFn.grantInvoke(fn);
      fn.addEnvironment('CONSOLE_DB_SETTINGS_FN', quotaDb.settingsFn.functionName);
      new cdk.CfnOutput(this, 'QuotaDbClusterId', { value: quotaDb.cluster.clusterIdentifier, description: 'Spend cap requests database (Aurora Serverless v2, Data API only)' });
    }
    allow(['lambda:InvokeFunction'], [refreshFn.functionArn]);
    // Every 4 minutes: rebuild the copy if it's 3+ minutes old, so pages read it instead of waiting for Cognito.
    new events.Rule(this, 'DirectoryRefresh', {
      description: 'Admin Center: refresh the shared Cognito directory copy (api/src/core/directory.ts)',
      schedule: events.Schedule.rate(cdk.Duration.minutes(4)),
      targets: [new eventTargets.LambdaFunction(refreshFn, { retryAttempts: 0 })],
    });
    // People management (invite, resend, view access): the only writes the deployed console can make, scoped to the
    // gateway's pool. The Lambda only serves them to the admin, and never adds anyone to the admin group.
    if (props.onboarding) allow(['cognito-idp:AdminCreateUser', 'cognito-idp:AdminAddUserToGroup', 'cognito-idp:AdminRemoveUserFromGroup'], [pool.userPoolArn]);
    // Offboarding: suspend (disable + sign out), restore (enable), remove / revoke invite (delete). Same pool only; the
    // Lambda refuses the admin seat and the caller, and only deletes people who are already suspended or never signed in.
    // Groups page: create and delete policy groups (console and federated groups are refused in the Lambda).
    if (props.onboarding) allow(['cognito-idp:CreateGroup', 'cognito-idp:DeleteGroup'], [pool.userPoolArn]);
    if (props.onboarding) allow(['cognito-idp:AdminDisableUser', 'cognito-idp:AdminEnableUser', 'cognito-idp:AdminUserGlobalSignOut', 'cognito-idp:AdminDeleteUser'], [pool.userPoolArn]);
    allow(['secretsmanager:ListSecrets'], ['*']); // metadata only
    allow(['secretsmanager:ListSecretVersionIds'], [`arn:aws:secretsmanager:${region}:${acct}:secret:${gatewayName}-*`]);
    // The console's admin READ key for the gateway's spend-limit API (GET /v1/organizations/spend_limits*).
    // The WRITE key is granted only with onboarding (below).
    allow(['secretsmanager:GetSecretValue'], [`arn:aws:secretsmanager:${region}:${acct}:secret:${gatewayName}-admin-read-key-*`]);
    // The console's client certificate for the gateway's mutual-TLS admin listener (8443). Reads and writes both go
    // through it; without it the gateway's 443 answers 403 on admin paths.
    if (props.adminMtls !== false) allow(['secretsmanager:GetSecretValue'], [`arn:aws:secretsmanager:${region}:${acct}:secret:${gatewayName}-admin-mtls-client-*`]);
    if (props.onboarding) {
      // Per-person spend caps from the console: the gateway's admin WRITE key, which can only change spend limits
      // (POST/DELETE /v1/organizations/spend_limits). The Lambda serves those writes to the console admin only.
      allow(['secretsmanager:GetSecretValue'], [`arn:aws:secretsmanager:${region}:${acct}:secret:${gatewayName}-admin-write-key-*`]);
    }
    if (quotaDb && props.onboarding) {
      // The refresher undoes "this month only" approvals at the month's start: it reads the
      // person's own cap (read key) and writes the earlier one back (write key), through the mutual-TLS listener like
      // the API. Without these the reverts are refused, retried for a day, then marked failed.
      allowRefresh(['secretsmanager:GetSecretValue'], [`arn:aws:secretsmanager:${region}:${acct}:secret:${gatewayName}-admin-read-key-*`,
        `arn:aws:secretsmanager:${region}:${acct}:secret:${gatewayName}-admin-write-key-*`,
        ...(props.adminMtls !== false ? [`arn:aws:secretsmanager:${region}:${acct}:secret:${gatewayName}-admin-mtls-client-*`] : [])]);
    }
    allow(['bedrock:ListInferenceProfiles', 'bedrock:GetModelInvocationLoggingConfiguration', 'bedrock:ListGuardrails'], ['*']);
    // Security page "Bedrock guardrail": the guardrail Bedrock enforces on model calls and what it blocks. Read-only.
    // ListEnforcedGuardrailsConfiguration has no resource ARN; an organization-enforced guardrail lives in the management account.
    allow(['bedrock:ListEnforcedGuardrailsConfiguration'], ['*']);
    allow(['bedrock:GetGuardrail'], [`arn:aws:bedrock:${region}:*:guardrail/*`]);
    // Models readiness: the account's data retention mode (Fable / Mythos need aws_review). Read-only; no resource-level ARNs.
    allow(['bedrock:GetAccountDataRetention'], ['*']);
    // Models pricing: compare pricing.overrides with the AWS Price List. Read-only; the Price List API has no resource ARNs.
    allow(['pricing:GetProducts'], ['*']);
    // The Models page "probe" sends a 5-token Converse request (costs a few tokens, cached 10 min).
    allow(['bedrock:InvokeModel'], [`arn:aws:bedrock:${region}:${acct}:inference-profile/*anthropic.*`, 'arn:aws:bedrock:*::foundation-model/anthropic.*']);
    allow(['iam:SimulatePrincipalPolicy'], [`arn:aws:iam::${acct}:role/${props.gatewayStackName}-TaskRole*`]);
    // GetMetricData + ListMetrics also cover the CloudWatch PromQL API (per-user tokens/USD from OTLP telemetry).
    allow(['cloudwatch:GetMetricData', 'cloudwatch:ListMetrics'], ['*']);
    // DescribeAlarms requires the alarm resource type: this Region's alarms in this account.
    allow(['cloudwatch:DescribeAlarms'], [`arn:aws:cloudwatch:${region}:${acct}:alarm:*`]);
    allow(['rds:DescribeDBInstances'], [`arn:aws:rds:${region}:${acct}:db:*`]);
    allow(['servicequotas:ListServiceQuotas'], ['*']);
    allow(['ce:GetCostAndUsage'], ['*']);
    allow(['budgets:ViewBudget'], [`arn:aws:budgets::${acct}:budget/*`]);
    // Config history needs every version of gateway.yaml, not just the latest.
    allow(['s3:GetObject', 's3:GetObjectVersion'], [configBucket.arnForObjects(configKey)]);
    // Console settings (the cap new people get), versioned next to gateway.yaml. Only this one object is writable.
    allow(['s3:GetObject', ...(props.onboarding ? ['s3:PutObject'] : [])], [configBucket.arnForObjects('console/settings.json')]);
    // Offboarding records (one per person suspended or removed), versioned so every change keeps history. No delete.
    allow(['s3:GetObject', ...(props.onboarding ? ['s3:PutObject'] : [])], [configBucket.arnForObjects('console/people/*')]);
    allow(['s3:ListBucket', 's3:ListBucketVersions'], [configBucket.bucketArn]);

    // ── Managed editing: drafts + publish in the config bucket, and the build project ─────────────
    if (props.managedEditing) {
      // Drafts (and their small hold objects); publish and Import write new versions of gateway.yaml, conditionally.
      allow(['s3:GetObject', 's3:PutObject', 's3:DeleteObject'], [configBucket.arnForObjects('console/drafts/*')]);
      allow(['s3:PutObject'], [configBucket.arnForObjects(configKey)]);
      // Draft check candidates the build project boots (console/checks/<sha>.yaml).
      allow(['s3:PutObject'], [configBucket.arnForObjects('console/checks/*')]);

      // Build source: build.sh + buildspec.yml + check-db.Dockerfile (the check's database) + gpg.Dockerfile + the gateway's Dockerfile, so
      // the image is built exactly as the gateway does.
      const dockerfile = props.gatewayDockerfile ?? path.join(__dirname, '../../../claude-apps-gateway/cdk/Dockerfile');
      if (!existsSync(dockerfile)) throw new Error(`managedEditing needs the gateway's Dockerfile (looked at ${dockerfile}; set -c gatewayDockerfile=...)`);
      const buildDir = path.join(__dirname, '../../build');
      const buildSrc = new s3assets.Asset(this, 'BuildSource', {
        path: buildDir, assetHashType: cdk.AssetHashType.OUTPUT,
        bundling: {
          image: cdk.DockerImage.fromRegistry('unused'),
          local: { tryBundle(out: string) {
            for (const f of ['build.sh', 'buildspec.yml', 'check-db.Dockerfile', 'gpg.Dockerfile']) copyFileSync(path.join(buildDir, f), path.join(out, f));
            copyFileSync(dockerfile, path.join(out, 'Dockerfile'));
            // The Dockerfile bakes the region's RDS root CAs; ship the gateway's copy so builds use the same bundle.
            const rdsCa = path.join(path.dirname(dockerfile), 'rds-ca-bundle.pem');
            if (existsSync(rdsCa)) copyFileSync(rdsCa, path.join(out, 'rds-ca-bundle.pem'));
            return true;
          } },
        },
      });
      const buildLogs = new logs.LogGroup(this, 'BuildLogs', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: cdk.RemovalPolicy.DESTROY });
      const project = new codebuild.Project(this, 'GatewayBuild', {
        projectName: `${gatewayName}-console-build`,
        description: 'Admin Center: check a saved gateway.yaml with the real gateway, then build and push its image (build/build.sh)',
        source: codebuild.Source.s3({ bucket: buildSrc.bucket, path: buildSrc.s3ObjectKey }),
        buildSpec: codebuild.BuildSpec.fromSourceFilename('buildspec.yml'),
        environment: { buildImage: codebuild.LinuxBuildImage.STANDARD_7_0, computeType: codebuild.ComputeType.SMALL, privileged: true },
        timeout: cdk.Duration.minutes(30),
        concurrentBuildLimit: 1, // one build (or check) at a time, also enforced by the console
        logging: { cloudWatch: { logGroup: buildLogs } },
      });
      const build = (actions: string[], resources: string[]) => project.addToRolePolicy(new iam.PolicyStatement({ actions, resources }));
      build(['s3:GetObject', 's3:GetObjectVersion'], [configBucket.arnForObjects(configKey), configBucket.arnForObjects('console/checks/*')]);
      // Record the image tag on the saved version: object tags, which don't create a new version.
      build(['s3:PutObjectVersionTagging', 's3:PutObjectTagging'], [configBucket.arnForObjects(configKey)]);
      // Verified gateway binary cache (checked against the signed manifest on every use).
      build(['s3:GetObject', 's3:PutObject'], [configBucket.arnForObjects('console/build/*')]);
      build(['ecr:GetAuthorizationToken'], ['*']);
      build(['ecr:BatchCheckLayerAvailability', 'ecr:GetDownloadUrlForLayer', 'ecr:BatchGetImage', 'ecr:DescribeImages', 'ecr:PutImage', 'ecr:InitiateLayerUpload', 'ecr:UploadLayerPart', 'ecr:CompleteLayerUpload'],
        [`arn:aws:ecr:${region}:${acct}:repository/${gatewayName}`]);

      fn.addEnvironment('CONSOLE_BUILD_PROJECT', project.projectName);
      allow(['codebuild:StartBuild', 'codebuild:BatchGetBuilds', 'codebuild:ListBuildsForProject'], [project.projectArn]);
      allow(['logs:GetLogEvents'], [buildLogs.logGroupArn, `${buildLogs.logGroupArn}:*`]);
      new cdk.CfnOutput(this, 'BuildProjectName', { value: project.projectName });

      // Deploy: a function of its own rolls the gateway onto a built image (api/src/core/rollImage.ts): one
      // UpdateStack on the gateway stack with its deployed template and only the ImageTag parameter changed.
      // CloudFormation runs the update with the stack's own service role (the CDK execution role), so whoever may call
      // UpdateStack could submit any template. That right lives here, in a function whose code takes a tag and nothing
      // else; the API Lambda may only invoke it. No iam:PassRole: an update without RoleARN keeps the stack's role.
      const gatewayStackArn = `arn:aws:cloudformation:${region}:${acct}:stack/${props.gatewayStackName}/*`;
      const deployLogs = new logs.LogGroup(this, 'DeployLogs', { retention: auditDays, removalPolicy: cdk.RemovalPolicy.DESTROY });
      const deployFn = new nodejs.NodejsFunction(this, 'DeployFn', {
        entry: path.join(__dirname, '../../api/src/deployer.ts'),
        handler: 'handler', runtime: lambda.Runtime.NODEJS_24_X, architecture: lambda.Architecture.ARM_64,
        memorySize: 256, timeout: cdk.Duration.seconds(30), logGroup: deployLogs,
        projectRoot: path.join(__dirname, '../../api'), depsLockFilePath: path.join(__dirname, '../../api/package-lock.json'),
        bundling: { format: nodejs.OutputFormat.ESM, target: 'node24', minify: true, sourceMap: false, mainFields: ['module', 'main'], bundleAwsSDK: true,
          banner: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" },
        environment: { GATEWAY_STACK_NAME: props.gatewayStackName, GATEWAY_REPO: gatewayName },
        description: 'Admin Center: roll the gateway onto a built image (UpdateStack, ImageTag parameter only)',
      });
      deployFn.addToRolePolicy(new iam.PolicyStatement({ actions: ['cloudformation:UpdateStack', 'cloudformation:DescribeStacks'], resources: [gatewayStackArn] }));
      // Never switch the stack to another service role.
      deployFn.addToRolePolicy(new iam.PolicyStatement({ effect: iam.Effect.DENY, actions: ['cloudformation:UpdateStack'], resources: ['*'], conditions: { Null: { 'cloudformation:RoleArn': 'false' } } }));
      deployFn.addToRolePolicy(new iam.PolicyStatement({ actions: ['ecr:DescribeImages'], resources: [`arn:aws:ecr:${region}:${acct}:repository/${gatewayName}`] }));
      // The stack's BootstrapVersion parameter is an SSM parameter CloudFormation resolves on every update.
      deployFn.addToRolePolicy(new iam.PolicyStatement({ actions: ['ssm:GetParameters'], resources: [`arn:aws:ssm:${region}:${acct}:parameter/cdk-bootstrap/*`] }));
      deployFn.grantInvoke(fn);
      fn.addEnvironment('CONSOLE_DEPLOY_FN', deployFn.functionName);
      // Following a deploy: the stack's events; who deployed what: one small record per console deploy.
      allow(['cloudformation:DescribeStackEvents'], [gatewayStackArn]);
      allow(['s3:GetObject', 's3:PutObject'], [configBucket.arnForObjects('console/deploys/*')]);
      new cdk.CfnOutput(this, 'DeployFunctionName', { value: deployFn.functionName });
    }

    // ── CloudFront ───────────────────────────────────────────────────────────
    const cert = props.certArn ? acm.Certificate.fromCertificateArn(this, 'Cert', props.certArn) : undefined;
    // SPA deep links (/users, /logs?...) → /index.html, without remapping API errors.
    const spaRewrite = new cloudfront.Function(this, 'SpaRewrite', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(`function handler(event){var r=event.request;if(!r.uri.startsWith('/api/')&&r.uri.indexOf('.')===-1){r.uri='/index.html';}return r;}`),
    });
    const headers = new cloudfront.ResponseHeadersPolicy(this, 'SecHeaders', {
      securityHeadersBehavior: {
        contentSecurityPolicy: { override: true, contentSecurityPolicy: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self' https://${props.cognitoDomainPrefix}.auth.${region}.amazoncognito.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self' https://${props.cognitoDomainPrefix}.auth.${region}.amazoncognito.com` },
        strictTransportSecurity: { override: true, accessControlMaxAge: cdk.Duration.days(365), includeSubdomains: true },
        contentTypeOptions: { override: true }, frameOptions: { override: true, frameOption: cloudfront.HeadersFrameOption.DENY },
        referrerPolicy: { override: true, referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN },
      },
    });

    // Placeholder API origin; the real HTTP API is attached below (CloudFront ↔ client callback ↔ API are circular otherwise).
    const dist = new cloudfront.Distribution(this, 'Dist', {
      comment: `${gatewayName} Admin Center`,
      defaultRootObject: 'index.html',
      domainNames: props.domainName ? [props.domainName] : undefined,
      certificate: cert,
      minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: headers,
        functionAssociations: [{ function: spaRewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
      },
    });
    const consoleUrl = props.domainName ? `https://${props.domainName}` : `https://${dist.distributionDomainName}`;
    const bootstrapUrl = `${props.gatewayPublicUrl.replace(/\/+$/, '')}/user/bootstrap`;

    const client = new cognito.UserPoolClient(this, 'ConsoleClient', {
      userPool: pool, userPoolClientName: `${gatewayName}-console`, generateSecret: false,
      authFlows: {}, preventUserExistenceErrors: true,
      oAuth: { flows: { authorizationCodeGrant: true }, scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE], callbackUrls: [`${consoleUrl}/callback`], logoutUrls: [`${consoleUrl}/`] },
      // Session limits from setup (.env CONSOLE_SESSION_*): the refresh token caps the session; the console signs out
      // after the idle limit and renews the short ID token while you're active.
      idTokenValidity: cdk.Duration.minutes(session.tokenMinutes), accessTokenValidity: cdk.Duration.minutes(session.tokenMinutes), refreshTokenValidity: cdk.Duration.hours(session.maxHours),
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
    });

    const authorizer = new apigwAuth.HttpJwtAuthorizer('CognitoJwt', `https://cognito-idp.${region}.amazonaws.com/${props.cognitoUserPoolId}`, {
      jwtAudience: [client.userPoolClientId], identitySource: ['$request.header.Authorization'],
    });
    const httpApi = new apigw.HttpApi(this, 'Api', { description: 'Admin Center API', createDefaultStage: true });
    // Access log for every API request: who (the Cognito sub), which route, the result. No headers or bodies.
    // Kept as long as the audit log. Set on the default stage itself so the stage isn't replaced.
    const apiAccessLogs = new logs.LogGroup(this, 'ApiAccessLogs', { retention: auditDays, removalPolicy: cdk.RemovalPolicy.DESTROY });
    (httpApi.defaultStage!.node.defaultChild as apigw.CfnStage).accessLogSettings = {
      destinationArn: apiAccessLogs.logGroupArn,
      format: JSON.stringify({
        requestId: '$context.requestId', time: '$context.requestTime', ip: '$context.identity.sourceIp', method: '$context.httpMethod',
        route: '$context.routeKey', status: '$context.status', bytes: '$context.responseLength', latencyMs: '$context.responseLatency',
        sub: '$context.authorizer.claims.sub', authorizerError: '$context.authorizer.error', error: '$context.error.message',
      }),
    };
    const apiInt = new apigwInt.HttpLambdaIntegration('ApiInt', fn);
    httpApi.addRoutes({ path: '/api/{proxy+}', methods: [apigw.HttpMethod.GET], integration: apiInt, authorizer });
    if (props.onboarding) {
      // People management write paths, all behind the same JWT authorizer; the Lambda also requires the console admin.
      httpApi.addRoutes({ path: '/api/people/invite', methods: [apigw.HttpMethod.POST], integration: apiInt, authorizer });
      httpApi.addRoutes({ path: '/api/people/{username}/resend', methods: [apigw.HttpMethod.POST], integration: apiInt, authorizer });
      httpApi.addRoutes({ path: '/api/people/{username}/console-access', methods: [apigw.HttpMethod.PUT], integration: apiInt, authorizer });
      httpApi.addRoutes({ path: '/api/quotas/users', methods: [apigw.HttpMethod.PUT], integration: apiInt, authorizer });
      httpApi.addRoutes({ path: '/api/settings/console', methods: [apigw.HttpMethod.PUT], integration: apiInt, authorizer });
      // Caps for a person, a group or everyone, per period; groups and their members.
      httpApi.addRoutes({ path: '/api/quotas/caps', methods: [apigw.HttpMethod.PUT], integration: apiInt, authorizer });
      httpApi.addRoutes({ path: '/api/groups', methods: [apigw.HttpMethod.POST], integration: apiInt, authorizer });
      for (const a of ['members', 'delete']) httpApi.addRoutes({ path: `/api/groups/{name}/${a}`, methods: [apigw.HttpMethod.POST], integration: apiInt, authorizer });
      for (const a of ['suspend', 'restore', 'remove', 'revoke-invite']) httpApi.addRoutes({ path: `/api/people/{username}/${a}`, methods: [apigw.HttpMethod.POST], integration: apiInt, authorizer });
    }
    if (props.managedEditing) {
      // Drafts, review, check and publish; Import of the running config; builds. The Lambda serves them to the admin only.
      const P = apigw.HttpMethod;
      httpApi.addRoutes({ path: '/api/drafts', methods: [P.POST], integration: apiInt, authorizer });
      httpApi.addRoutes({ path: '/api/drafts/{id}', methods: [P.PUT, P.DELETE], integration: apiInt, authorizer });
      for (const a of ['heartbeat', 'takeover', 'release', 'rebase', 'validate', 'check', 'publish']) httpApi.addRoutes({ path: `/api/drafts/{id}/${a}`, methods: [P.POST], integration: apiInt, authorizer });
      httpApi.addRoutes({ path: '/api/config/import', methods: [P.POST], integration: apiInt, authorizer });
      httpApi.addRoutes({ path: '/api/builds', methods: [P.POST], integration: apiInt, authorizer });
      httpApi.addRoutes({ path: '/api/deploys', methods: [P.POST], integration: apiInt, authorizer });
    }
    if (props.quotaRequests) {
      // Every person's own requests and notifications (the Lambda takes the person from the token); the admin's
      // decisions (people management on, like every cap write), inbox, database settings and warning thresholds.
      const P = apigw.HttpMethod;
      httpApi.addRoutes({ path: '/api/me/requests', methods: [P.POST], integration: apiInt, authorizer });
      httpApi.addRoutes({ path: '/api/me/requests/{id}/cancel', methods: [P.POST], integration: apiInt, authorizer });
      httpApi.addRoutes({ path: '/api/me/notifications/read', methods: [P.POST], integration: apiInt, authorizer });
      httpApi.addRoutes({ path: '/api/notifications/read', methods: [P.POST], integration: apiInt, authorizer });
      httpApi.addRoutes({ path: '/api/settings/database', methods: [P.PUT], integration: apiInt, authorizer });
      httpApi.addRoutes({ path: '/api/settings/warnings', methods: [P.PUT], integration: apiInt, authorizer });
      if (props.onboarding) httpApi.addRoutes({ path: '/api/requests/{id}/decide', methods: [P.POST], integration: apiInt, authorizer });
      // Several at once (the queue's selection), same rule.
      if (props.onboarding) httpApi.addRoutes({ path: '/api/requests/decide', methods: [P.POST], integration: apiInt, authorizer });
      // An automatic approval writes the cap, so its rules need people management on too.
      if (props.onboarding) httpApi.addRoutes({ path: '/api/settings/approval-rules', methods: [P.PUT], integration: apiInt, authorizer });
    }
    const stage = httpApi.defaultStage!.node.defaultChild as apigw.CfnStage;
    stage.defaultRouteSettings = { throttlingBurstLimit: 50, throttlingRateLimit: 20 };

    dist.addBehavior('/api/*', new origins.HttpOrigin(cdk.Fn.select(2, cdk.Fn.split('/', httpApi.apiEndpoint))), {
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      // POST/PUT pass CloudFront only so the three people-management routes can be reached; API Gateway has no other write route.
      allowedMethods: props.onboarding || props.managedEditing || props.quotaRequests ? cloudfront.AllowedMethods.ALLOW_ALL : cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      responseHeadersPolicy: headers,
    });

    // ── SPA assets + runtime config ──────────────────────────────────────────
    new s3deploy.BucketDeployment(this, 'DeploySite', {
      destinationBucket: siteBucket,
      // /connect/* is published by the deployments below (own content types); keep this sync from pruning it.
      exclude: ['connect/*'],
      sources: [
        s3deploy.Source.asset(path.join(__dirname, '../../web/dist')),
        s3deploy.Source.jsonData('console-config.json', {
          auth: { domain: `https://${props.cognitoDomainPrefix}.auth.${region}.amazoncognito.com`, clientId: client.userPoolClientId, redirectUri: `${consoleUrl}/callback`, logoutUri: `${consoleUrl}/` },
          adminGroup: props.adminGroupName, gatewayName,
          gateway: { publicUrl: props.gatewayPublicUrl, bootstrapUrl },
          session: { idleMinutes: session.idleMinutes, maxHours: session.maxHours },
        }),
      ],
      distribution: dist, distributionPaths: ['/*'], memoryLimit: 256,
    });

    // ── Public Claude Desktop setup files (/connect/*) ───────────────────────
    // Linked from the invitation email and the /connect page. They carry only the bootstrap URL (not a secret: the
    // gateway still requires sign-in). Stable payload UUIDs, so installing again replaces the profile.
    const host = new URL(props.gatewayPublicUrl).host;
    const hex = (k: string) => createHash('sha256').update(`${bootstrapUrl}#${k}`).digest('hex');
    const connectFiles: Array<[string, string, string, string?]> = [
      [CONNECT_FILES.mac, macProfile(bootstrapUrl, host, [uuidFromHex(hex('payload')), uuidFromHex(hex('profile'))]), 'application/x-apple-aspen-config'],
      [CONNECT_FILES.windows, windowsReg(bootstrapUrl), 'application/octet-stream', `attachment; filename="${CONNECT_FILES.windows}"`],
      [CONNECT_FILES.linux, linuxJson(bootstrapUrl), 'application/json'],
    ];
    connectFiles.forEach(([name, body, contentType, contentDisposition], i) => {
      new s3deploy.BucketDeployment(this, `DeployConnect${i}`, {
        destinationBucket: siteBucket, destinationKeyPrefix: 'connect/', prune: false,
        sources: [s3deploy.Source.data(name, body)], contentType, contentDisposition,
        cacheControl: [s3deploy.CacheControl.fromString('public, max-age=300')],
        distribution: dist, distributionPaths: [`/connect/${name}`], memoryLimit: 256,
      });
    });

    // ── Branded Cognito emails (custom message trigger) ──────────────────────
    // Invite, password reset and verification emails for the gateway's pool. The pool is not in any stack, so
    // api/scripts/cognito-branding.mjs attaches this function to it (LambdaConfig.CustomMessage).
    const msgLogs = new logs.LogGroup(this, 'CustomMessageLogs', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: cdk.RemovalPolicy.DESTROY });
    const msgFn = new nodejs.NodejsFunction(this, 'CustomMessageFn', {
      entry: path.join(__dirname, '../../api/src/cognito/custom-message.ts'),
      handler: 'handler', runtime: lambda.Runtime.NODEJS_24_X, architecture: lambda.Architecture.ARM_64,
      memorySize: 256, timeout: cdk.Duration.seconds(5), logGroup: msgLogs,
      projectRoot: path.join(__dirname, '../../api'), depsLockFilePath: path.join(__dirname, '../../api/package-lock.json'),
      bundling: { format: nodejs.OutputFormat.ESM, target: 'node24', minify: true, sourceMap: false, mainFields: ['module', 'main'] },
      environment: { CONSOLE_URL: consoleUrl, INVITE_VALID_DAYS: String(props.inviteValidDays ?? 7) },
      description: 'Branded Cognito emails for the Claude gateway pool',
    });
    msgFn.addPermission('CognitoInvoke', { principal: new iam.ServicePrincipal('cognito-idp.amazonaws.com'), sourceArn: pool.userPoolArn, sourceAccount: acct });

    // The admin seat (AdminSeatFn above). It sends the admin's invitation itself only when this stack's CustomMessageFn
    // is already the pool's trigger; otherwise it leaves the invitation to scripts/deploy.sh (AdminInvitePending).
    const seat = new cdk.CustomResource(this, 'ConsoleAdmin', {
      serviceToken: new cr.Provider(this, 'AdminSeatProvider', { onEventHandler: seatFn }).serviceToken,
      resourceType: 'Custom::ConsoleAdmin',
      properties: {
        UserPoolId: props.cognitoUserPoolId, GroupName: props.adminGroupName, AdminEmail: props.adminEmail.trim().toLowerCase(),
        InviteMessageFunctionArn: msgFn.functionArn,
      },
    });
    seat.node.addDependency(adminGroup);

    if (props.domainName && props.zoneId && props.zoneName) {
      const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', { hostedZoneId: props.zoneId, zoneName: props.zoneName });
      new route53.ARecord(this, 'Alias', { zone, recordName: props.domainName, target: route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(dist)) });
    }

    new cdk.CfnOutput(this, 'ConsoleUrl', { value: consoleUrl });
    new cdk.CfnOutput(this, 'ConfigBucketName', { value: configBucket.bucketName, description: 'Upload the stamped gateway.yaml here as gateway.yaml' });
    new cdk.CfnOutput(this, 'ConsoleClientId', { value: client.userPoolClientId });
    new cdk.CfnOutput(this, 'AdminGroupName', { value: props.adminGroupName, description: 'Admin group (managed by the deploy; one member)' });
    new cdk.CfnOutput(this, 'ConsoleAdminEmail', { value: props.adminEmail.trim().toLowerCase(), description: 'Set with CONSOLE_ADMIN_EMAIL; redeploy to change' });
    new cdk.CfnOutput(this, 'ViewerGroupName', { value: props.viewerGroupName, description: 'View-only Admin Center access, granted on a person\'s page in the Admin Center' });
    new cdk.CfnOutput(this, 'ApiFunctionName', { value: fn.functionName });
    if (egress) new cdk.CfnOutput(this, 'AdminEgressIp', { value: egress.ip.attrPublicIp, description: 'The Admin Center API\'s one public IP: allow it in the gateway WAF (gateway -c adminApiAllowCidrs=<ip>/32)' });
    new cdk.CfnOutput(this, 'CustomMessageFunctionArn', { value: msgFn.functionArn, description: 'Attach to the pool: node api/scripts/cognito-branding.mjs' });
    new cdk.CfnOutput(this, 'AdminInvitePending', {
      value: seat.getAttString('InviteToken'),
      description: '"none", or when the admin seat left the invitation to scripts/deploy.sh (branding first, then RESEND)',
    });
    new cdk.CfnOutput(this, 'ConnectUrl', { value: `${consoleUrl}/connect` });
  }
}

/** IPv4 helpers for picking and checking the console subnets. */
const ip4 = (a: string) => a.split('.').reduce((n, o) => n * 256 + Number(o), 0);
const cidrRange = (c: string): [number, number] => { const [a, m] = c.split('/'); const size = 2 ** (32 - Number(m)); const s = ip4(a); return [s - (s % size), s - (s % size) + size - 1]; };
const fmt = (n: number) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.');
/** Where the API runs with an internal gateway (see ConsoleStackProps.gatewayNetwork). */
export interface GatewayNetwork { vpcId: string; subnetIds: string[]; securityGroupId: string }

/** The gateway's VPC, private subnets and console security group, imported by ID: no lookup, nothing cached. */
function gatewayVpc(scope: Construct, n: GatewayNetwork) {
  if (!/^vpc-[0-9a-f]+$/.test(n.vpcId)) throw new Error(`gatewayNetwork.vpcId '${n.vpcId}' isn't a VPC ID (the gateway stack's VpcId output)`);
  if (!n.subnetIds.length || n.subnetIds.some((s) => !/^subnet-[0-9a-f]+$/.test(s))) throw new Error(`gatewayNetwork.subnetIds '${n.subnetIds.join(',')}' aren't subnet IDs (the gateway stack's PrivateSubnetIds output)`);
  if (!/^sg-[0-9a-f]+$/.test(n.securityGroupId)) throw new Error(`gatewayNetwork.securityGroupId '${n.securityGroupId}' isn't a security group ID (the gateway stack's ConsoleSecurityGroupId output)`);
  return {
    vpc: ec2.Vpc.fromVpcAttributes(scope, 'GatewayVpcImport', { vpcId: n.vpcId, availabilityZones: cdk.Fn.getAzs() }),
    subnets: n.subnetIds.map((id, i) => ec2.Subnet.fromSubnetId(scope, `GatewayPrivateSubnet${i + 1}`, id)),
    // Not mutable: the gateway stack owns this group and its rules; the console only attaches it.
    securityGroup: ec2.SecurityGroup.fromSecurityGroupId(scope, 'GatewayConsoleSg', n.securityGroupId, { mutable: false }),
  };
}

/** The top two /26 blocks of a VPC range (CDK allocates gateway subnets from the bottom). */
export function topTwoBlocks(vpcCidr: string): [string, string] {
  const [, end] = cidrRange(vpcCidr);
  return [`${fmt(end - 127)}/26`, `${fmt(end - 63)}/26`];
}
/** Subnets of the gateway VPC that partly overlap ours (an exact match is ours, from an earlier deploy). */
export function overlaps(ours: string[], existing: string[]): string[] {
  return existing.filter((e) => !ours.includes(e) && ours.some((o) => { const [a, b] = cidrRange(o), [c, d] = cidrRange(e); return a <= d && c <= b; }));
}

/** The gateway's VPC by lookup (its ID, else the gateway stack's tag), once per stack: fixedEgress and the quota database share it. */
function lookupGatewayVpc(scope: Construct, props: ConsoleStackProps): ec2.IVpc {
  return (scope.node.tryFindChild('GatewayVpc') as ec2.IVpc | undefined) ?? (props.gatewayVpcId
    ? ec2.Vpc.fromLookup(scope, 'GatewayVpc', { vpcId: props.gatewayVpcId })
    : ec2.Vpc.fromLookup(scope, 'GatewayVpc', { tags: { 'aws:cloudformation:stack-name': props.gatewayStackName } }));
}
function fixedEgress(scope: Construct, gatewayName: string, props: ConsoleStackProps) {
  const vpc = lookupGatewayVpc(scope, props);
  const pub = vpc.publicSubnets;
  // On the first synth CDK hands back a placeholder VPC (1.2.3.4/5) while it runs the lookup, then synthesizes again.
  const placeholder = vpc.vpcCidrBlock === '1.2.3.4/5';
  if (pub.length < 2) throw new Error(`fixedEgress needs the gateway VPC's two public subnets (found ${pub.length} in ${vpc.vpcId})`);
  const cidrs = props.egressSubnetCidrs ?? (placeholder ? ['10.255.255.128/26', '10.255.255.192/26'] : topTwoBlocks(vpc.vpcCidrBlock));
  const taken = placeholder ? [] : overlaps(cidrs, [...vpc.publicSubnets, ...vpc.privateSubnets, ...vpc.isolatedSubnets].map((s) => s.ipv4CidrBlock).filter(Boolean));
  if (taken.length) throw new Error(`fixedEgress: ${cidrs.join(', ')} overlap gateway subnets ${taken.join(', ')}; set -c egressSubnetCidrs=a/26,b/26`);
  const ip = new ec2.CfnEIP(scope, 'ApiEgressIp', { domain: 'vpc', tags: [{ key: 'Name', value: `${gatewayName}-console-egress` }] });
  const nat = new ec2.CfnNatGateway(scope, 'ApiEgressNat', { subnetId: pub[0].subnetId, allocationId: ip.attrAllocationId, tags: [{ key: 'Name', value: `${gatewayName}-console-egress` }] });
  const tables: string[] = [];
  const subnets = cidrs.map((cidr, i) => {
    const az = pub[i].availabilityZone;
    const sn = new ec2.CfnSubnet(scope, `ApiSubnet${i + 1}`, { vpcId: vpc.vpcId, cidrBlock: cidr, availabilityZone: az, mapPublicIpOnLaunch: false,
      tags: [{ key: 'Name', value: `${gatewayName}-console-api-${az}` }] });
    const rt = new ec2.CfnRouteTable(scope, `ApiRouteTable${i + 1}`, { vpcId: vpc.vpcId, tags: [{ key: 'Name', value: `${gatewayName}-console-api-${az}` }] });
    new ec2.CfnRoute(scope, `ApiDefaultRoute${i + 1}`, { routeTableId: rt.ref, destinationCidrBlock: '0.0.0.0/0', natGatewayId: nat.ref });
    new ec2.CfnSubnetRouteTableAssociation(scope, `ApiRouteAssoc${i + 1}`, { subnetId: sn.ref, routeTableId: rt.ref });
    tables.push(rt.ref);
    return ec2.Subnet.fromSubnetAttributes(scope, `ApiSubnetRef${i + 1}`, { subnetId: sn.ref, availabilityZone: az, routeTableId: rt.ref });
  });
  new ec2.CfnVPCEndpoint(scope, 'ApiS3Endpoint', { vpcId: vpc.vpcId, serviceName: `com.amazonaws.${cdk.Stack.of(scope).region}.s3`, vpcEndpointType: 'Gateway', routeTableIds: tables });
  return { vpc, subnets, ip };
}
