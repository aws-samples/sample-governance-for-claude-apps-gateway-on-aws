// Bedrock model invocation logging, metadata only (CONSOLE_INVOCATION_LOGS, on by default): the
// tokens of each gateway request, for a person's page (api/src/core/requests.ts).
//
// The setting is one per account and Region. The custom resource (api/src/invocation-logging.ts) turns it on only when
// it is off or already this stack's, never replacing another configuration (it keeps it and reports so in `status`),
// and turns it off on delete only while it is still this stack's. Text, image, embedding, video and audio delivery are all off: no prompt or response is logged.
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cr from 'aws-cdk-lib/custom-resources';

export interface InvocationLogsProps {
  /** The gateway's name: the log group is `/<gatewayName>/bedrock-invocations`. */
  gatewayName: string;
  /** Logs for the custom resource function. */
  fnLogRetention: logs.RetentionDays;
  /** A value that changes on every deploy (deploy.sh passes the time), so each deploy checks the setting again: it
   *  turns logging on once another configuration is gone, or back on if it was turned off. Unset: checked when created. */
  check?: string;
}
const API = path.join(__dirname, '../../api');
const bundling: nodejs.BundlingOptions = { format: nodejs.OutputFormat.ESM, target: 'node24', minify: true, sourceMap: false, mainFields: ['module', 'main'], bundleAwsSDK: true,
  banner: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" };
/** Bedrock writes every record to this one stream. */
export const INVOCATION_STREAM = 'aws/bedrock/modelinvocations';

export class InvocationLogs extends Construct {
  readonly logGroupName: string;
  /** The group's ARN without the `:*` suffix, for StartQuery grants. */
  readonly logGroupArn: string;
  /** "on", or "kept: <the other configuration>" when the account and Region already had one. */
  readonly status: string;
  constructor(scope: Construct, id: string, props: InvocationLogsProps) {
    super(scope, id);
    const { account, region } = cdk.Stack.of(this);
    this.logGroupName = `/${props.gatewayName}/bedrock-invocations`;
    this.logGroupArn = `arn:aws:logs:${region}:${account}:log-group:${this.logGroupName}`;
    // Kept as long as the gateway's audit log (THREE_MONTHS in ClaudeGatewayStack): a request's line and its record go together.
    const group = new logs.LogGroup(this, 'Group', { logGroupName: this.logGroupName, retention: logs.RetentionDays.THREE_MONTHS, removalPolicy: cdk.RemovalPolicy.DESTROY });
    // Bedrock writes the records with this role, for this account's calls in this Region only (confused deputy guard).
    const role = new iam.Role(this, 'Role', {
      assumedBy: new iam.ServicePrincipal('bedrock.amazonaws.com', { conditions: {
        StringEquals: { 'aws:SourceAccount': account },
        ArnLike: { 'aws:SourceArn': `arn:aws:bedrock:${region}:${account}:*` },
      } }),
      description: 'Bedrock model invocation logging (metadata only) into the Admin Center log group',
    });
    role.addToPolicy(new iam.PolicyStatement({ actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resources: [`${this.logGroupArn}:log-stream:${INVOCATION_STREAM}`] }));

    const fnLogs = new logs.LogGroup(this, 'FnLogs', { retention: props.fnLogRetention, removalPolicy: cdk.RemovalPolicy.DESTROY });
    const fn = new nodejs.NodejsFunction(this, 'Fn', {
      entry: path.join(API, 'src/invocation-logging.ts'), handler: 'handler', runtime: lambda.Runtime.NODEJS_24_X, architecture: lambda.Architecture.ARM_64,
      // Up to 18 tries 5 s apart while a new role becomes usable.
      memorySize: 256, timeout: cdk.Duration.minutes(3), logGroup: fnLogs, projectRoot: API, depsLockFilePath: path.join(API, 'package-lock.json'), bundling,
      description: 'Admin Center: Bedrock model invocation logging, metadata only (custom resource)',
    });
    // No resource type for these three (Service Authorization Reference, Amazon Bedrock), so "*".
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['bedrock:GetModelInvocationLoggingConfiguration', 'bedrock:PutModelInvocationLoggingConfiguration',
      'bedrock:DeleteModelInvocationLoggingConfiguration'], resources: ['*'] }));
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['iam:PassRole'], resources: [role.roleArn], conditions: { StringEquals: { 'iam:PassedToService': 'bedrock.amazonaws.com' } } }));
    const setting = new cdk.CustomResource(this, 'Setting', {
      serviceToken: new cr.Provider(this, 'Provider', { onEventHandler: fn }).serviceToken,
      resourceType: 'Custom::BedrockInvocationLogging',
      properties: { LogGroupName: this.logGroupName, RoleArn: role.roleArn, ...(props.check ? { Check: props.check } : {}) },
    });
    this.status = setting.getAttString('Status');
    // The role's policy and the group exist before Bedrock is pointed at them, and are removed after it's turned off.
    setting.node.addDependency(role, group);
  }
}
